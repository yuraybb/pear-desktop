import { log, randomInt, truncateChat, warn } from '../utils';

export type IrcStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

export interface ChatMessage {
  userLogin: string;
  displayName: string;
  userId?: string;
  /** Twitch message id, used to send a threaded reply. */
  id?: string;
  message: string;
  isBroadcaster: boolean;
  isMod: boolean;
  isSubscriber: boolean;
  badges: string[];
}

export interface TwitchIrcOptions {
  channel: string;
  username?: string;
  token?: string;
  onMessage: (message: ChatMessage) => void;
  onStatus: (status: IrcStatus, detail?: string) => void;
}

const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
const SEND_INTERVAL_MS = 1500;

const unescapeTagValue = (value: string): string =>
  value.replace(/\\([s:r\\n])/g, (_, character: string) => {
    switch (character) {
      case 's':
        return ' ';
      case ':':
        return ';';
      case 'r':
        return '\r';
      case 'n':
        return '\n';
      default:
        return '\\';
    }
  });

const parseTags = (rawTags: string): Map<string, string> => {
  const tags = new Map<string, string>();

  for (const pair of rawTags.split(';')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;

    const key = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    tags.set(key, unescapeTagValue(value));
  }

  return tags;
};

interface ParsedLine {
  tags: Map<string, string>;
  prefix?: string;
  command: string;
  params: string[];
  trailing: string;
}

const parseLine = (line: string): ParsedLine | undefined => {
  let rest = line;
  const tags = new Map<string, string>();

  if (rest.startsWith('@')) {
    const space = rest.indexOf(' ');
    if (space === -1) return undefined;
    tags.clear();
    for (const [key, value] of parseTags(rest.slice(1, space))) {
      tags.set(key, value);
    }
    rest = rest.slice(space + 1);
  }

  let prefix: string | undefined;
  if (rest.startsWith(':')) {
    const space = rest.indexOf(' ');
    if (space === -1) return undefined;
    prefix = rest.slice(1, space);
    rest = rest.slice(space + 1);
  }

  const space = rest.indexOf(' ');
  const command = (space === -1 ? rest : rest.slice(0, space)).toUpperCase();
  const paramsPart = space === -1 ? '' : rest.slice(space + 1);

  const trailingIndex = paramsPart.indexOf(' :');
  const params =
    trailingIndex === -1
      ? paramsPart.split(' ').filter(Boolean)
      : paramsPart.slice(0, trailingIndex).split(' ').filter(Boolean);
  const trailing =
    trailingIndex === -1 ? '' : paramsPart.slice(trailingIndex + 2);

  return { tags, prefix, command, params, trailing };
};

const prefixNick = (prefix: string | undefined): string => {
  if (!prefix) return '';
  const bang = prefix.indexOf('!');
  return bang === -1 ? prefix : prefix.slice(0, bang);
};

const splitBadges = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((badge) => badge.split('/')[0] ?? '')
    .filter(Boolean);

export class TwitchIrcClient {
  private readonly options: TwitchIrcOptions;
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sendTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sendQueue: { text: string; replyToId?: string }[] = [];
  private lastSentAt = 0;
  private readonly anonymousNick = `justinfan${randomInt(10_000, 100_000)}`;

  constructor(options: TwitchIrcOptions) {
    this.options = options;
  }

  connect(): void {
    this.stopped = false;
    this.open();
  }

  disconnect(): void {
    this.stopped = true;
    this.clearTimers();
    this.sendQueue.length = 0;
    this.lastSentAt = 0;

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }

    this.options.onStatus('disconnected');
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  canSend(): boolean {
    return Boolean(this.options.token && this.options.username);
  }

