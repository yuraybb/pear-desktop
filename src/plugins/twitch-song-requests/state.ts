import {
  defaultConfig,
  type CurrentSong,
  type SongRequest,
  type TwitchSongRequestsConfig,
} from './types';

import type { TwitchApi, TwitchIdentity } from './twitch/api';
import type { EventSubStatus, TwitchEventSubClient } from './twitch/eventsub';
import type { IrcStatus, TwitchIrcClient } from './twitch/irc';
import type { BackendContext } from '@/types/contexts';

export interface PendingSearch {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface PendingPlayabilityCheck {
  resolve: (playable: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PriorityRequest {
  videoId: string;
  title: string;
  user: string;
}

/**
 * Everything the plugin keeps in memory between config changes: the current
 * connections, the request bookkeeping and the renderer round-trip handles.
 * Keeping it in one object makes the lifecycle obvious and one `resetState()`
 * call enough to clean up.
 */
export interface PluginState {
  context: BackendContext<TwitchSongRequestsConfig> | null;
  config: TwitchSongRequestsConfig;
  irc: TwitchIrcClient | null;
  botIrc: TwitchIrcClient | null;
  eventSub: TwitchEventSubClient | null;
  api: TwitchApi | null;
  botApi: TwitchApi | null;
  started: boolean;
  currentSong: CurrentSong | null;
  /** Requested songs that have not started yet, in request order. */
  requests: SongRequest[];
  /** The single priority request that must play before another one is allowed. */
  priorityRequest: PriorityRequest | null;
  skipVotes: Set<string>;
  lastRequestAt: Map<string, number>;
  chatStatus: IrcStatus;
  botChatStatus: IrcStatus;
  botIdentity: TwitchIdentity | null;
  eventSubStatus: EventSubStatus;
  pendingSearches: Map<string, PendingSearch>;
  pendingChecks: Map<string, PendingPlayabilityCheck>;
  searchCounter: number;
  checkCounter: number;
  queuePromise: Promise<unknown> | null;
  queueCancel: (() => void) | null;
  requestChain: Promise<void>;
  /** Bumped by every `connect()` so a slow, outdated attempt can bail out. */
  connectGeneration: number;
  followerScopeWarned: boolean;
}

export const state: PluginState = {
  context: null,
  config: defaultConfig,
  irc: null,
  botIrc: null,
  eventSub: null,
  api: null,
  botApi: null,
  started: false,
  currentSong: null,
  requests: [],
  priorityRequest: null,
  skipVotes: new Set(),
  lastRequestAt: new Map(),
  chatStatus: 'disconnected',
  botChatStatus: 'disconnected',
  botIdentity: null,
  eventSubStatus: 'disconnected',
  pendingSearches: new Map(),
  pendingChecks: new Map(),
  searchCounter: 0,
  checkCounter: 0,
  queuePromise: null,
  queueCancel: null,
  requestChain: Promise.resolve(),
  connectGeneration: 0,
  followerScopeWarned: false,
};

/** Drops every runtime value; the configuration itself is kept as is. */
export const resetState = (): void => {
  state.context = null;
  state.irc = null;
  state.botIrc = null;
  state.eventSub = null;
  state.api = null;
  state.botApi = null;
  state.started = false;
  state.currentSong = null;
  state.requests = [];
  state.priorityRequest = null;
  state.skipVotes = new Set();
  state.lastRequestAt = new Map();
  state.chatStatus = 'disconnected';
  state.botChatStatus = 'disconnected';
  state.botIdentity = null;
  state.eventSubStatus = 'disconnected';
  state.pendingSearches = new Map();
  state.pendingChecks = new Map();
  state.searchCounter = 0;
  state.checkCounter = 0;
  state.queuePromise = null;
  state.queueCancel = null;
  state.requestChain = Promise.resolve();
  state.connectGeneration = 0;
  state.followerScopeWarned = false;
};
