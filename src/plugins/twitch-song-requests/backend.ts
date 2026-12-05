import { ipcMain, type IpcMainEvent } from 'electron';

import { t } from '@/i18n';

import { findBlockedEntry, parseBlocklist } from './blocklist';
import {
  RequestQueue,
  type EnqueueOutcome,
  type QueuedRequestJob,
} from './request-queue';
import {
  extractVideoId,
  fetchVideoMetadata,
  parseSearchResults,
  type ResolvedSong,
} from './search';
import { encryptSecret } from './secrets';
import {
  fetchSpotifyTrack,
  resolveSpotifyTrackId,
  SpotifyTrackNotFoundError,
} from './spotify';
import { resetState, state } from './state';
import { TwitchApi, type TwitchIdentity } from './twitch/api';
import {
  TwitchEventSubClient,
  type ChannelPointRedemption,
  type EventSubStatus,
} from './twitch/eventsub';
import {
  TwitchIrcClient,
  type ChatMessage,
  type IrcStatus,
} from './twitch/irc';
import {
  type CommandAccess,
  type CommandAccessConfig,
  type CommandRole,
  type CurrentSong,
  type QueueEntry,
  type RequestSource,
  type SongRequest,
  type TwitchSongRequestsConfig,
} from './types';
import {
  asArray,
  asJsonObject,
  asNumber,
  asString,
  errorMessage,
  formatDuration,
  getPath,
  isCommandRole,
  log,
  normaliseChannel,
  parseCommandRoles,
  sleep,
  textOf,
  truncateChat,
  warn,
} from './utils';

import type { BackendContext } from '@/types/contexts';

type Config = TwitchSongRequestsConfig;

const key = (path: string): string => `plugins.twitch-song-requests.${path}`;

/** Command settings accept several names separated by commas. */
const commandNames = (value: string): string[] =>
  value
    .split(',')
    .map((part) => part.trim().replace(/^!/, ''))
    .filter(Boolean);

const primaryCommandName = (value: string, fallback: string): string =>
  commandNames(value)[0] ?? fallback;

/**
 * Channel used for the current mode: the anonymous mode has its own channel
 * setting, so signing in with Twitch never picks up the anonymous one.
 */
const activeChannel = (source: Config = state.config): string =>
  normaliseChannel(
    source.anonymousMode ? source.anonymousChannel : source.channel,
  );

interface RequestFailure {
  ok: false;
  message: string;
}

interface RequestSuccess {
  ok: true;
  message: string;
  song: ResolvedSong;
  position: number;
}

type AddRequestResult = RequestFailure | RequestSuccess;

interface RequestJob extends QueuedRequestJob {
  userLogin: string;
  displayName: string;
  query: string;
  source: RequestSource;
}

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

/** EventSub is at-least-once, so redemptions must be handled once. */
const HANDLED_REDEMPTION_TTL_MS = 10 * 60_000;
const handledRedemptions = new Map<string, number>();

const isDuplicateRedemption = (id: string): boolean => {
  const now = Date.now();

  for (const [redemptionId, at] of handledRedemptions) {
    if (now - at >= HANDLED_REDEMPTION_TTL_MS) {
      handledRedemptions.delete(redemptionId);
    }
  }

  if (handledRedemptions.has(id)) return true;

  handledRedemptions.set(id, now);
  return false;
};

/**
 * Serializes queue mutations so two simultaneous requests cannot both think
 * the queue is empty and start playback at the same time.
 */
const withRequestLock = async <T>(task: () => T | Promise<T>): Promise<T> => {
  const previous = state.requestChain;
  let release: () => void = () => {};

  state.requestChain = new Promise<void>((resolve) => {
    release = resolve;
  });

  await previous;

  try {
    return await task();
  } finally {
    release();
  }
};

/** How many requests may be in flight at once before chat gets a "busy" reply. */
const MAX_WAITING_REQUESTS = 100;
/** How many requests one viewer may keep in flight at once. */
const MAX_WAITING_PER_USER = 3;

/**
 * Requests are handled one by one because every search and playability check
 * hits the network. They keep their arrival order, so songs are queued in the
 * order viewers asked for them; only `!priority` jumps ahead.
 */
const songRequestQueue = new RequestQueue<RequestJob, AddRequestResult>({
  maxTotal: MAX_WAITING_REQUESTS,
  maxPerUser: MAX_WAITING_PER_USER,
  process: (job) =>
    withRequestLock(() =>
      addSongRequest(
        job.userLogin,
        job.displayName,
        job.query,
        job.source,
        job.priority,
      ),
    ),
  onError: (error) => {
    warn('Queued song request failed:', errorMessage(error));
  },
});

const enqueueRequest = (
  userLogin: string,
  displayName: string,
  query: string,
  source: RequestSource,
  options: { key?: string; priority?: boolean } = {},
): EnqueueOutcome<AddRequestResult> =>
  songRequestQueue.enqueue({
    user: userLogin,
    userLogin,
    key: options.key ?? query.trim().toLowerCase(),
    displayName,
    query,
    source,
    priority: options.priority ?? false,
    bypassUserLimit: source !== 'chat',
  });

/** Mirrors the request list into the player so the queue can mark songs. */
const syncRendererRequests = (): void => {
  state.context?.ipc.send(
    'twitch-sr:requests',
    state.requests.map((request) => ({
      videoId: request.videoId,
      user: request.user,
      priority: request.priority === true,
    })),
  );
};

/**
 * Twitch echoes our own PRIVMSG back. Remember what we sent so replies are not
 * parsed as commands (the prefix is configurable and could match a reply).
 */
const recentChatMessages: { text: string; at: number }[] = [];

const sayInChat = (text: string, replyToId?: string): void => {
  const chatText = truncateChat(text);
  if (!chatText) return;

  // Prefer the optional bot account; fall back to the streamer account.
  const sender = state.botIrc?.isConnected() ? state.botIrc : state.irc;

  if (!sender?.say(chatText, replyToId)) {
    if (state.config.anonymousMode) {
      // Anonymous chat is read-only, so replies become in-app notifications.
      state.context?.ipc.send('twitch-sr:notice', chatText);
      log('Chat reply shown in the app (anonymous mode):', chatText);
      return;
    }

    log('Chat reply not sent (Twitch account is not connected):', chatText);
    return;
  }

  recentChatMessages.push({ text: chatText, at: Date.now() });
  if (recentChatMessages.length > 20) recentChatMessages.shift();
};

