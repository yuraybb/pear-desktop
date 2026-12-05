export interface ResolvedSong {
  videoId: string;
  title: string;
  author?: string;
  durationSeconds?: number;
  source: 'url' | 'id' | 'search' | 'spotify';
}

export type RequestSource = 'chat' | 'channel_points';

export type CommandRole =
  | 'everyone'
  | 'follower'
  | 'subscriber'
  | 'vip'
  | 'moderator'
  | 'broadcaster';

export interface CommandAccess {
  enabled: boolean;
  /**
   * Comma-separated roles allowed to use the command, e.g. `vip,follower`.
   * Stored as a string because arrays are concatenated by config deep-merging.
   */
  roles: string;
}

export interface CommandAccessConfig {
  request: CommandAccess;
  priority: CommandAccess;
  queue: CommandAccess;
  skip: CommandAccess;
  remove: CommandAccess;
  nowPlaying: CommandAccess;
  help: CommandAccess;
  play: CommandAccess;
  pause: CommandAccess;
  volume: CommandAccess;
  /** Instant skip (the vote skip command is `skip`). */
  next: CommandAccess;
  clearQueue: CommandAccess;
}

export interface TwitchSongRequestsConfig {
  enabled: boolean;
  /** Twitch channel login (without the leading #). */
  channel: string;
  /** Login of the authenticated Twitch account (filled on login). */
  username: string;
  /**
   * Read chat anonymously (`justinfan` nick) instead of signing in. Chat is
   * read-only: no replies, channel points, follower checks or moderation.
   */
  anonymousMode: boolean;
  /**
   * Twitch channel login (without the leading #) used by the anonymous mode.
   * It is ignored while a Twitch account is signed in.
   */
  anonymousChannel: string;
  /** Twitch application client id (public). */
  clientId: string;
  /** Spotify application client id (public). */
  spotifyClientId: string;
  /** Spotify Client Secret, encrypted with safeStorage when available. */
  spotifyClientSecret: string;
  /** Resolve Spotify links to a YouTube Music search. */
  spotifyEnabled: boolean;
  /** OAuth access token, encrypted with safeStorage when available. */
  accessToken: string;
  /** OAuth refresh token, encrypted with safeStorage when available. */
  refreshToken: string;
  /** Unix timestamp (ms) when the access token expires. */
  tokenExpiresAt: number;
  /** Optional bot account used to answer in chat (login). */
  botUsername: string;
  /** Bot OAuth access token, encrypted with safeStorage when available. */
  botAccessToken: string;
  /** Bot OAuth refresh token, encrypted with safeStorage when available. */
  botRefreshToken: string;
  /** Unix timestamp (ms) when the bot access token expires. */
  botTokenExpiresAt: number;
  /** Newline-separated artists that cannot be requested. */
  blockedArtists: string;
  /** Newline-separated tracks that cannot be requested. */
  blockedTracks: string;
  commandPrefix: string;
  requestCommand: string;
  priorityCommand: string;
  queueCommand: string;
  skipCommand: string;
  removeCommand: string;
  nowPlayingCommand: string;
  helpCommand: string;
  playCommand: string;
  pauseCommand: string;
  volumeCommand: string;
  nextCommand: string;
  clearQueueCommand: string;
  maxQueueSize: number;
  maxRequestsPerUser: number;
  userCooldownSeconds: number;
  maxSongDurationMinutes: number;
  allowDuplicates: boolean;
  announceInChat: boolean;
  announceNowPlaying: boolean;
  queuePreviewCount: number;
  skipVoteThreshold: number;
  commands: CommandAccessConfig;
  /** Internal marker: old single-role settings were converted to role lists. */
  commandRolesMigrated: boolean;
  channelPointsEnabled: boolean;
  channelPointsRewardTitle: string;
  channelPointsFulfill: boolean;
  channelPointsCancelOnFailure: boolean;
  removeLinks: boolean;
  requestTimeoutSeconds: number;
}

export const defaultConfig: TwitchSongRequestsConfig = {
  enabled: false,
  channel: '',
  username: '',
  anonymousMode: false,
  anonymousChannel: '',
  clientId: '',
  spotifyClientId: '',
  spotifyClientSecret: '',
  spotifyEnabled: true,
  accessToken: '',
  refreshToken: '',
  tokenExpiresAt: 0,
  botUsername: '',
  botAccessToken: '',
  botRefreshToken: '',
  botTokenExpiresAt: 0,
  commandPrefix: '!',
  blockedArtists: '',
  blockedTracks: '',
  requestCommand: 'sr',
  priorityCommand: 'priority,pr',
  queueCommand: 'queue',
  skipCommand: 'skip',
  removeCommand: 'remove',
  nowPlayingCommand: 'np',
  helpCommand: 'help',
  playCommand: 'play,resume',
  pauseCommand: 'pause',
  volumeCommand: 'volume',
  nextCommand: 'next',
  clearQueueCommand: 'clearqueue',
  maxQueueSize: 0,
  maxRequestsPerUser: 0,
  userCooldownSeconds: 0,
  maxSongDurationMinutes: 0,
  allowDuplicates: false,
  announceInChat: true,
  announceNowPlaying: false,
  queuePreviewCount: 5,
  skipVoteThreshold: 0,
  commands: {
    request: { enabled: true, roles: 'everyone' },
    priority: { enabled: true, roles: 'everyone' },
    queue: { enabled: true, roles: 'everyone' },
    skip: { enabled: true, roles: 'everyone' },
    remove: { enabled: true, roles: 'everyone' },
    nowPlaying: { enabled: true, roles: 'everyone' },
    help: { enabled: true, roles: 'everyone' },
    play: { enabled: true, roles: 'moderator,broadcaster' },
    pause: { enabled: true, roles: 'moderator,broadcaster' },
    volume: { enabled: true, roles: 'moderator,broadcaster' },
    next: { enabled: true, roles: 'moderator,broadcaster' },
    clearQueue: { enabled: true, roles: 'moderator,broadcaster' },
  },
  commandRolesMigrated: false,
  channelPointsEnabled: false,
  channelPointsRewardTitle: 'Song Request',
  channelPointsFulfill: true,
  channelPointsCancelOnFailure: true,
  removeLinks: false,
  requestTimeoutSeconds: 15,
};

export interface SongRequest {
  videoId: string;
  title: string;
  author?: string;
  user: string;
  userLogin: string;
  requestedAt: number;
  source: RequestSource;
  /** Requested with the priority command (inserted right after the current). */
  priority?: boolean;
}

export interface QueueEntry {
  videoId: string;
  title: string;
  author?: string;
  duration?: string;
  selected: boolean;
}

export interface CurrentSong {
  videoId: string;
  title: string;
  author?: string;
  lengthSeconds?: number;
}

export interface RequestFailure {
  ok: false;
  message: string;
}

export interface RequestSuccess {
  ok: true;
  message: string;
  song: ResolvedSong;
  position: number;
}

export type AddRequestResult = RequestFailure | RequestSuccess;