  /**
   * Sends a chat message. When `replyToId` is a Twitch message id, the message
   * is posted as a threaded reply to that message.
   */
  say(message: string, replyToId?: string): boolean {
    if (!this.canSend()) return false;

    const text = truncateChat(message);
    if (!text) return false;

    // Messages queued while the socket is closed would be flushed after a
    // reconnect, long after the command they answer.
    if (!this.isConnected()) return false;

    const parentId = (replyToId ?? '').replace(/[^A-Za-z0-9-]/g, '');
    this.sendQueue.push({ text, replyToId: parentId || undefined });
    if (this.sendQueue.length > 50) this.sendQueue.shift();
    this.flushSendQueue();

    return true;
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.sendTimer) {
      clearTimeout(this.sendTimer);
      this.sendTimer = null;
    }
  }

  private open(url = IRC_URL): void {
    if (this.stopped) return;

    this.options.onStatus('connecting');
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;

      this.reconnectAttempt = 0;
      const username = this.options.username ?? this.anonymousNick;

      // Anonymous viewers connect as `justinfan…` without a PASS.
      if (this.options.token) {
        this.sendRaw(`PASS oauth:${this.options.token.replace(/^oauth:/, '')}`);
      }

      this.sendRaw(`NICK ${username}`);
      this.sendRaw('CAP REQ :twitch.tv/tags twitch.tv/commands');
      this.sendRaw(`JOIN #${this.options.channel}`);

      this.options.onStatus('connected');
      this.flushSendQueue();
    });

    ws.addEventListener('message', (event) => {
      const data: unknown = event.data;

      if (typeof data === 'string') {
        this.handleLines(data);
        return;
      }

      if (data instanceof ArrayBuffer) {
        this.handleLines(new TextDecoder().decode(data));
        return;
      }

      if (ArrayBuffer.isView(data)) {
        this.handleLines(
          new TextDecoder().decode(
            new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          ),
        );
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.options.onStatus('error', 'WebSocket error');
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.options.onStatus('disconnected');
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

    log(`Reconnecting to Twitch chat in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private sendRaw(message: string): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;

    try {
      this.ws.send(message);
    } catch (error) {
      warn('Failed to send IRC message:', error);
    }
  }

  private flushSendQueue(): void {
    if (this.stopped || this.sendTimer || this.sendQueue.length === 0) return;
    if (!this.isConnected()) return;

    const elapsed = Date.now() - this.lastSentAt;
    const wait = Math.max(0, SEND_INTERVAL_MS - elapsed);

    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;

      const message = this.sendQueue.shift();
      if (!message) return;

      this.lastSentAt = Date.now();
      const replyTag = message.replyToId
        ? `@reply-parent-msg-id=${message.replyToId} `
        : '';
      this.sendRaw(
        `${replyTag}PRIVMSG #${this.options.channel} :${message.text}`,
      );
      this.flushSendQueue();
    }, wait);
  }

  private handleLines(raw: string): void {
    for (const line of raw.split('\r\n')) {
      if (!line) continue;
      this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    const parsed = parseLine(line);
    if (!parsed) return;

    switch (parsed.command) {
      case 'PING':
        this.sendRaw('PONG :tmi.twitch.tv');
        return;

      case 'RECONNECT':
        this.ws?.close();
        return;

      case 'NOTICE': {
        const text = parsed.trailing;
        if (
          text.toLowerCase().includes('login authentication failed') ||
          text.toLowerCase().includes('improperly formatted auth')
        ) {
          this.options.onStatus('error', text);
        } else {
          log('Twitch notice:', text);
        }
        return;
      }

      case 'PRIVMSG':
        this.handlePrivMsg(parsed);
        return;

      default:
        return;
    }
  }

  private handlePrivMsg(parsed: ParsedLine): void {
    // Commands from any other channel (a multi-channel JOIN or a spoofed line)
    // must never be executed as if they came from the configured channel.
    const target = (parsed.params[0] ?? '').toLowerCase();
    if (target !== `#${this.options.channel.toLowerCase()}`) return;

    const userLogin = prefixNick(parsed.prefix).toLowerCase();
    const displayName = parsed.tags.get('display-name') || userLogin;
    const badges = splitBadges(parsed.tags.get('badges'));
    const isBroadcaster =
      badges.includes('broadcaster') ||
      userLogin === this.options.channel.toLowerCase();

    const tags = parsed.tags;

    this.options.onMessage({
      userLogin,
      displayName,
      userId: tags.get('user-id'),
      id: tags.get('id'),
      message: parsed.trailing,
      isBroadcaster,
      isMod: tags.get('mod') === '1' || badges.includes('moderator'),
      isSubscriber:
        tags.get('subscriber') === '1' || badges.includes('subscriber'),
      badges,
    });
  }
}