const isOwnChatMessage = (text: string): boolean => {
  const chatText = truncateChat(text);
  const now = Date.now();

  return recentChatMessages.some(
    (entry) => now - entry.at < 30_000 && entry.text === chatText,
  );
};

const LINK_PATTERN = /\b(?:https?:\/\/|www\.)\S+/i;

/**
 * Deletes a chat message through the Helix moderation endpoint. Twitch no
 * longer supports the `/delete` chat command, and the account must be the
 * broadcaster or a moderator with the `moderator:manage:chat_messages` scope.
 */
const deleteChatMessage = async (
  messageId: string | undefined,
): Promise<void> => {
  const id = (messageId ?? '').replace(/[^A-Za-z0-9-]/g, '');
  if (!id) return;

  const channel = activeChannel();
  if (!channel) return;

  const accounts = [state.api, state.botApi].filter(
    (client): client is TwitchApi => client !== null,
  );

  if (accounts.length === 0) {
    log('Chat message with a link was not deleted (no account signed in):', id);
    return;
  }

  // Try the streamer account first, then the bot account (when it is a mod).
  const errors: string[] = [];
  for (const account of accounts) {
    try {
      await account.deleteChatMessage(id, channel);
      log('Deleted a chat message with a link:', id);
      return;
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }

  warn(
    'Failed to delete a chat message with a link (the account must be the broadcaster or a moderator):',
    errors.join(' | '),
  );
};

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
    // Fall back to the insert check in addToQueue instead of rejecting.
    pending.resolve(true);
    return;
  }

  pending.resolve(playable === true);
};

const onRequestsReady = (event: IpcMainEvent): void => {
  if (!isTrustedSender(event)) return;

  syncRendererRequests();
};

const connect = async (): Promise<void> => {
  const generation = (state.connectGeneration += 1);
  const snapshot = state.config;

  followerCache.clear();
  state.followerScopeWarned = false;

  const channel = activeChannel(snapshot);
  if (!channel) {
    disconnect();
    log('Twitch channel is not configured');
    return;
  }

  const apiClient = snapshot.anonymousMode
    ? null
    : new TwitchApi(
        () => state.config,
        async (patch) => {
          await state.context?.setConfig(patch);
          state.config = { ...state.config, ...patch };
        },
      );

  const token = apiClient ? await apiClient.getAccessToken() : null;
  const identity = token && apiClient ? await apiClient.validate() : null;

  if (generation !== state.connectGeneration) return;

  if (!snapshot.anonymousMode && !identity) {
    disconnect();
    log('Twitch account is not connected');
    return;
  }

  if (token && !identity) {
    warn('Twitch token is invalid or expired; chat will be read-only');
  }

  if (identity && !identity.scopes.includes('moderator:manage:chat_messages')) {
    warn(
      'Twitch token is missing the moderator:manage:chat_messages scope; sign in again to enable link removal',
    );
  }

  if (identity && identity.login.toLowerCase() !== channel) {
    log(
      `Signed in as ${identity.login}, but channel #${channel} belongs to someone else`,
    );
  }

  const ircClient = new TwitchIrcClient({
    channel,
    username: identity?.login,
    token: identity ? (token ?? undefined) : undefined,
    onMessage: (message) => {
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
    onStatus: (status, detail) => {
      state.chatStatus = status;
      if (detail) warn(`Twitch chat ${status}: ${detail}`);
    },
  });

  let botApiClient: TwitchApi | null = null;
  let botIrcClient: TwitchIrcClient | null = null;
  let resolvedBotIdentity: TwitchIdentity | null = null;

  if (!snapshot.anonymousMode) {
    const client = new TwitchApi(
      () => state.config,
      async (patch) => {
        await state.context?.setConfig(patch);
        state.config = { ...state.config, ...patch };
      },
      'bot',
    );

    const botToken = await client.getAccessToken();
    const botIdentityResult = botToken ? await client.validate() : null;

    if (generation !== state.connectGeneration) return;

    // Two IRC connections under the same nick would kick each other.
    if (
      botIdentityResult &&
      identity &&
      botIdentityResult.login.toLowerCase() === identity.login.toLowerCase()
    ) {
      warn(
        'Bot account matches the streamer account; using the streamer account',
      );
    } else if (botIdentityResult && botToken) {
      botApiClient = client;
      resolvedBotIdentity = botIdentityResult;
      botIrcClient = new TwitchIrcClient({
        channel,
        username: botIdentityResult.login,
        token: botToken,
        // The bot only writes: chat is read by the streamer account.
        onMessage: () => {},
        onStatus: (status, detail) => {
          state.botChatStatus = status;
          if (detail) warn(`Twitch bot chat ${status}: ${detail}`);
        },
      });
    }
  }

  let eventSubChannelId: string | null = null;
  let eventSubError = false;

  if (snapshot.channelPointsEnabled) {
    const rewardTitle = snapshot.channelPointsRewardTitle.trim();

    if (snapshot.anonymousMode || !identity || !apiClient) {
      eventSubError = !snapshot.anonymousMode;
    } else if (!rewardTitle) {
      eventSubError = true;
      warn('Channel points need a reward title');
    } else {
      try {
        const broadcaster = await apiClient.getUserByLogin(channel);

        if (generation !== state.connectGeneration) return;

        if (broadcaster) {
          // Redemption scopes only cover the broadcaster's own channel, so a
          // subscription for another channel would be rejected by Twitch.
          if (broadcaster.id === identity.userId) {
            eventSubChannelId = broadcaster.id;
          } else {
            eventSubError = true;
            warn(
              'Channel points are available only on the signed-in account own channel',
            );
          }
        } else {
          eventSubError = true;
          warn(`Twitch channel not found: ${channel}`);
        }
      } catch (error) {
        eventSubError = true;
        warn('Failed to resolve the Twitch channel:', errorMessage(error));
      }
    }
  }

  if (generation !== state.connectGeneration) return;

  // No awaits after this point: the new clients replace the old ones at once.
  disconnect();

  state.api = apiClient;
  state.botApi = botApiClient;
  state.botIdentity = resolvedBotIdentity;
  state.botChatStatus = resolvedBotIdentity ? 'connecting' : 'disconnected';

  state.irc = ircClient;
  state.irc.connect();

  if (botIrcClient) {
    state.botIrc = botIrcClient;
    state.botIrc.connect();
  }

  if (eventSubChannelId && apiClient) {
    const client = new TwitchEventSubClient(
      apiClient,
      (redemption) => {
        handleRedemption(redemption).catch((error) => {
          warn('Failed to handle redemption:', errorMessage(error));
        });
      },
      (status, detail) => {
        if (state.eventSub !== client) return;
        state.eventSubStatus = status;
        if (detail) warn(`Twitch EventSub ${status}: ${detail}`);
      },
    );

    state.eventSub = client;
    client.connect(eventSubChannelId).catch((error) => {
      if (state.eventSub !== client) return;
      state.eventSubStatus = 'error';
      warn('Failed to connect to Twitch EventSub:', errorMessage(error));
    });
  } else if (snapshot.channelPointsEnabled) {
    state.eventSubStatus = eventSubError ? 'error' : 'disconnected';
    log(
      snapshot.anonymousMode
        ? 'Channel points are unavailable in anonymous mode'
        : 'Channel points require a valid Twitch account and reward title',
    );
  }
};

const disconnect = (): void => {
  // Waiting requests belong to the connection that is going away.
  songRequestQueue.cancelAll();

  state.irc?.disconnect();
  state.irc = null;

  state.botIrc?.disconnect();
  state.botIrc = null;

  state.eventSub?.disconnect();
  state.eventSub = null;

  state.api = null;
  state.botApi = null;
  state.botIdentity = null;
  state.chatStatus = 'disconnected';
  state.botChatStatus = 'disconnected';
  state.eventSubStatus = 'disconnected';
};

const requestQueue = async (): Promise<unknown> => {
  if (state.queuePromise) return state.queuePromise;

  state.queuePromise = new Promise<unknown>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: unknown) => {
      if (settled) return;
      settled = true;

      if (timer) clearTimeout(timer);
      ipcMain.removeListener('peard:get-queue-response', listener);
      state.queuePromise = null;
      state.queueCancel = null;
      resolve(value);
    };

    const listener = (_event: unknown, queue: unknown) => {
      finish(queue);
    };

    state.queueCancel = () => finish(null);
    timer = setTimeout(() => finish(null), 3000);
    ipcMain.once('peard:get-queue-response', listener);

    try {
      state.context?.ipc.send('peard:get-queue');
    } catch (error) {
      warn('Failed to request the queue:', errorMessage(error));
      finish(null);
    }
  });

  return state.queuePromise;
};

