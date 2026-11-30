import {
  asJsonObject,
  asString,
  getPath,
  parseDurationText,
  textOf,
} from './utils';

const VIDEO_ID_PATTERN = /^[a-zA-Z0-9_-]{11}$/;
const DURATION_PATTERN = /^\d{1,2}:\d{2}(?::\d{2})?$/;

export interface ResolvedSong {
  videoId: string;
  title: string;
  author?: string;
  durationSeconds?: number;
  source: 'url' | 'id' | 'search' | 'spotify';
}

const normaliseBylinePart = (part: string): string => part.trim();

const pickAuthorFromByline = (
  byline: string | undefined,
): string | undefined => {
  if (!byline) return undefined;

  const ignored = new Set([
    'album',
    'artist',
    'ep',
    'playlist',
    'single',
    'song',
    'video',
  ]);

  const parts = byline
    .split('•')
    .map(normaliseBylinePart)
    .filter((part) => part.length > 0);

  return parts.find(
    (part) => !ignored.has(part.toLowerCase()) && !DURATION_PATTERN.test(part),
  );
};

export const extractVideoId = (input: string): string | undefined => {
  const trimmed = input.trim();
  if (VIDEO_ID_PATTERN.test(trimmed)) return trimmed;

  try {
    const url = new URL(trimmed);
    const host = url.hostname.replace(/^www\./, '').toLowerCase();

    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && VIDEO_ID_PATTERN.test(id) ? id : undefined;
    }

    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com'
    ) {
      const id = url.searchParams.get('v');
      if (id && VIDEO_ID_PATTERN.test(id)) return id;

      const parts = url.pathname.split('/').filter(Boolean);
      if (
        parts[0] === 'shorts' &&
        parts[1] &&
        VIDEO_ID_PATTERN.test(parts[1])
      ) {
        return parts[1];
      }
    }
  } catch {
    // Not a URL, so it will be treated as a search query.
  }

  return undefined;
};

const fromMusicResponsiveListItem = (
  renderer: Record<string, unknown>,
): ResolvedSong | undefined => {
  const videoId =
    asString(getPath(renderer, 'playlistItemData', 'videoId')) ??
    asString(
      getPath(renderer, 'navigationEndpoint', 'watchEndpoint', 'videoId'),
    ) ??
    asString(
      getPath(
        renderer,
        'overlay',
        'musicItemThumbnailOverlayRenderer',
        'content',
        'musicPlayButtonRenderer',
        'playNavigationEndpoint',
        'watchEndpoint',
        'videoId',
      ),
    );

  if (!videoId) return undefined;

  const title =
    textOf(
      getPath(
        renderer,
        'flexColumns',
        0,
        'musicResponsiveListItemFlexColumnRenderer',
        'text',
      ),
    ) ?? textOf(renderer.title);

  if (!title) return undefined;

  const byline = textOf(
    getPath(
      renderer,
      'flexColumns',
      1,
      'musicResponsiveListItemFlexColumnRenderer',
      'text',
    ),
  );

  const bylineParts = (byline ?? '')
    .split('•')
    .map(normaliseBylinePart)
    .filter((part) => part.length > 0);

  const durationText =
    textOf(
      getPath(
        renderer,
        'fixedColumns',
        0,
        'musicResponsiveListItemFixedColumnRenderer',
        'text',
      ),
    ) ??
    textOf(renderer.lengthText) ??
    bylineParts.find((part) => DURATION_PATTERN.test(part));

  return {
    videoId,
    title,
    author: pickAuthorFromByline(byline),
    durationSeconds: parseDurationText(durationText),
    source: 'search',
  };
};

