import { resetFollowerCache } from './followers';
import { state } from './state';
import { TwitchApi, type TwitchIdentity } from './twitch/api';
import {
  TwitchEventSubClient,
  type ChannelPointRedemption,
} from './twitch/eventsub';
import { TwitchIrcClient, type ChatMessage } from './twitch/irc';
import { errorMessage, log, normaliseChannel, warn } from './utils';

import type { TwitchSongRequestsConfig } from './types';

type Config = TwitchSongRequestsConfig;

export interface ConnectionHooks {
  onChatMessage: (message: ChatMessage) => void;
  onRedemption: (redemption: ChannelPointRedemption) => void;
  onDisconnect: () => void;
}

export interface Connection {
  connect: () => Promise<void>;
  disconnect: () => void;
  reconnect: () => Promise<void>;
}

/**
 * Channel used for the current mode: the anonymous mode has its own channel
 * setting, so signing in with Twitch never picks up the anonymous one.
 */
export const activeChannel = (source: Config = state.config): string =>
  normaliseChannel(
    source.anonymousMode ? source.anonymousChannel : source.channel,
  );

/**
 * Deletes a chat message through the Helix moderation endpoint. Twitch no
 * longer supports the `/delete` chat command, and the account must be the
 * broadcaster or a moderator with the `moderator:manage:chat_messages` scope.
 */
export const deleteChatMessage = async (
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

export const createConnection = (hooks: ConnectionHooks): Connection => {
  const disconnect = (): void => {
    // Waiting requests belong to the connection that is going away.
    hooks.onDisconnect();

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

  const connect = async (): Promise<void> => {
    const generation = (state.connectGeneration += 1);
    const snapshot = state.config;

    resetFollowerCache();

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

    if (
      identity &&
      !identity.scopes.includes('moderator:manage:chat_messages')
    ) {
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
        hooks.onChatMessage(message);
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
          hooks.onRedemption(redemption);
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

  const reconnect = async (): Promise<void> => {
    if (state.started) await connect();
  };

  return { connect, disconnect, reconnect };
};
