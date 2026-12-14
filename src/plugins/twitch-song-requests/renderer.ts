import { createAddToToastAction } from '@/plugins/utils/renderer';

import { asJsonObject, asString, warn } from './utils';

import type { TwitchSongRequestsConfig } from './types';
import type { RendererContext } from '@/types/contexts';
import type { QueueItem } from '@/types/datahost-get-state';
import type { MusicPlayerAppElement } from '@/types/music-player-app-element';
import type { AppElement, QueueElement } from '@/types/queue';
import type { SearchBoxElement } from '@/types/search-box-element';

type YtMusicApp = AppElement & MusicPlayerAppElement;

interface QueueFetchResult {
  queueDatas?: { content?: QueueItem }[];
}

interface QueueFetchData {
  queueContextParams: string;
  queueInsertPosition?: string;
  videoIds: string[];
}

interface PlayerProbeResult {
  playabilityStatus?: { status?: string };
  streamingData?: {
    formats?: unknown[];
    adaptiveFormats?: unknown[];
  };
}

interface PlayerProbeData {
  videoId: string;
  contentCheckOk: boolean;
  racyCheckOk: boolean;
  playbackContext: { contentPlaybackContext: { html5Preference: string } };
}

const REQUEST_STYLE_ID = 'twitch-sr-queue-style';
const REQUEST_CLASS = 'twitch-sr-requested';
const PRIORITY_CLASS = 'twitch-sr-priority';

interface RequestedSong {
  user: string;
  priority: boolean;
}
/**
 * Queue items may be wrapped by `ytmusic-playlist-panel-video-wrapper-renderer`
 * (for example, when a song has an alternative version). Only the primary
 * renderer is visible, so it is selected explicitly to keep indexes aligned
 * with `queue.getItems()`.
 */
const QUEUE_ITEM_SELECTOR = [
  '#contents > ytmusic-player-queue-item',
  '#contents > ytmusic-playlist-panel-video-wrapper-renderer > #primary-renderer > ytmusic-player-queue-item',
].join(',');

const requestedSongs = new Map<string, RequestedSong>();
let queueObserver: MutationObserver | null = null;
let applyScheduled = false;

const queueItemVideoId = (item: QueueItem): string | undefined =>
  item.playlistPanelVideoRenderer?.videoId ??
  item.playlistPanelVideoWrapperRenderer?.primaryRenderer
    ?.playlistPanelVideoRenderer?.videoId;

const parseRequestedSongs = (value: unknown): Map<string, RequestedSong> => {
  const result = new Map<string, RequestedSong>();
  if (!Array.isArray(value)) return result;

  for (const entry of value) {
    const record = asJsonObject(entry);
    const videoId = asString(record?.videoId);
    const user = asString(record?.user);

    if (videoId && user) {
      result.set(videoId, { user, priority: record?.priority === true });
    }
  }

  return result;
};

const clearHighlight = (node: HTMLElement): void => {
  node.classList.remove(REQUEST_CLASS);
  node.classList.remove(PRIORITY_CLASS);

  const previous = node.dataset.twitchSrTitle;
  if (previous === undefined) return;

  if (previous) node.setAttribute('title', previous);
  else node.removeAttribute('title');

  delete node.dataset.twitchSrTitle;
};

const applyRequestHighlights = (): void => {
  const queue = document.querySelector<QueueElement>('#queue');
  if (!queue) return;

  const items = queue.queue?.getItems?.() ?? [];
  const nodes = queue.querySelectorAll<HTMLElement>(QUEUE_ITEM_SELECTOR);

  nodes.forEach((node, index) => {
    const item = items[index];
    const videoId = item ? queueItemVideoId(item) : undefined;
    const request = videoId ? requestedSongs.get(videoId) : undefined;

    if (!request) {
      clearHighlight(node);
      return;
    }

    node.classList.add(REQUEST_CLASS);
    node.classList.toggle(PRIORITY_CLASS, request.priority);

    if (node.dataset.twitchSrTitle === undefined) {
      node.dataset.twitchSrTitle = node.getAttribute('title') ?? '';
    }

    node.title = request.user;
  });
};