const parseQueue = (value: unknown): QueueEntry[] => {
  const root = asJsonObject(value);
  const items = asArray(root?.items);
  const entries: QueueEntry[] = [];

  for (const item of items) {
    const wrapper = asJsonObject(item);
    if (!wrapper) continue;

    const renderer =
      asJsonObject(wrapper.playlistPanelVideoRenderer) ??
      asJsonObject(
        getPath(
          wrapper,
          'playlistPanelVideoWrapperRenderer',
          'primaryRenderer',
          'playlistPanelVideoRenderer',
        ),
      );

    if (!renderer) continue;

    const videoId = asString(renderer.videoId);
    if (!videoId) continue;

    entries.push({
      videoId,
      title: textOf(renderer.title) ?? videoId,
      author:
        textOf(getPath(renderer, 'shortBylineText', 'runs', 0, 'text')) ??
        textOf(renderer.shortBylineText),
      duration: textOf(renderer.lengthText),
      selected: renderer.selected === true,
    });
  }

  return entries;
};

const getQueueSnapshot = async (): Promise<QueueEntry[] | null> => {
  const raw = await requestQueue();
  if (raw === null) return null;

  const snapshot = parseQueue(raw);
  return snapshot;
};

const pruneRequests = (queue: QueueEntry[], snapshotAt = Date.now()): void => {
  const videoIds = new Set(queue.map((item) => item.videoId));
  if (state.currentSong) videoIds.add(state.currentSong.videoId);

  const before = state.requests.length;
  // A request added after the snapshot was taken is not in that snapshot yet.
  state.requests = state.requests.filter(
    (request) =>
      request.requestedAt < snapshotAt || videoIds.has(request.videoId),
  );

  const priorityVideoId = state.priorityRequest?.videoId;
  if (
    priorityVideoId &&
    state.currentSong?.videoId !== priorityVideoId &&
    !state.requests.some((request) => request.videoId === priorityVideoId)
  ) {
    state.priorityRequest = null;
  }

  if (state.requests.length !== before) syncRendererRequests();
};

const searchYtMusic = async (query: string): Promise<ResolvedSong[]> => {
  if (!state.context) return [];

  const requestId = `search-${++state.searchCounter}`;
  const timeoutMs = Math.max(5, state.config.requestTimeoutSeconds) * 1000;

  const result = await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pendingSearches.delete(requestId);
      reject(new Error('Search timed out'));
    }, timeoutMs);

    state.pendingSearches.set(requestId, { resolve, reject, timer });

    try {
      state.context?.ipc.send('twitch-sr:search', requestId, query);
    } catch (error) {
      clearTimeout(timer);
      state.pendingSearches.delete(requestId);
      reject(new Error(errorMessage(error)));
    }
  });

  return parseSearchResults(result);
};

/**
 * Spotify does not expose YouTube ids, so the track is matched by
 * "artist title" against the YouTube Music search.
 */
