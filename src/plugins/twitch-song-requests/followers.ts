import { state } from './state';
import { errorMessage, warn } from './utils';

import type { ChatMessage } from './twitch/irc';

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

/** A new connection may belong to another account, so the cache is dropped. */
export const resetFollowerCache = (): void => {
  followerCache.clear();
  state.followerScopeWarned = false;
};

export const isFollower = async (message: ChatMessage): Promise<boolean> => {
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
