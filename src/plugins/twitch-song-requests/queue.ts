import { getQueueSnapshot, syncRendererRequests } from './player';
import {
  RequestQueue,
  type EnqueueOutcome,
  type QueuedRequestJob,
} from './request-queue';
import { addSongRequest } from './requests';
import { state } from './state';
import { type AddRequestResult, type RequestSource } from './types';
import { errorMessage, warn } from './utils';
interface RequestJob extends QueuedRequestJob {
  userLogin: string;
  displayName: string;
  query: string;
  source: RequestSource;
}

/**
 * Serializes queue mutations so two simultaneous requests cannot both think
 * the queue is empty and start playback at the same time.
 */
export const withRequestLock = async <T>(
  task: () => T | Promise<T>,
): Promise<T> => {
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

export const enqueueRequest = (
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

/** Removes only requested songs, leaving the streamer's own queue intact. */
export const clearRequestQueue = async (): Promise<void> => {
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

/** How many requests are waiting for their turn. */
export const getWaitingCount = (): number => songRequestQueue.size;

/** Drops waiting jobs without touching the request that is being processed. */
export const cancelWaitingRequests = (): void => {
  songRequestQueue.cancelAll();
};