const resolveSpotifySong = async (trackId: string): Promise<ResolvedSong> => {
  const track = await fetchSpotifyTrack(trackId, state.config);
  const query = [...track.artists, track.title].filter(Boolean).join(' ');
  const results = await searchYtMusic(query);
  const match = results[0];

  if (!match) {
    throw new SpotifyTrackNotFoundError(
      'Spotify track not found on YouTube Music',
    );
  }

  return {
    ...match,
    author: match.author ?? (track.artists.join(', ') || undefined),
    durationSeconds: match.durationSeconds ?? track.durationSeconds,
    source: 'spotify',
  };
};

const resolveRequest = async (
  query: string,
): Promise<ResolvedSong | undefined> => {
  if (state.config.spotifyEnabled) {
    const spotifyTrackId = await resolveSpotifyTrackId(query);
    if (spotifyTrackId) return await resolveSpotifySong(spotifyTrackId);
  }

  const directVideoId = extractVideoId(query);
  if (directVideoId) {
    const metadata = await fetchVideoMetadata(directVideoId);
    return {
      videoId: directVideoId,
      title: metadata.title ?? directVideoId,
      author: metadata.author,
      source: 'url',
    };
  }

  const results = await searchYtMusic(query);
  return results[0];
};

const PLAYABILITY_TIMEOUT_MS = 8000;

/**
 * YouTube Music silently drops videos that cannot be played (removed, blocked
 * in the region, paid). Resolving the id through the player before inserting it
 * rejects such requests instead of charging channel points for a song that
 * never starts.
 */
const checkPlayable = async (videoId: string): Promise<boolean> => {
  const ctx = state.context;
  if (!ctx) return true;

  return await new Promise<boolean>((resolve) => {
    const requestId = `check-${(state.checkCounter += 1)}`;

    const timer = setTimeout(() => {
      state.pendingChecks.delete(requestId);
      log('Playability check timed out, assuming playable:', videoId);
      resolve(true);
    }, PLAYABILITY_TIMEOUT_MS);

    state.pendingChecks.set(requestId, { resolve, timer });

    try {
      ctx.ipc.send('twitch-sr:check', requestId, videoId);
    } catch (error) {
      clearTimeout(timer);
      state.pendingChecks.delete(requestId);
      warn('Playability check failed:', errorMessage(error));
      resolve(true);
    }
  });
};

const addToQueue = async (
  videoId: string,
  queue: QueueEntry[],
  priority = false,
): Promise<boolean> => {
  if (!state.context) return false;

  // Search takes a few seconds, so the queue may have moved on since the check.
  const latest = (await getQueueSnapshot()) ?? queue;

  if (latest.length === 0) {
    state.context.ipc.send('twitch-sr:play', videoId);

    for (let attempt = 0; attempt < 12; attempt += 1) {
      await sleep(500);
      const snapshot = await getQueueSnapshot();
      if (snapshot?.some((item) => item.videoId === videoId)) return true;
      if (state.currentSong?.videoId === videoId) return true;
    }

    return state.currentSong?.videoId === videoId;
  }

  const currentIndex = latest.findIndex((item) => item.selected);
  const pendingIds = new Set(state.requests.map((request) => request.videoId));

  // Right after the current song, but after the requests that are already
  // queued, so requests keep the order they were made in. A priority request
  // goes before them.
  let insertIndex = currentIndex >= 0 ? currentIndex + 1 : 0;
  if (!priority) {
    latest.forEach((item, index) => {
      if (pendingIds.has(item.videoId) && index >= insertIndex) {
        insertIndex = index + 1;
      }
    });
  }

  state.context.ipc.send('twitch-sr:insert-at', videoId, insertIndex);

  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(300);
    const snapshot = await getQueueSnapshot();
    if (snapshot?.some((item) => item.videoId === videoId)) return true;
  }

  return false;
};

/**
 * Older versions stored a single `role` per command. Convert it to the role
 * list once, so the user's previous choice is not lost.
 */
const migrateCommandRoles = async (
  ctx: BackendContext<Config>,
): Promise<void> => {
  if (state.config.commandRolesMigrated) return;

  const commands = { ...state.config.commands };
  let changed = false;

  for (const name of Object.keys(commands) as (keyof CommandAccessConfig)[]) {
    const legacy = asString(asJsonObject(commands[name])?.role);
    if (!legacy || !isCommandRole(legacy)) continue;

    commands[name] = { ...commands[name], roles: legacy };
    changed = true;
  }

  state.config = { ...state.config, commands, commandRolesMigrated: true };

  if (changed) {
    await ctx.setConfig({ commands, commandRolesMigrated: true });
  } else {
    await ctx.setConfig({ commandRolesMigrated: true });
  }
};

/**
 * A viewer can request a song the streamer already queued manually. Remove the
 * streamer's copies so the same track does not play twice in a row.
 */
const removePlayerQueueCopies = async (videoId: string): Promise<void> => {
  const queue = await getQueueSnapshot();
  if (!queue) return;

  const indices = queue
    .map((item, index) =>
      item.videoId === videoId && !item.selected ? index : -1,
    )
    .filter((index) => index >= 0)
    .reverse();

  if (indices.length === 0) return;

  for (const index of indices) {
    state.context?.ipc.send('peard:remove-from-queue', index);
  }

  await sleep(300);
};

const isPrivileged = (message: ChatMessage): boolean =>
  message.isBroadcaster || message.isMod;

const FOLLOWER_CACHE_TTL_MS = 5 * 60_000;
const FOLLOWER_CACHE_MAX = 5000;
const followerCache = new Map<string, { value: boolean; at: number }>();

const pruneFollowerCache = (): void => {
  if (followerCache.size < FOLLOWER_CACHE_MAX) return;

  const now = Date.now();
  for (const [userId, entry] of followerCache) {
    if (now - entry.at >= FOLLOWER_CACHE_TTL_MS) followerCache.delete(userId);
  }

  if (followerCache.size >= FOLLOWER_CACHE_MAX) followerCache.clear();
};

