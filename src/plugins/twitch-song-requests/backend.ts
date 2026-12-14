import { ipcMain, type IpcMainEvent } from 'electron';

import { t } from '@/i18n';

import { migrateCommandRoles } from './access';
import { isOwnChatMessage, LINK_PATTERN, sayInChat } from './chat';
import { handleChatMessage } from './commands';
import {
  activeChannel,
  createConnection,
  deleteChatMessage,
} from './connection';
import { resetFollowerCache } from './followers';
import { syncRendererRequests } from './player';
import {
  cancelWaitingRequests,
  enqueueRequest,
  getWaitingCount,
  withRequestLock,
} from './queue';
import { createRedemptionHandler } from './redemptions';
import { encryptSecret } from './secrets';
import { resetState, state } from './state';
import { type CurrentSong, type TwitchSongRequestsConfig } from './types';
import {
  asJsonObject,
  asNumber,
  asString,
  errorMessage,
  key,
  warn,
} from './utils';

import type { TwitchIdentity } from './twitch/api';
import type { EventSubStatus } from './twitch/eventsub';
import type { IrcStatus } from './twitch/irc';
import type { BackendContext } from '@/types/contexts';

type Config = TwitchSongRequestsConfig;

export interface ConnectionStatus {
  chat: IrcStatus;
  eventsub: EventSubStatus;
  identity: TwitchIdentity | null;
  botChat: IrcStatus;
  botIdentity: TwitchIdentity | null;
  anonymous: boolean;
  channel: string;
  requests: number;
  waiting: number;
  currentSong: CurrentSong | null;
}

/** IPC from the music page only; sub-frames and non-http documents are ignored. */
const isTrustedSender = (event: IpcMainEvent): boolean => {
  const frame = event.senderFrame;
  if (!frame || frame.parent !== null) return false;

  return frame.url.startsWith('https://') || frame.url.startsWith('http://');
};

const onVideoSrcChanged = (event: IpcMainEvent, data: unknown): void => {
  if (!isTrustedSender(event)) return;

  withRequestLock(() => {
    const details = asJsonObject(asJsonObject(data)?.videoDetails);
    if (!details) return;

    const videoId = asString(details.videoId);
    if (!videoId) return;

    state.currentSong = {
      videoId,
      title: asString(details.title) ?? '',
      author: asString(details.author),
      lengthSeconds: asNumber(details.lengthSeconds),
    };

    state.skipVotes = new Set();

    // The song that just started (and everything before it) left the request
    // queue.
    const startedIndex = state.requests.findIndex(
      (request) => request.videoId === videoId,
    );
    if (startedIndex >= 0) {
      state.requests = state.requests.slice(startedIndex + 1);
      syncRendererRequests();
    }

    if (state.priorityRequest) {
      const priorityVideoId = state.priorityRequest.videoId;
      if (
        priorityVideoId === videoId ||
        !state.requests.some((request) => request.videoId === priorityVideoId)
      ) {
        state.priorityRequest = null;
      }
    }

    // Announce only songs that were requested in chat, not everything the
    // streamer plays manually.
    if (
      startedIndex >= 0 &&
      state.config.announceNowPlaying &&
      state.config.announceInChat
    ) {
      const author = state.currentSong.author
        ? ` — ${state.currentSong.author}`
        : '';
      sayInChat(
        `${t(key('chat.now-playing-announce'), { title: state.currentSong.title })}${author}`,
      );
    }
  }).catch((error) => {
    warn('Failed to update the current song:', errorMessage(error));
  });
};

const onSearchResult = (
  event: IpcMainEvent,
  requestId: unknown,
  result: unknown,
  error: unknown,
): void => {
  if (!isTrustedSender(event)) return;

  const id = asString(requestId);
  if (!id) return;

  const pending = state.pendingSearches.get(id);
  if (!pending) return;

  clearTimeout(pending.timer);
  state.pendingSearches.delete(id);

  const message = asString(error);
  if (message) {
    pending.reject(new Error(message));
    return;
  }

  pending.resolve(result);
};

const onCheckResult = (
  event: IpcMainEvent,
  requestId: unknown,
  playable: unknown,
  error: unknown,
): void => {
  if (!isTrustedSender(event)) return;

  const id = asString(requestId);
  if (!id) return;

  const pending = state.pendingChecks.get(id);
  if (!pending) return;

  clearTimeout(pending.timer);
  state.pendingChecks.delete(id);

  const message = asString(error);
  if (message) {
    warn('Playability check failed:', message);
    // A failed check means the track was never confirmed as playable, so treat
    // it as unavailable instead of letting it into the player.
    pending.resolve(false);
    return;
  }

  pending.resolve(playable === true);
};