const touchesQueue = (record: MutationRecord): boolean => {
  if (record.target instanceof Element && record.target.closest('#queue')) {
    return true;
  }

  return [...record.addedNodes, ...record.removedNodes].some(
    (node) =>
      node instanceof Element &&
      (node.matches('ytmusic-player-queue-item') ||
        node.querySelector('ytmusic-player-queue-item') !== null),
  );
};

const scheduleApply = (): void => {
  if (applyScheduled) return;

  applyScheduled = true;
  requestAnimationFrame(() => {
    applyScheduled = false;
    applyRequestHighlights();
  });
};

const ensureRequestStyle = (): void => {
  if (document.getElementById(REQUEST_STYLE_ID)) return;

  const style = document.createElement('style');
  style.id = REQUEST_STYLE_ID;
  style.textContent = `
    ytmusic-player-queue-item.${REQUEST_CLASS} {
      background: rgba(145, 71, 255, 0.18) !important;
      box-shadow: inset 3px 0 0 #9147ff;
    }

    ytmusic-player-queue-item.${REQUEST_CLASS}:hover {
      background: rgba(145, 71, 255, 0.26) !important;
    }

    ytmusic-player-queue-item.${PRIORITY_CLASS} {
      background: rgba(255, 59, 59, 0.22) !important;
      box-shadow: inset 3px 0 0 #ff3b3b;
    }

    ytmusic-player-queue-item.${PRIORITY_CLASS}:hover {
      background: rgba(255, 59, 59, 0.3) !important;
    }
  `;
  document.head.append(style);
};

/**
 * Resolves video ids through the player's queue endpoint. A matching item means
 * YouTube Music knows the id, which is necessary but not enough for playback.
 */
const fetchQueueItems = async (
  videoIds: string[],
  queueInsertPosition?: string,
): Promise<QueueItem[]> => {
  const queue = document.querySelector<QueueElement>('#queue');
  const app = document.querySelector<YtMusicApp>('ytmusic-app');
  const store = queue?.queue.store.store;
  if (!queue || !app || !store) return [];

  const data: QueueFetchData = {
    queueContextParams: store.getState().queue.queueContextParams,
    videoIds,
  };
  if (queueInsertPosition) data.queueInsertPosition = queueInsertPosition;

  const result = await app.networkManager.fetch<
    QueueFetchResult,
    QueueFetchData
  >('/music/get_queue', data);

  return (result.queueDatas ?? [])
    .map((entry) => entry.content)
    .filter((entry): entry is QueueItem => entry !== undefined);
};

/**
 * The queue endpoint returns metadata for ids whose streams are unavailable, so
 * the player response is checked too: it carries `playabilityStatus` and the
 * formats the player would actually use. A video without streaming formats
 * shows its duration but never starts, and leaves the player stuck.
 */
const hasPlayableStream = async (
  app: YtMusicApp,
  videoId: string,
): Promise<boolean> => {
  const result = await app.networkManager.fetch<
    PlayerProbeResult,
    PlayerProbeData
  >('/player', {
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
    playbackContext: {
      contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' },
    },
  });

  if (result.playabilityStatus?.status !== 'OK') return false;

  const streaming = result.streamingData;
  const formats =
    (streaming?.formats?.length ?? 0) +
    (streaming?.adaptiveFormats?.length ?? 0);

  return formats > 0;
};

/**
 * Adds a song at an exact queue index. The core `peard:add-to-queue` handler
 * only supports "end" and "after current", which reverses the order of
 * consecutive requests.
 */
const insertIntoQueue = async (
  videoId: string,
  index: number,
): Promise<void> => {
  const queue = document.querySelector<QueueElement>('#queue');
  const store = queue?.queue.store.store;
  if (!queue || !store) return;

  const items = await fetchQueueItems([videoId], 'INSERT_AFTER_CURRENT_VIDEO');

  if (items.length === 0) return;

  const queueItemsLength = store.getState().queue.items.length;
  const target = Math.min(Math.max(0, Math.trunc(index)), queueItemsLength);

  queue.dispatch({
    type: 'ADD_ITEMS',
    payload: {
      nextQueueItemId: store.getState().queue.nextQueueItemId,
      index: target,
      items,
      shuffleEnabled: false,
      shouldAssignIds: true,
    },
  });
};