const isFollower = async (message: ChatMessage): Promise<boolean> => {
  if (state.config.anonymousMode || !message.userId || !state.api) return false;

  const cached = followerCache.get(message.userId);
  if (cached && Date.now() - cached.at < FOLLOWER_CACHE_TTL_MS) {
    return cached.value;
  }

  const scopes = state.api.getIdentity()?.scopes ?? [];
  if (!scopes.includes('moderator:read:followers')) {
    if (!state.followerScopeWarned) {
      state.followerScopeWarned = true;
      warn(
        'Follower checks need the moderator:read:followers scope: log in again to enable them',
      );
    }
    return false;
  }

  try {
    const value = await state.api.isFollower(message.userId);
    pruneFollowerCache();
    followerCache.set(message.userId, { value, at: Date.now() });
    return value;
  } catch (error) {
    warn('Follower check failed:', errorMessage(error));
    pruneFollowerCache();
    followerCache.set(message.userId, { value: false, at: Date.now() });
    return false;
  }
};

const resolveRole = async (
  message: ChatMessage,
  checkFollower = true,
): Promise<CommandRole> => {
  if (message.isBroadcaster) return 'broadcaster';
  if (message.isMod) return 'moderator';
  if (message.badges.includes('vip')) return 'vip';
  if (message.isSubscriber) return 'subscriber';
  if (checkFollower && (await isFollower(message))) return 'follower';
  return 'everyone';
};

/**
 * Disabled commands and viewers without the required role are ignored silently:
 * answering every denied attempt would flood chat and eat Twitch rate limits.
 */
const allow = async (
  message: ChatMessage,
  access: CommandAccess,
): Promise<boolean> => {
  if (!access.enabled) return false;

  const roles = parseCommandRoles(access.roles);

  if (roles.length === 0) return false;
  if (roles.includes('everyone')) return true;

  const role = await resolveRole(
    message,
    !state.config.anonymousMode && roles.includes('follower'),
  );

  return roles.includes(role);
};

const skipCurrent = (): void => {
  state.skipVotes = new Set();
  state.context?.ipc.send('peard:next-video');
};

interface RequestAttempt {
  userLogin: string;
  displayName: string;
  source: RequestSource;
  priority: boolean;
}

const requestFailed = (message: string): RequestFailure => ({
  ok: false,
  message,
});

/**
 * Rejects the request before any search runs: a busy priority slot, a full
 * queue, the per-viewer quota or the viewer cooldown.
 */
const checkRequestLimits = (attempt: RequestAttempt): RequestFailure | null => {
  const { userLogin, displayName, priority } = attempt;

  if (priority && state.priorityRequest) {
    return requestFailed(
      t(key('chat.priority-busy'), {
        user: displayName,
        title: state.priorityRequest.title,
        requester: state.priorityRequest.user,
      }),
    );
  }

  if (
    !priority &&
    state.config.maxQueueSize > 0 &&
    state.requests.length >= state.config.maxQueueSize
  ) {
    return requestFailed(
      t(key('chat.queue-full'), {
        user: displayName,
        max: state.config.maxQueueSize,
      }),
    );
  }

  const activeForUser = state.requests.filter(
    (request) => request.userLogin === userLogin,
  );

  if (
    !priority &&
    state.config.maxRequestsPerUser > 0 &&
    activeForUser.length >= state.config.maxRequestsPerUser
  ) {
    return requestFailed(
      t(key('chat.max-per-user'), {
        user: displayName,
        max: state.config.maxRequestsPerUser,
      }),
    );
  }

  if (attempt.source === 'chat') {
    const cooldownMs = Math.max(0, state.config.userCooldownSeconds) * 1000;
    const lastRequest = state.lastRequestAt.get(userLogin) ?? 0;
    const remaining = cooldownMs - (Date.now() - lastRequest);

    if (cooldownMs > 0 && remaining > 0) {
      return requestFailed(
        t(key('chat.cooldown'), {
          user: displayName,
          seconds: Math.ceil(remaining / 1000),
        }),
      );
    }
  }

  return null;
};

const resolveRequestSong = async (
  query: string,
  displayName: string,
): Promise<{ song: ResolvedSong } | RequestFailure> => {
  let song: ResolvedSong | undefined;

  try {
    song = await resolveRequest(query);
  } catch (error) {
    warn('Song search failed:', errorMessage(error));

    if (error instanceof SpotifyTrackNotFoundError) {
      return requestFailed(
        t(key('chat.spotify-not-found'), { user: displayName }),
      );
    }

    return requestFailed(t(key('chat.song-not-found'), { user: displayName }));
  }

  if (!song) {
    return requestFailed(t(key('chat.song-not-found'), { user: displayName }));
  }

  return { song };
};

/** Blocklists, duplicates and duration all reject a song without touching the player. */
const checkSongAllowed = (
  song: ResolvedSong,
  displayName: string,
): RequestFailure | null => {
  const blockedArtist = findBlockedEntry(
    song.author,
    parseBlocklist(state.config.blockedArtists),
  );

  if (blockedArtist) {
    return requestFailed(
      t(key('chat.blocked-artist'), {
        user: displayName,
        entry: blockedArtist,
      }),
    );
  }

  const blockedTrack = findBlockedEntry(
    song.title,
    parseBlocklist(state.config.blockedTracks),
  );

  if (blockedTrack) {
    return requestFailed(
      t(key('chat.blocked-track'), {
        user: displayName,
        entry: blockedTrack,
      }),
    );
  }

  if (
    !state.config.allowDuplicates &&
    (state.requests.some((request) => request.videoId === song.videoId) ||
      state.currentSong?.videoId === song.videoId)
  ) {
    return requestFailed(t(key('chat.duplicate'), { user: displayName }));
  }

  if (
    state.config.maxSongDurationMinutes > 0 &&
    song.durationSeconds !== undefined &&
    song.durationSeconds > state.config.maxSongDurationMinutes * 60
  ) {
    return requestFailed(
      t(key('chat.song-too-long'), {
        user: displayName,
        minutes: state.config.maxSongDurationMinutes,
      }),
    );
  }

  return null;
};

const checkSongAvailable = async (
  song: ResolvedSong,
  displayName: string,
): Promise<RequestFailure | null> => {
  if (await checkPlayable(song.videoId)) return null;

  return requestFailed(
    t(key('chat.song-unavailable'), {
      user: displayName,
      title: song.title,
    }),
  );
};

