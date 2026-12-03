import {
  decryptSecretWithRefresh,
  encryptSecret,
  SecureStorageUnavailableError,
} from '../secrets';
import {
  asArray,
  asJsonObject,
  asNumber,
  asString,
  errorMessage,
  log,
  secondsToMs,
  sleep,
} from '../utils';

import type { TwitchSongRequestsConfig } from '../types';

const TWITCH_API = 'https://api.twitch.tv/helix';
const TWITCH_OAUTH = 'https://id.twitch.tv/oauth2';

export const REQUIRED_SCOPES = [
  'chat:read',
  'chat:edit',
  'channel:read:redemptions',
  'channel:manage:redemptions',
  'moderator:read:followers',
  'moderator:manage:chat_messages',
] as const;

/** The bot reads and writes chat and can delete messages when it is a moderator. */
export const BOT_SCOPES = [
  'chat:read',
  'chat:edit',
  'moderator:manage:chat_messages',
] as const;

export type TwitchAccount = 'main' | 'bot';

export interface TwitchIdentity {
  login: string;
  userId: string;
  clientId: string;
  scopes: string[];
  expiresIn: number;
}

export interface TwitchTokens {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  scopes: string[];
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

const readJson = async (response: Response): Promise<unknown> => {
  try {
    const data: unknown = await response.json();
    return data;
  } catch {
    return undefined;
  }
};

const readError = async (response: Response): Promise<string> => {
  const data = asJsonObject(await readJson(response));
  return (
    asString(data?.message) ??
    asString(data?.error_description) ??
    asString(data?.error) ??
    `HTTP ${response.status}`
  );
};

/**
 * Twitch returns scopes as an array from `/oauth2/validate` and from the token
 * endpoint, but some responses use a space separated string.
 */
const parseScopes = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map((scope) => asString(scope)?.trim() ?? '').filter(Boolean);
  }

  const text = asString(value);
  if (!text) return [];

  return text
    .split(' ')
    .map((scope) => scope.trim())
    .filter(Boolean);
};

const TWITCH_TIMEOUT_MS = 10_000;

export const validateToken = async (
  token: string,
): Promise<TwitchIdentity | null> => {
  if (!token) return null;

  try {
    const response = await fetch(`${TWITCH_OAUTH}/validate`, {
      headers: {
        Authorization: `OAuth ${token}`,
      },
      signal: AbortSignal.timeout(TWITCH_TIMEOUT_MS),
    });

    if (!response.ok) return null;

    const data = asJsonObject(await readJson(response));
    const login = asString(data?.login);
    const userId = asString(data?.user_id);
    const clientId = asString(data?.client_id);

    if (!login || !userId || !clientId) return null;

    return {
      login,
      userId,
      clientId,
      scopes: parseScopes(data?.scopes),
      expiresIn: asNumber(data?.expires_in) ?? 0,
    };
  } catch (error) {
    log('Failed to validate Twitch token:', errorMessage(error));
    return null;
  }
};

export const requestDeviceCode = async (
  clientId: string,
  scopes: readonly string[] = REQUIRED_SCOPES,
): Promise<DeviceCode> => {
  const body = new URLSearchParams({
    client_id: clientId,
    scopes: scopes.join(' '),
  });

  const response = await fetch(`${TWITCH_OAUTH}/device`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
    signal: AbortSignal.timeout(TWITCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Twitch device login failed: ${await readError(response)}`);
  }

  const data = asJsonObject(await readJson(response));
  const deviceCode = asString(data?.device_code);
  const userCode = asString(data?.user_code);
  const verificationUri = asString(data?.verification_uri);
  const expiresIn = asNumber(data?.expires_in);
  const interval = asNumber(data?.interval);

  if (!deviceCode || !userCode || !verificationUri || !expiresIn) {
    throw new Error('Twitch device login returned an unexpected response');
  }

  return {
    deviceCode,
    userCode,
    verificationUri,
    expiresIn,
    interval: interval ?? 5,
  };
};

export const pollDeviceToken = async (
  clientId: string,
  deviceCode: DeviceCode,
  scopes: readonly string[] = REQUIRED_SCOPES,
): Promise<TwitchTokens> => {
  const deadline = Date.now() + secondsToMs(deviceCode.expiresIn);
  let interval = Math.max(1, deviceCode.interval);

  while (Date.now() < deadline) {
    await sleep(interval * 1000);

    const body = new URLSearchParams({
      client_id: clientId,
      scopes: scopes.join(' '),
      device_code: deviceCode.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });

    const response = await fetch(`${TWITCH_OAUTH}/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(TWITCH_TIMEOUT_MS),
    });

    const data = asJsonObject(await readJson(response));

    if (response.ok) {
      const accessToken = asString(data?.access_token);
      if (!accessToken) {
        throw new Error('Twitch device login returned no access token');
      }

      return {
        accessToken,
        refreshToken: asString(data?.refresh_token),
        expiresIn: asNumber(data?.expires_in) ?? 0,
        scopes: parseScopes(data?.scope),
      };
    }

    const message = asString(data?.message) ?? '';
    if (message === 'authorization_pending') continue;
    if (message === 'slow_down') {
      interval += 5;
      continue;
    }

    throw new Error(
      `Twitch device login failed: ${message || (await readError(response))}`,
    );
  }

  throw new Error('Twitch device code expired. Please try again.');
};