export const renderer = {
  start({ ipc }: RendererContext<TwitchSongRequestsConfig>) {
    ensureRequestStyle();

    queueObserver = new MutationObserver((records) => {
      if (requestedSongs.size === 0) return;
      if (records.some(touchesQueue)) scheduleApply();
    });
    queueObserver.observe(document.body, { childList: true, subtree: true });

    ipc.on('twitch-sr:requests', (songs: unknown): void => {
      requestedSongs.clear();

      for (const [videoId, user] of parseRequestedSongs(songs)) {
        requestedSongs.set(videoId, user);
      }

      applyRequestHighlights();
    });

    ipc.send('twitch-sr:requests-ready');

    // Anonymous mode cannot write to chat, so replies are shown in the app.
    ipc.on('twitch-sr:notice', (text: unknown): void => {
      if (typeof text !== 'string' || !text) return;

      document
        .querySelector<AppElement>('ytmusic-app')
        ?.handleAddToToastAction?.(createAddToToastAction(text));
    });

    ipc.on(
      'twitch-sr:search',
      async (requestId: string, query: string): Promise<void> => {
        try {
          const app = document.querySelector<YtMusicApp>('ytmusic-app');
          if (!app) throw new Error('Player is not ready');

          const searchBox =
            document.querySelector<SearchBoxElement>('ytmusic-search-box');

          const result = await app.networkManager.fetch<
            unknown,
            { query: string; suggestStats?: unknown }
          >('/search', {
            query,
            suggestStats: searchBox?.getSearchboxStats(),
          });

          ipc.send('twitch-sr:search-result', requestId, result);
        } catch (error) {
          ipc.send(
            'twitch-sr:search-result',
            requestId,
            undefined,
            error instanceof Error ? error.message : String(error),
          );
        }
      },
    );

    ipc.on(
      'twitch-sr:check',
      async (requestId: string, videoId: string): Promise<void> => {
        try {
          const app = document.querySelector<YtMusicApp>('ytmusic-app');
          const store =
            document.querySelector<QueueElement>('#queue')?.queue.store.store;
          if (!app || !store) throw new Error('Player is not ready');

          const items = await fetchQueueItems([videoId]);
          const found = items.some(
            (item) => queueItemVideoId(item) === videoId,
          );
          if (!found) {
            ipc.send('twitch-sr:check-result', requestId, false);
            return;
          }

          // Metadata exists for unavailable videos too: their player response
          // reports a non-OK status and carries no streaming formats.
          const playable = await hasPlayableStream(app, videoId).catch(
            () => true,
          );
          ipc.send('twitch-sr:check-result', requestId, playable);
        } catch (error) {
          ipc.send(
            'twitch-sr:check-result',
            requestId,
            undefined,
            error instanceof Error ? error.message : String(error),
          );
        }
      },
    );

    ipc.on('twitch-sr:play', (videoId: string): void => {
      const app = document.querySelector<YtMusicApp>('ytmusic-app');
      if (!app) return;

      app.playerApi.loadVideoById(videoId, 0, '');
      app.playerApi.playVideo();
    });

    ipc.on('twitch-sr:insert-at', (videoId: string, index: number): void => {
      insertIntoQueue(videoId, index).catch((error: unknown) => {
        warn('Failed to insert a requested song:', error);
      });
    });
  },

  stop({ ipc }: RendererContext<TwitchSongRequestsConfig>) {
    ipc.removeAllListeners('twitch-sr:search');
    ipc.removeAllListeners('twitch-sr:check');
    ipc.removeAllListeners('twitch-sr:play');
    ipc.removeAllListeners('twitch-sr:insert-at');
    ipc.removeAllListeners('twitch-sr:requests');
    ipc.removeAllListeners('twitch-sr:notice');

    queueObserver?.disconnect();
    queueObserver = null;
    requestedSongs.clear();

    document
      .querySelectorAll<HTMLElement>(`.${REQUEST_CLASS}`)
      .forEach((node) => {
        clearHighlight(node);
      });

    document.getElementById(REQUEST_STYLE_ID)?.remove();
  },
};