/** Adds the song to the player queue and records it as a pending request. */
const commitRequest = async (
  song: ResolvedSong,
  attempt: RequestAttempt,
  queue: QueueEntry[],
): Promise<AddRequestResult> => {
  const { userLogin, displayName, source, priority } = attempt;

  if (!state.config.allowDuplicates) {
    await removePlayerQueueCopies(song.videoId);
  }

  const added = await addToQueue(song.videoId, queue, priority);

  if (!added) {
    return requestFailed(t(key('chat.add-failed'), { user: displayName }));
  }

  if (source === 'chat') {
    state.lastRequestAt.set(userLogin, Date.now());
  }

  const request: SongRequest = {
    videoId: song.videoId,
    title: song.title,
    author: song.author,
    user: displayName,
    userLogin,
    requestedAt: Date.now(),
    source,
    priority,
  };

  if (priority) state.requests.unshift(request);
  else state.requests.push(request);

  if (priority && state.currentSong?.videoId !== song.videoId) {
    state.priorityRequest = {
      videoId: song.videoId,
      title: song.title,
      user: displayName,
    };
  }

  syncRendererRequests();

  const position = priority ? 1 : state.requests.length;

  return {
    ok: true,
    message: t(key(priority ? 'chat.priority-added' : 'chat.added'), {
      user: displayName,
      title: song.title,
      position,
    }),
    song,
    position,
  };
};

const addSongRequest = async (
  userLogin: string,
  displayName: string,
  query: string,
  source: RequestSource,
  priority = false,
): Promise<AddRequestResult> => {
  const cleanQuery = query.trim();

  if (cleanQuery.length > 200) {
    return requestFailed(
      t(key('chat.request-too-long'), { user: displayName }),
    );
  }

  const queue = await getQueueSnapshot();

  if (!queue) {
    return requestFailed(
      t(key('chat.player-not-ready'), { user: displayName }),
    );
  }

  pruneRequests(queue);

  const attempt: RequestAttempt = {
    userLogin,
    displayName,
    source,
    priority,
  };

  const limit = checkRequestLimits(attempt);
  if (limit) return limit;

  const resolved = await resolveRequestSong(cleanQuery, displayName);
  if ('message' in resolved) return resolved;

  const { song } = resolved;

  const blocked = checkSongAllowed(song, displayName);
  if (blocked) return blocked;

  const unavailable = await checkSongAvailable(song, displayName);
  if (unavailable) return unavailable;

  return commitRequest(song, attempt, queue);
};

const buildQueueMessage = async (): Promise<string> => {
  const snapshotAt = Date.now();
  const queue = await getQueueSnapshot();
  if (queue) pruneRequests(queue, snapshotAt);

  if (state.requests.length === 0) {
    return '';
  }

  const previewCount = Math.max(1, state.config.queuePreviewCount);
  const preview = state.requests.slice(0, previewCount);

  const lines = preview.map(
    (request, index) => `${index + 1}. ${request.title} (@${request.user})`,
  );

  const more =
    state.requests.length > preview.length
      ? t(key('chat.queue-more'), {
          extra: state.requests.length - preview.length,
        })
      : '';

  return `${t(key('chat.queue'), {
    total: state.requests.length,
    items: lines.join(' | '),
  })}${more}`;
};

const buildNowPlayingMessage = (): string => {
  if (!state.currentSong) return t(key('chat.nothing-playing'));

  const author = state.currentSong.author
    ? ` — ${state.currentSong.author}`
    : '';
  const duration = state.currentSong.lengthSeconds
    ? ` (${formatDuration(state.currentSong.lengthSeconds)})`
    : '';

  return `${t(key('chat.now-playing'), {
    title: state.currentSong.title,
  })}${author}${duration}`;
};

const buildHelpMessage = (): string => {
  const prefix = state.config.commandPrefix || '!';
  const { commands } = state.config;

  const line = (command: string, descriptionKey: string): string =>
    t(key(descriptionKey), { prefix, command });

  const lines: string[] = [];

  if (commands.request.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.requestCommand, 'sr'),
        'chat.help-request',
      ),
    );
  }
  if (commands.priority.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.priorityCommand, 'priority'),
        'chat.help-priority',
      ),
    );
  }
  if (commands.queue.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.queueCommand, 'queue'),
        'chat.help-queue',
      ),
    );
  }
  if (commands.skip.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.skipCommand, 'skip'),
        'chat.help-skip',
      ),
    );
  }
  if (commands.remove.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.removeCommand, 'remove'),
        'chat.help-remove',
      ),
    );
  }
  if (commands.nowPlaying.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.nowPlayingCommand, 'np'),
        'chat.help-now-playing',
      ),
    );
  }
  if (commands.play.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.playCommand, 'play'),
        'chat.help-play',
      ),
    );
  }
  if (commands.pause.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.pauseCommand, 'pause'),
        'chat.help-pause',
      ),
    );
  }
  if (commands.volume.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.volumeCommand, 'volume'),
        'chat.help-volume',
      ),
    );
  }
  if (commands.next.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.nextCommand, 'next'),
        'chat.help-next',
      ),
    );
  }
  if (commands.clearQueue.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.clearQueueCommand, 'clearqueue'),
        'chat.help-clear-queue',
      ),
    );
  }

  return lines.join(' | ');
};

const handleSkip = (message: ChatMessage): string => {
  const threshold = Math.max(0, state.config.skipVoteThreshold);

  // Skipping itself is silent: the track changes right away, so a message
  // would only spend chat quota. Only vote progress is reported.
  if (threshold <= 0) return '';

  if (state.skipVotes.has(message.userLogin)) {
    return t(key('chat.skip-already-voted'), { user: message.displayName });
  }

  state.skipVotes.add(message.userLogin);

  if (state.skipVotes.size >= threshold) {
    skipCurrent();
    return '';
  }

  return t(key('chat.skip-vote'), { votes: state.skipVotes.size, threshold });
};