const fromMusicCardShelf = (
  renderer: Record<string, unknown>,
): ResolvedSong | undefined => {
  const videoId =
    asString(
      getPath(
        renderer,
        'buttons',
        0,
        'buttonRenderer',
        'navigationEndpoint',
        'watchEndpoint',
        'videoId',
      ),
    ) ??
    asString(getPath(renderer, 'onTap', 'watchEndpoint', 'videoId')) ??
    asString(
      getPath(
        renderer,
        'title',
        'runs',
        0,
        'navigationEndpoint',
        'watchEndpoint',
        'videoId',
      ),
    );

  if (!videoId) return undefined;

  const title = textOf(renderer.title);
  if (!title) return undefined;

  return {
    videoId,
    title,
    author: pickAuthorFromByline(textOf(renderer.subtitle)),
    source: 'search',
  };
};

const fromVideoRenderer = (
  renderer: Record<string, unknown>,
): ResolvedSong | undefined => {
  const videoId = asString(renderer.videoId);
  if (!videoId) return undefined;

  const title = textOf(renderer.title) ?? textOf(renderer.headline);
  if (!title) return undefined;

  const author =
    textOf(getPath(renderer, 'ownerText', 'runs', 0, 'text')) ??
    textOf(getPath(renderer, 'longBylineText', 'runs', 0, 'text')) ??
    textOf(getPath(renderer, 'shortBylineText', 'runs', 0, 'text'));

  const durationText =
    textOf(renderer.lengthText) ?? textOf(getPath(renderer, 'lengthText'));

  return {
    videoId,
    title,
    author,
    durationSeconds: parseDurationText(durationText),
    source: 'search',
  };
};

const fromQueueRenderer = (
  renderer: Record<string, unknown>,
): ResolvedSong | undefined => {
  const videoId = asString(renderer.videoId);
  if (!videoId) return undefined;

  const title = textOf(renderer.title);
  if (!title) return undefined;

  return {
    videoId,
    title,
    author:
      textOf(getPath(renderer, 'shortBylineText', 'runs', 0, 'text')) ??
      textOf(renderer.shortBylineText),
    durationSeconds: parseDurationText(textOf(renderer.lengthText)),
    source: 'search',
  };
};

const extractRenderer = (value: unknown): ResolvedSong | undefined => {
  const object = asJsonObject(value);
  if (!object) return undefined;

  const musicItem = asJsonObject(object.musicResponsiveListItemRenderer);
  if (musicItem) return fromMusicResponsiveListItem(musicItem);

  const card = asJsonObject(object.musicCardShelfRenderer);
  if (card) return fromMusicCardShelf(card);

  const video = asJsonObject(object.videoRenderer);
  if (video) return fromVideoRenderer(video);

  const compactVideo = asJsonObject(object.compactVideoRenderer);
  if (compactVideo) return fromVideoRenderer(compactVideo);

  const queueItem = asJsonObject(object.playlistPanelVideoRenderer);
  if (queueItem) return fromQueueRenderer(queueItem);

  return undefined;
};

/**
 * YouTube Music search responses are deeply nested and have changed shape
 * several times. Instead of depending on a single path we walk the whole
 * response and pick every renderer that contains a playable video id.
 */
export const parseSearchResults = (data: unknown): ResolvedSong[] => {
  const results: ResolvedSong[] = [];
  const seen = new Set<string>();

  const add = (song: ResolvedSong | undefined) => {
    if (!song || seen.has(song.videoId)) return;
    seen.add(song.videoId);
    results.push(song);
  };

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }

    const object = asJsonObject(value);
    if (!object) return;

    add(extractRenderer(object));

    for (const child of Object.values(object)) {
      visit(child);
    }
  };

  visit(data);

  return results;
};

export const fetchVideoMetadata = async (
  videoId: string,
  timeoutMs = 5000,
): Promise<{ title?: string; author?: string }> => {
  try {
    const url = new URL('https://www.youtube.com/oembed');
    url.searchParams.set('url', `https://www.youtube.com/watch?v=${videoId}`);
    url.searchParams.set('format', 'json');

    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) return {};

    const data = asJsonObject(await response.json());
    return {
      title: asString(data?.title),
      author: asString(data?.author_name),
    };
  } catch {
    return {};
  }
};