export const refreshAccessToken = async (
  clientId: string,
  refreshToken: string,
): Promise<TwitchTokens | null> => {
  try {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    });

    const response = await fetch(`${TWITCH_OAUTH}/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(TWITCH_TIMEOUT_MS),
    });

    if (!response.ok) return null;

    const data = asJsonObject(await readJson(response));
    const accessToken = asString(data?.access_token);
    if (!accessToken) return null;

    return {
      accessToken,
      refreshToken: asString(data?.refresh_token) ?? refreshToken,
      expiresIn: asNumber(data?.expires_in) ?? 0,
      scopes: parseScopes(data?.scope),
    };
  } catch (error) {
    log('Failed to refresh Twitch token:', errorMessage(error));
    return null;
  }
};

export class TwitchApi {
  private identity: TwitchIdentity | null = null;
  private readonly broadcasterIds = new Map<string, string | null>();

  constructor(
    private readonly getConfig: () => TwitchSongRequestsConfig,
    private readonly saveConfig: (
      patch: Partial<TwitchSongRequestsConfig>,
    ) => Promise<void>,
    private readonly account: TwitchAccount = 'main',
  ) {}

  getIdentity(): TwitchIdentity | null {
    return this.identity;
  }

  private storedTokens(): {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
  } {
    const config = this.getConfig();

    return this.account === 'bot'
      ? {
          accessToken: config.botAccessToken,
          refreshToken: config.botRefreshToken,
          expiresAt: config.botTokenExpiresAt,
        }
      : {
          accessToken: config.accessToken,
          refreshToken: config.refreshToken,
          expiresAt: config.tokenExpiresAt,
        };
  }

  private async tokenPatch(
    tokens: TwitchTokens,
    previousRefreshToken: string,
  ): Promise<Partial<TwitchSongRequestsConfig>> {
    const accessToken = await encryptSecret(tokens.accessToken);
    const refreshToken = await encryptSecret(
      tokens.refreshToken ?? previousRefreshToken,
    );
    const expiresAt = Date.now() + secondsToMs(tokens.expiresIn);

    return this.account === 'bot'
      ? {
          botAccessToken: accessToken,
          botRefreshToken: refreshToken,
          botTokenExpiresAt: expiresAt,
        }
      : { accessToken, refreshToken, tokenExpiresAt: expiresAt };
  }

  async getAccessToken(forceRefresh = false): Promise<string | null> {
    const config = this.getConfig();
    const stored = this.storedTokens();

    const access = await decryptSecretWithRefresh(stored.accessToken);
    const refresh = await decryptSecretWithRefresh(stored.refreshToken);
    const token = access.value;

    // The OS key can rotate; store the value encrypted with the new key.
    const reencrypted: Partial<TwitchSongRequestsConfig> = {};
    if (access.reencrypted) {
      if (this.account === 'bot')
        reencrypted.botAccessToken = access.reencrypted;
      else reencrypted.accessToken = access.reencrypted;
    }
    if (refresh.reencrypted) {
      if (this.account === 'bot') {
        reencrypted.botRefreshToken = refresh.reencrypted;
      } else {
        reencrypted.refreshToken = refresh.reencrypted;
      }
    }
    if (Object.keys(reencrypted).length > 0) await this.saveConfig(reencrypted);

    if (!token) return null;

    const isFresh =
      stored.expiresAt > 0 && Date.now() < stored.expiresAt - 60_000;

    if (!forceRefresh && isFresh) {
      return token;
    }

    if (!forceRefresh) {
      const identity = await validateToken(token);
      if (identity) {
        this.identity = identity;
        return token;
      }
    }

    const refreshToken = refresh.value;
    if (!refreshToken || !config.clientId) return null;

    const refreshed = await refreshAccessToken(config.clientId, refreshToken);
    if (!refreshed) return null;

    this.identity = await validateToken(refreshed.accessToken);

    try {
      await this.saveConfig(await this.tokenPatch(refreshed, refreshToken));
    } catch (error) {
      // Without secure storage the refreshed token is used for this session
      // only; it must never be written as plain text.
      if (!(error instanceof SecureStorageUnavailableError)) throw error;
    }

    return refreshed.accessToken;
  }

  async validate(): Promise<TwitchIdentity | null> {
    const token = await this.getAccessToken();
    if (!token) {
      this.identity = null;
      return null;
    }

    this.identity = await validateToken(token);
    return this.identity;
  }

  async getUserByLogin(
    login: string,
  ): Promise<{ id: string; login: string; displayName: string } | null> {
    const data = asJsonObject(
      await this.helix(`/users?login=${encodeURIComponent(login)}`),
    );
    const user = asJsonObject(asArray(data?.data)[0]);
    const id = asString(user?.id);
    const userLogin = asString(user?.login);

    if (!id || !userLogin) return null;

    return {
      id,
      login: userLogin,
      displayName: asString(user?.display_name) ?? userLogin,
    };
  }

  private async resolveBroadcasterId(login: string): Promise<string | null> {
    const channel = login.trim().toLowerCase();
    if (!channel) return null;

    if (this.broadcasterIds.has(channel)) {
      return this.broadcasterIds.get(channel) ?? null;
    }

    // The map is a small cache, not a history of every channel seen.
    if (this.broadcasterIds.size >= 50) this.broadcasterIds.clear();

    const user = await this.getUserByLogin(channel);
    const id = user?.id ?? null;
    this.broadcasterIds.set(channel, id);

    return id;
  }

  async isFollower(userId: string): Promise<boolean> {
    const channel = this.getConfig().channel.trim().toLowerCase();
    if (!channel || !userId) return false;

    const broadcasterId = await this.resolveBroadcasterId(channel);
    if (!broadcasterId) return false;

    const data = asJsonObject(
      await this.helix(
        `/channels/followers?broadcaster_id=${encodeURIComponent(
          broadcasterId,
        )}&user_id=${encodeURIComponent(userId)}`,
      ),
    );

    return asArray(data?.data).length > 0;
  }

  async createEventSubSubscription(
    sessionId: string,
    broadcasterUserId: string,
  ): Promise<string | null> {
    const data = asJsonObject(
      await this.helix('/eventsub/subscriptions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'channel.channel_points_custom_reward_redemption.add',
          version: '1',
          condition: {
            broadcaster_user_id: broadcasterUserId,
          },
          transport: {
            method: 'websocket',
            session_id: sessionId,
          },
        }),
      }),
    );

    return asString(asJsonObject(asArray(data?.data)[0])?.id) ?? null;
  }

  async deleteEventSubSubscription(subscriptionId: string): Promise<void> {
    await this.helix(
      `/eventsub/subscriptions?id=${encodeURIComponent(subscriptionId)}`,
      { method: 'DELETE' },
    );
  }

  async updateRedemptionStatus(
    broadcasterUserId: string,
    rewardId: string,
    redemptionId: string,
    status: 'FULFILLED' | 'CANCELED',
  ): Promise<void> {
    await this.helix(
      `/channel_points/custom_rewards/redemptions?broadcaster_id=${encodeURIComponent(
        broadcasterUserId,
      )}&reward_id=${encodeURIComponent(rewardId)}&id=${encodeURIComponent(
        redemptionId,
      )}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status }),
      },
    );
  }

  /**
   * Deletes a single chat message. The signed-in account must be the
   * broadcaster or a moderator of the channel and the token must include the
   * `moderator:manage:chat_messages` scope.
   */
  async deleteChatMessage(
    messageId: string,
    channelLogin: string,
  ): Promise<void> {
    const identity = this.identity ?? (await this.validate());
    if (!identity) throw new Error('Twitch account is not connected');

    if (!identity.scopes.includes('moderator:manage:chat_messages')) {
      throw new Error(
        'Twitch token is missing the moderator:manage:chat_messages scope; sign in again',
      );
    }

    const broadcasterId = await this.resolveBroadcasterId(channelLogin);
    if (!broadcasterId) {
      throw new Error(`Twitch channel not found: ${channelLogin}`);
    }

    await this.helix(
      `/moderation/chat?broadcaster_id=${encodeURIComponent(
        broadcasterId,
      )}&moderator_id=${encodeURIComponent(
        identity.userId,
      )}&message_id=${encodeURIComponent(messageId)}`,
      { method: 'DELETE' },
    );
  }

  async helix(path: string, init: RequestInit = {}): Promise<unknown> {
    const config = this.getConfig();
    if (!config.clientId) {
      throw new Error('Twitch Client ID is not configured');
    }

    const request = async (token: string): Promise<Response> => {
      const headers = new Headers(init.headers);
      headers.set('Client-Id', config.clientId);
      headers.set('Authorization', `Bearer ${token}`);

      return await fetch(`${TWITCH_API}${path}`, {
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(TWITCH_TIMEOUT_MS),
      });
    };

    let token = await this.getAccessToken();
    if (!token) throw new Error('Twitch account is not connected');

    let response = await request(token);

    if (response.status === 401) {
      token = await this.getAccessToken(true);
      if (!token) throw new Error('Twitch token refresh failed');
      response = await request(token);
    }

    if (!response.ok) {
      throw new Error(
        `Twitch API request failed (${response.status}): ${await readError(
          response,
        )}`,
      );
    }

    if (response.status === 204) return undefined;

    return await readJson(response);
  }
}