const handleRemove = async (
  message: ChatMessage,
  argument: string,
): Promise<string> =>
  await withRequestLock(async () => {
    const queue = await getQueueSnapshot();
    if (queue) pruneRequests(queue);

    let target: SongRequest | undefined;

    if (argument && isPrivileged(message) && /^\d+$/.test(argument)) {
      const position = Number(argument);
      if (position >= 1 && position <= state.requests.length) {
        target = state.requests[position - 1];
      }
    }

    if (!target) {
      target = [...state.requests]
        .reverse()
        .find((request) => request.userLogin === message.userLogin);
    }

    if (!target) {
      return '';
    }

    const removed = target;
    const queueIndex =
      queue?.findIndex((item) => item.videoId === removed.videoId) ?? -1;

    if (queueIndex >= 0) {
      state.context?.ipc.send('peard:remove-from-queue', queueIndex);
    }

    state.requests = state.requests.filter(
      (request) => request.videoId !== removed.videoId,
    );

    if (state.priorityRequest?.videoId === removed.videoId) {
      state.priorityRequest = null;
    }

    syncRendererRequests();

    return t(key('chat.remove-done'), {
      user: message.displayName,
      title: removed.title,
    });
  });

const fulfillRedemption = async (
  redemption: ChannelPointRedemption,
): Promise<void> => {
  if (!state.config.channelPointsFulfill || !state.api) return;

  const scopes = state.api.getIdentity()?.scopes ?? [];
  if (!scopes.includes('channel:manage:redemptions')) return;

  try {
    await state.api.updateRedemptionStatus(
      redemption.broadcasterUserId,
      redemption.rewardId,
      redemption.id,
      'FULFILLED',
    );
  } catch (error) {
    warn('Failed to fulfill channel point redemption:', errorMessage(error));
  }
};

const cancelRedemption = async (
  redemption: ChannelPointRedemption,
): Promise<void> => {
  if (!state.config.channelPointsCancelOnFailure || !state.api) return;

  const scopes = state.api.getIdentity()?.scopes ?? [];
  if (!scopes.includes('channel:manage:redemptions')) return;

  try {
    await state.api.updateRedemptionStatus(
      redemption.broadcasterUserId,
      redemption.rewardId,
      redemption.id,
      'CANCELED',
    );
  } catch (error) {
    warn('Failed to cancel channel point redemption:', errorMessage(error));
  }
};

const handleRedemption = async (
  redemption: ChannelPointRedemption,
): Promise<void> => {
  if (!state.config.channelPointsEnabled) return;

  const expectedTitle = state.config.channelPointsRewardTitle
    .trim()
    .toLowerCase();
  if (!expectedTitle) return;

  if (redemption.rewardTitle.trim().toLowerCase() !== expectedTitle) {
    return;
  }

  if (isDuplicateRedemption(redemption.id)) return;

  const query = redemption.userInput.trim();
  if (!query) {
    if (state.config.announceInChat) {
      sayInChat(
        withMention(
          redemption.userName,
          t(key('chat.reward-needs-song'), { user: redemption.userName }),
        ),
      );
    }
    await cancelRedemption(redemption);
    return;
  }

  const outcome = enqueueRequest(
    redemption.userLogin,
    redemption.userName,
    query,
    'channel_points',
    { key: `redemption:${redemption.id}` },
  );

  if (!outcome.queued) {
    if (state.config.announceInChat) {
      sayInChat(withMention(redemption.userName, t(key('chat.busy'))));
    }
    await cancelRedemption(redemption);
    return;
  }

  const result = await outcome.done;

  // Dropped by a queue reset, so the viewer gets their points back.
  if (!result) {
    await cancelRedemption(redemption);
    return;
  }

  if (state.config.announceInChat) {
    sayInChat(withMention(redemption.userName, result.message));
  }

  if (result.ok) {
    await fulfillRedemption(redemption);
  } else {
    await cancelRedemption(redemption);
  }
};

/** Removes only requested songs, leaving the streamer's own queue intact. */
const clearRequestQueue = async (): Promise<void> => {
  // Waiting jobs must not land in the queue that is being cleared.
  songRequestQueue.cancelAll();

  await withRequestLock(async () => {
    const ids = new Set(state.requests.map((request) => request.videoId));
    state.requests = [];
    state.priorityRequest = null;
    syncRendererRequests();

    if (ids.size === 0) return;

    const queue = await getQueueSnapshot();
    if (!queue) return;

    const indices = queue
      .map((item, index) => (ids.has(item.videoId) ? index : -1))
      .filter((index) => index >= 0)
      .reverse();

    for (const index of indices) {
      state.context?.ipc.send('peard:remove-from-queue', index);
    }
  });
};

/** Threaded replies already show the recipient, so drop the leading mention. */
const stripLeadingMention = (text: string, message: ChatMessage): string => {
  const lower = text.toLowerCase();

  for (const name of [message.displayName, message.userLogin]) {
    if (!name) continue;

    const mention = `@${name.toLowerCase()}`;
    if (lower.startsWith(mention)) return text.slice(mention.length).trim();
  }

  return text;
};

const reply = (message: ChatMessage, text: string): void => {
  // Only the command message that will actually be removed loses its context:
  // mention the requester then, and keep threaded replies for everything else.
  const willBeDeleted =
    !state.config.anonymousMode &&
    state.config.removeLinks &&
    LINK_PATTERN.test(message.message);
  const chatText = truncateChat(
    willBeDeleted
      ? withMention(message.displayName, text)
      : stripLeadingMention(text, message),
  );

  // Anonymous mode cannot write to chat, so always surface replies in the app.
  if (state.config.announceInChat || state.config.anonymousMode) {
    sayInChat(chatText, willBeDeleted ? undefined : message.id);
  }

  log(`Reply to ${message.userLogin}: ${chatText}`);
};

/** Channel points have no chat message to reply to, so mention the user. */
const withMention = (userName: string, text: string): string =>
  text.includes(`@${userName}`) ? text : `@${userName} ${text}`;

interface CommandDefinition {
  access: keyof CommandAccessConfig;
  aliases: (config: Config) => string[];
  run: (message: ChatMessage, argument: string) => Promise<void> | void;
}

/**
 * Chooses the subscription outcome for a chat request. A bare command and a
 * queued job that was rejected as a duplicate stay silent on purpose.
 */
