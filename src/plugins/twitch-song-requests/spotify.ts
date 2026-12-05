import {
  asArray,
  asJsonObject,
  asNumber,
  asString,
  errorMessage,
  getPath,
  log,
} from './utils';

const TRACK_PAGE_URL = 'https://open.spotify.com/track/';
const EMBED_URL = 'https://open.spotify.com/embed/track/';
const REQUEST_TIMEOUT_MS = 10_000;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';

const TRACK_URL_PATTERN =
  /open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([A-Za-z0-9]+)/i;
const TRACK_URI_PATTERN = /^spotify:track:([A-Za-z0-9]+)$/i;
const SHORT_LINK_PATTERN = /^https?:\/\/spotify\.link\//i;
const NEXT_DATA_PATTERN =
  /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i;
const META_TAG_PATTERN = /<meta\b[^>]*>/gi;
const META_ATTRIBUTE_PATTERN = /(?:property|name)=["']([^"']+)["']/i;
const META_CONTENT_PATTERN = /content=["']([^"']*)["']/i;

export class SpotifyTrackNotFoundError extends Error {}

export interface SpotifyTrack {
  id: string;
  title: string;
  artists: string[];
  durationSeconds?: number;
}

export const extractSpotifyTrackId = (value: string): string | undefined => {
  const text = value.trim();

  const uri = TRACK_URI_PATTERN.exec(text);
  if (uri?.[1]) return uri[1];

  const url = TRACK_URL_PATTERN.exec(text);
  return url?.[1];
};

/** Short `spotify.link` URLs reveal the track id only after a redirect. */
export const resolveSpotifyTrackId = async (
  value: string,
): Promise<string | undefined> => {
  const direct = extractSpotifyTrackId(value);
  if (direct) return direct;
  if (!SHORT_LINK_PATTERN.test(value.trim())) return undefined;

  try {
    const response = await fetch(value.trim(), {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(5000),
    });

    return extractSpotifyTrackId(response.url);
  } catch (error) {
    log('Failed to resolve Spotify short link:', errorMessage(error));
    return undefined;
  }
};

const decodeEntities = (value: string): string =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const readMetaTag = (html: string, attribute: string): string | undefined => {
  for (const tag of html.match(META_TAG_PATTERN) ?? []) {
    const name = META_ATTRIBUTE_PATTERN.exec(tag)?.[1];
    if (name !== attribute) continue;

    const content = META_CONTENT_PATTERN.exec(tag)?.[1];
    if (content !== undefined) return decodeEntities(content);
  }

  return undefined;
};

const splitArtists = (value: string | undefined): string[] => {
  if (!value) return [];

  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
};

/** `og:description` looks like `Artist · Album · Song · Year`. */
const artistsFromDescription = (value: string | undefined): string[] => {
  if (!value) return [];

  const [first] = value.split('·');
  return splitArtists(first);
};

const parseSeconds = (value: string | undefined): number | undefined => {
  if (!value) return undefined;

  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
};

const parseEmbedTrack = (
  html: string,
  trackId: string,
): SpotifyTrack | undefined => {
  const raw = NEXT_DATA_PATTERN.exec(html)?.[1];
  if (!raw) return undefined;

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return undefined;
  }

  const entity = asJsonObject(
    getPath(payload, 'props', 'pageProps', 'state', 'data', 'entity'),
  );
  const title = asString(entity?.name);
  if (!title) return undefined;

  const artists = asArray(entity?.artists)
    .map((artist) => asString(asJsonObject(artist)?.name) ?? '')
    .filter(Boolean);

  const durationMs = asNumber(entity?.duration);

  return {
    id: trackId,
    title,
    artists,
    durationSeconds: durationMs ? Math.round(durationMs / 1000) : undefined,
  };
};

/**
 * Keyless lookup: Spotify's public pages expose the track name, artists and
 * duration. The embed page carries a clean JSON payload, the regular track page
 * provides Open Graph / `music:` meta tags as a fallback.
 */
export const fetchSpotifyTrack = async (
  trackId: string,
): Promise<SpotifyTrack> => {
  const embedResponse = await fetch(`${EMBED_URL}${trackId}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (embedResponse.ok) {
    const parsed = parseEmbedTrack(await embedResponse.text(), trackId);
    if (parsed) return parsed;
  }

  const pageResponse = await fetch(`${TRACK_PAGE_URL}${trackId}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (pageResponse.status === 404) {
    throw new SpotifyTrackNotFoundError('Spotify track not found');
  }

  if (!pageResponse.ok) {
    throw new Error(`Spotify page request failed (${pageResponse.status})`);
  }

  const html = await pageResponse.text();
  const title =
    readMetaTag(html, 'og:title') ?? readMetaTag(html, 'twitter:title');

  if (!title) {
    throw new SpotifyTrackNotFoundError('Spotify track has no title');
  }

  const musicians = splitArtists(
    readMetaTag(html, 'music:musician_description'),
  );
  const fallbackArtists = artistsFromDescription(
    readMetaTag(html, 'og:description'),
  );

  return {
    id: trackId,
    title,
    artists: musicians.length > 0 ? musicians : fallbackArtists,
    durationSeconds: parseSeconds(readMetaTag(html, 'music:duration')),
  };
};
