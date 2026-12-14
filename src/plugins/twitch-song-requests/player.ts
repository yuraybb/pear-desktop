import { ipcMain } from 'electron';

import { state } from './state';
import { type QueueEntry } from './types';
import {
  asArray,
  asJsonObject,
  asString,
  errorMessage,
  getPath,
  log,
  sleep,
  textOf,
  warn,
} from './utils';

const PLAYABILITY_TIMEOUT_MS = 8000;

/** Mirrors the request list into the player so the queue can mark songs. */
export const syncRendererRequests = (): void => {
  state.context?.ipc.send(
    'twitch-sr:requests',
    state.requests.map((request) => ({
      videoId: request.videoId,
      user: request.user,
      priority: request.priority === true,
    })),
  );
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

export const getQueueSnapshot = async (): Promise<QueueEntry[] | null> => {
  const raw = await requestQueue();
  if (raw === null) return null;

  const snapshot = parseQueue(raw);
  return snapshot;
};

/**
 * YouTube Music silently drops videos that cannot be played (removed, blocked
 * in the region, paid). Resolving the id through the player before inserting it
 * rejects such requests instead of charging channel points for a song that
 * never starts. A check that errors or times out counts as unplayable too.
 */
export const checkPlayable = async (videoId: string): Promise<boolean> => {
  const ctx = state.context;
  if (!ctx) return true;

  return await new Promise<boolean>((resolve) => {
    const requestId = `check-${(state.checkCounter += 1)}`;

    const timer = setTimeout(() => {
      state.pendingChecks.delete(requestId);
      log('Playability check timed out, rejecting:', videoId);
      resolve(false);
    }, PLAYABILITY_TIMEOUT_MS);

    state.pendingChecks.set(requestId, { resolve, timer });

    try {
      ctx.ipc.send('twitch-sr:check', requestId, videoId);
    } catch (error) {
      clearTimeout(timer);
      state.pendingChecks.delete(requestId);
      warn('Playability check failed:', errorMessage(error));
      resolve(false);
    }
  });
};

export const addToQueue = async (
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
 * A viewer can request a song the streamer already queued manually. Remove the
 * streamer's copies so the same track does not play twice in a row.
 */
export const removePlayerQueueCopies = async (
  videoId: string,
): Promise<void> => {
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

export const skipCurrent = (): void => {
  state.skipVotes = new Set();
  state.context?.ipc.send('peard:next-video');
};