const queueChatRequest = async (
  message: ChatMessage,
  argument: string,
  priority: boolean,
): Promise<void> => {
  if (!argument) return;

  const outcome = enqueueRequest(
    message.userLogin,
    message.displayName,
    argument,
    'chat',
    { priority },
  );

  if (!outcome.queued) {
    if (outcome.reason === 'full') reply(message, t(key('chat.busy')));
    return;
  }

  const result = await outcome.done;
  if (result) reply(message, result.message);
};

const COMMANDS: CommandDefinition[] = [
  {
    access: 'priority',
    aliases: (config) => [config.priorityCommand, 'priority', 'pr'],
    run: (message, argument) => queueChatRequest(message, argument, true),
  },
  {
    access: 'request',
    aliases: (config) => [
      config.requestCommand,
      'sr',
      'songrequest',
      'request',
    ],
    run: (message, argument) => queueChatRequest(message, argument, false),
  },
  {
    access: 'queue',
    aliases: (config) => [config.queueCommand, 'queue', 'q'],
    run: async (message) => {
      const text = await buildQueueMessage();
      if (text) reply(message, text);
    },
  },
  {
    access: 'skip',
    aliases: (config) => [config.skipCommand, 'skip', 'voteskip'],
    run: (message) => {
      const text = handleSkip(message);
      if (text) reply(message, text);
    },
  },
  {
    access: 'remove',
    aliases: (config) => [config.removeCommand, 'remove', 'wrongsong'],
    run: async (message, argument) => {
      const text = await handleRemove(message, argument);
      if (text) reply(message, text);
    },
  },
  {
    access: 'nowPlaying',
    aliases: (config) => [config.nowPlayingCommand, 'np', 'song'],
    run: (message) => {
      reply(message, buildNowPlayingMessage());
    },
  },
  {
    access: 'help',
    aliases: (config) => [config.helpCommand, 'help', 'commands'],
    run: (message) => {
      reply(message, buildHelpMessage());
    },
  },
  {
    access: 'pause',
    aliases: (config) => [config.pauseCommand, 'pause'],
    run: (message) => {
      state.context?.ipc.send('peard:pause');
      reply(message, t(key('chat.paused')));
    },
  },
  {
    access: 'play',
    aliases: (config) => [config.playCommand, 'play', 'resume'],
    run: (message) => {
      state.context?.ipc.send('peard:play');
      reply(message, t(key('chat.resumed')));
    },
  },
  {
    access: 'volume',
    aliases: (config) => [config.volumeCommand, 'volume'],
    run: (_message, argument) => {
      const volume = Number(argument);
      if (!argument || !Number.isFinite(volume) || volume < 0 || volume > 100) {
        return;
      }

      // Volume changes are silent on purpose: a reply per command would only
      // flood the chat with messages that carry no new information.
      state.context?.ipc.send('peard:update-volume', Math.round(volume));
    },
  },
  {
    access: 'next',
    aliases: (config) => [config.nextCommand, 'next'],
    run: (message) => {
      skipCurrent();
      reply(message, t(key('chat.next')));
    },
  },
  {
    access: 'clearQueue',
    aliases: (config) => [config.clearQueueCommand, 'clearqueue'],
    run: async (message) => {
      await clearRequestQueue();
      reply(message, t(key('chat.queue-cleared')));
    },
  },
];

/**
 * Config values are comma separated alias lists, so every command name is
 * expanded and normalised before it is matched against the incoming message.
 */
const buildCommandIndex = (config: Config): Map<string, CommandDefinition> => {
  const index = new Map<string, CommandDefinition>();

  for (const definition of COMMANDS) {
    const names = definition
      .aliases(config)
      .flatMap((value) => value.split(','))
      .map((value) => value.trim().toLowerCase().replace(/^!/, ''))
      .filter(Boolean);

    for (const name of names) index.set(name, definition);
  }

  return index;
};

const commandIndexes = new WeakMap<Config, Map<string, CommandDefinition>>();

const commandsFor = (config: Config): Map<string, CommandDefinition> => {
  const cached = commandIndexes.get(config);
  if (cached) return cached;

  const index = buildCommandIndex(config);
  commandIndexes.set(state.config, index);

  return index;
};

const handleChatMessage = async (message: ChatMessage): Promise<void> => {
  if (!state.started) return;

  // Only ignore the echo of our own replies, not every message from the
  // authenticated account: the broadcaster usually tests with that account.
  if (isOwnChatMessage(message.message)) return;

  const prefix = state.config.commandPrefix || '!';
  if (!message.message.startsWith(prefix)) return;

  const body = message.message.slice(prefix.length).trim();
  if (!body) return;

  const [rawCommand, ...rest] = body.split(/\s+/);
  const command = rawCommand.toLowerCase();
  const argument = rest.join(' ').trim();

  const definition = commandsFor(state.config).get(command);
  if (!definition) return;

  if (!(await allow(message, state.config.commands[definition.access]))) return;

  await definition.run(message, argument);
};

const SECRET_FIELDS = [
  'accessToken',
  'refreshToken',
  'botAccessToken',
  'botRefreshToken',
  'spotifyClientSecret',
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

  await connect();
};

export const stop = (): void => {
  ipcMain.removeListener('peard:video-src-changed', onVideoSrcChanged);
  ipcMain.removeListener('twitch-sr:search-result', onSearchResult);
  ipcMain.removeListener('twitch-sr:check-result', onCheckResult);
  ipcMain.removeListener('twitch-sr:requests-ready', onRequestsReady);

  state.queueCancel?.();
  disconnect();
  state.context?.ipc.send('twitch-sr:requests', []);

  for (const pending of state.pendingSearches.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error('Plugin stopped'));
  }

  for (const pending of state.pendingChecks.values()) {
    clearTimeout(pending.timer);
    pending.resolve(true);
  }

  followerCache.clear();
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
    await connect();
  }
};

export const reconnectTwitch = async (): Promise<void> => {
  if (state.started) await connect();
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
  waiting: songRequestQueue.size,
  currentSong: state.currentSong,
});

export const backend = {
  start,
  stop,
  onConfigChange,
};
