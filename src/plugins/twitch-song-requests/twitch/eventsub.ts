import { asJsonObject, asString, errorMessage, log } from '../utils';

import type { TwitchApi } from './api';

export type EventSubStatus =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error';

export interface ChannelPointRedemption {
  id: string;
  broadcasterUserId: string;
  rewardId: string;
  rewardTitle: string;
  userName: string;
  userLogin: string;
  userId: string;
  userInput: string;
  status: string;
  redeemedAt: string;
}

const EVENTSUB_URL = 'wss://eventsub.wss.twitch.tv/ws';
const EVENTSUB_HOST = 'eventsub.wss.twitch.tv';

const isTrustedReconnectUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' && url.hostname === EVENTSUB_HOST;
  } catch {
    return false;
  }
};

export class TwitchEventSubClient {
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectUrl: string | null = null;
  private sessionId: string | null = null;
  private subscriptionId: string | null = null;
  private broadcasterUserId: string | null = null;
  private subscribing = false;

  constructor(
    private readonly api: TwitchApi,
    private readonly onRedemption: (redemption: ChannelPointRedemption) => void,
    private readonly onStatus: (
      status: EventSubStatus,
      detail?: string,
    ) => void,
  ) {}

  async connect(broadcasterUserId: string): Promise<void> {
    this.stopped = false;

    const identity = await this.api.validate();
    if (!identity) {
      throw new Error('A valid Twitch account is required for channel points');
    }

    if (!identity.scopes.includes('channel:read:redemptions')) {
      throw new Error(
        'The Twitch token is missing the channel:read:redemptions scope',
      );
    }

    this.broadcasterUserId = broadcasterUserId;
    this.open(EVENTSUB_URL);
  }

  disconnect(): void {
    this.stopped = true;
    this.clearReconnectTimer();

    if (this.subscriptionId) {
      const subscriptionId = this.subscriptionId;
      this.subscriptionId = null;
      this.api.deleteEventSubSubscription(subscriptionId).catch((error) => {
        log('Failed to remove EventSub subscription:', errorMessage(error));
      });
    }

    this.sessionId = null;

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }

    this.onStatus('disconnected');
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private open(url: string): void {
    if (this.stopped) return;

    this.onStatus('connecting');
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
    });

    ws.addEventListener('message', (event) => {
      const data: unknown = event.data;
      if (typeof data !== 'string') return;

      for (const line of data.split('\r\n')) {
        if (!line) continue;
        this.handleMessage(line);
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.onStatus('error', 'EventSub WebSocket error');
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.onStatus('disconnected');

      if (this.stopped) return;

      if (this.reconnectUrl) {
        const reconnectUrl = this.reconnectUrl;
        this.reconnectUrl = null;
        this.open(reconnectUrl);
        return;
      }

      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;

    const delay = Math.min(
      60_000,
      1000 * Math.pow(2, Math.min(this.reconnectAttempt, 6)),
    );
    this.reconnectAttempt += 1;

    log(`Reconnecting to Twitch EventSub in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open(EVENTSUB_URL);
    }, delay);
  }

  private handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    const message = asJsonObject(parsed);
    const metadata = asJsonObject(message?.metadata);
    const payload = asJsonObject(message?.payload);
    const messageType = asString(metadata?.message_type);

    switch (messageType) {
      case 'session_welcome': {
        const session = asJsonObject(payload?.session);
        const sessionId = asString(session?.id);
        if (!sessionId) return;

        const isSameSession = sessionId === this.sessionId;
        this.sessionId = sessionId;

        // A `session_reconnect` keeps the same session (and its
        // subscriptions), so only subscribe for brand-new sessions.
        if (isSameSession && this.subscriptionId) return;

        this.subscriptionId = null;
        this.subscribe().catch((error) => {
          this.onStatus('error', errorMessage(error));
        });
        return;
      }

      case 'session_keepalive':
        return;

      case 'session_reconnect': {
        const session = asJsonObject(payload?.session);
        const reconnectUrl = asString(session?.reconnect_url);
        if (!reconnectUrl) return;

        // Never open a URL supplied by the server without checking it.
        if (!isTrustedReconnectUrl(reconnectUrl)) {
          this.onStatus(
            'error',
            'EventSub returned an untrusted reconnect URL',
          );
          this.ws?.close();
          return;
        }

        this.reconnectUrl = reconnectUrl;
        this.ws?.close();
        return;
      }

      case 'notification': {
        const subscription = asJsonObject(payload?.subscription);
        const type = asString(subscription?.type);
        if (type !== 'channel.channel_points_custom_reward_redemption.add') {
          return;
        }

        const redemption = parseRedemption(payload?.event);
        if (redemption) this.onRedemption(redemption);
        return;
      }

      case 'revocation': {
        const subscription = asJsonObject(payload?.subscription);
        this.subscriptionId = null;
        this.onStatus(
          'error',
          `EventSub subscription revoked: ${asString(subscription?.type) ?? 'unknown'}`,
        );
        return;
      }

      default:
        return;
    }
  }

  private async subscribe(): Promise<void> {
    if (
      this.subscribing ||
      this.stopped ||
      !this.sessionId ||
      !this.broadcasterUserId
    ) {
      return;
    }

    this.subscribing = true;

    try {
      const subscriptionId = await this.api.createEventSubSubscription(
        this.sessionId,
        this.broadcasterUserId,
      );

      if (!subscriptionId) {
        throw new Error('Twitch did not return a subscription id');
      }

      this.subscriptionId = subscriptionId;
      this.onStatus('connected');
    } catch (error) {
      this.onStatus('error', errorMessage(error));
    } finally {
      this.subscribing = false;
    }
  }
}

const parseRedemption = (
  value: unknown,
): ChannelPointRedemption | undefined => {
  const event = asJsonObject(value);
  if (!event) return undefined;

  const reward = asJsonObject(event.reward);
  const id = asString(event.id);
  const broadcasterUserId = asString(event.broadcaster_user_id);
  const rewardId = asString(reward?.id);
  const userLogin = asString(event.user_login);

  if (!id || !broadcasterUserId || !rewardId || !userLogin) {
    return undefined;
  }

  return {
    id,
    broadcasterUserId,
    rewardId,
    rewardTitle: asString(reward?.title) ?? '',
    userName: asString(event.user_name) ?? userLogin,
    userLogin,
    userId: asString(event.user_id) ?? '',
    userInput: asString(event.user_input) ?? '',
    status: asString(event.status) ?? '',
    redeemedAt: asString(event.redeemed_at) ?? '',
  };
};