const onRequestsReady = (event: IpcMainEvent): void => {
  if (!isTrustedSender(event)) return;

  syncRendererRequests();
};

const handleRedemption = createRedemptionHandler(enqueueRequest);

const connection = createConnection({
  onChatMessage: (message) => {
    if (
      state.config.removeLinks &&
      !state.config.anonymousMode &&
      !isOwnChatMessage(message.message) &&
      LINK_PATTERN.test(message.message)
    ) {
      deleteChatMessage(message.id).catch((error) => {
        warn(
          'Failed to delete a chat message with a link:',
          errorMessage(error),
        );
      });
    }

    handleChatMessage(message).catch((error) => {
      warn('Failed to handle chat message:', errorMessage(error));
    });
  },
  onRedemption: (redemption) => {
    handleRedemption(redemption).catch((error) => {
      warn('Failed to handle redemption:', errorMessage(error));
    });
  },
  onDisconnect: () => {
    cancelWaitingRequests();
  },
});

const SECRET_FIELDS = [
  'accessToken',
  'refreshToken',
  'botAccessToken',
  'botRefreshToken',
] as const;

/**
 * Rewrites secrets stored as plain text by older builds. When the OS has no
 * secure storage the values are removed, so a token can never stay readable
 * on disk.
 */
const migratePlaintextSecrets = async (): Promise<void> => {
  const patch: Partial<Config> = {};
  let removed = false;

  for (const field of SECRET_FIELDS) {
    const value = state.config[field];
    if (!value || value.startsWith('safe:')) continue;

    try {
      patch[field] = await encryptSecret(value);
    } catch {
      patch[field] = '';
      removed = true;
    }
  }

  if (Object.keys(patch).length === 0) return;

  await state.context?.setConfig(patch);
  state.config = { ...state.config, ...patch };

  if (removed) {
    warn(
      'Secure storage is unavailable; plain text Twitch tokens were removed',
    );
  }
};

export const start = async (ctx: BackendContext<Config>): Promise<void> => {
  state.context = ctx;
  state.config = await ctx.getConfig();
  state.started = true;

  await migratePlaintextSecrets();
  await migrateCommandRoles(ctx);

  ipcMain.on('peard:video-src-changed', onVideoSrcChanged);
  ipcMain.on('twitch-sr:search-result', onSearchResult);
  ipcMain.on('twitch-sr:check-result', onCheckResult);
  ipcMain.on('twitch-sr:requests-ready', onRequestsReady);

  await connection.connect();
};

export const stop = (): void => {
  ipcMain.removeListener('peard:video-src-changed', onVideoSrcChanged);
  ipcMain.removeListener('twitch-sr:search-result', onSearchResult);
  ipcMain.removeListener('twitch-sr:check-result', onCheckResult);
  ipcMain.removeListener('twitch-sr:requests-ready', onRequestsReady);

  state.queueCancel?.();
  connection.disconnect();
  state.context?.ipc.send('twitch-sr:requests', []);

  for (const pending of state.pendingSearches.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error('Plugin stopped'));
  }

  for (const pending of state.pendingChecks.values()) {
    clearTimeout(pending.timer);
    pending.resolve(true);
  }

  resetFollowerCache();
  resetState();
};

export const onConfigChange = async (newConfig: Config): Promise<void> => {
  const previous = state.config;
  state.config = newConfig;

  if (!state.started) return;

  // Token refreshes also update the config, so only reconnect for settings that
  // actually change the connection. The menu calls `reconnectTwitch` explicitly
  // after login and logout.
  const needsReconnect =
    previous.channel !== newConfig.channel ||
    previous.anonymousChannel !== newConfig.anonymousChannel ||
    previous.username !== newConfig.username ||
    previous.anonymousMode !== newConfig.anonymousMode ||
    previous.botUsername !== newConfig.botUsername ||
    previous.clientId !== newConfig.clientId ||
    previous.channelPointsEnabled !== newConfig.channelPointsEnabled;

  if (needsReconnect) {
    await connection.connect();
  }
};

export const reconnectTwitch = async (): Promise<void> => {
  if (state.started) await connection.connect();
};

export const getConnectionStatus = (): ConnectionStatus => ({
  chat: state.chatStatus,
  eventsub: state.eventSubStatus,
  identity: state.api?.getIdentity() ?? null,
  botChat: state.botChatStatus,
  botIdentity: state.botIdentity,
  anonymous: state.config.anonymousMode,
  channel: activeChannel(),
  requests: state.requests.length,
  waiting: getWaitingCount(),
  currentSong: state.currentSong,
});

export const backend = {
  start,
  stop,
  onConfigChange,
};
