import { t } from '@/i18n';

import { findBlockedEntry, parseBlocklist } from './blocklist';
import {
  addToQueue,
  checkPlayable,
  getQueueSnapshot,
  removePlayerQueueCopies,
  syncRendererRequests,
} from './player';
import {
  extractVideoId,
  fetchVideoMetadata,
  parseSearchResults,
  type ResolvedSong,
} from './search';
import {
  fetchSpotifyTrack,
  resolveSpotifyTrackId,
  SpotifyTrackNotFoundError,
} from './spotify';
import { state } from './state';
import {
  type AddRequestResult,
  type QueueEntry,
  type RequestFailure,
  type RequestSource,
  type SongRequest,
} from './types';
import { errorMessage, key, warn } from './utils';

export const pruneRequests = (
  queue: QueueEntry[],
  snapshotAt = Date.now(),
): void => {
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

export const addSongRequest = async (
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
