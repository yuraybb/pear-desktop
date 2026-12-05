import type { CommandRole } from './types';

export type JsonObject = Record<string, unknown>;

/** Builds a full i18n key for this plugin. */
export const key = (path: string): string =>
  `plugins.twitch-song-requests.${path}`;

const COMMAND_ROLES = new Set<CommandRole>([
  'everyone',
  'follower',
  'subscriber',
  'vip',
  'moderator',
  'broadcaster',
]);

export const isCommandRole = (value: unknown): value is CommandRole =>
  typeof value === 'string' && COMMAND_ROLES.has(value as CommandRole);

/**
 * Command roles are stored as a comma-separated string, but older configs may
 * contain a single role or an array. Accept all three shapes.
 */
export const parseCommandRoles = (value: unknown): CommandRole[] => {
  let items: unknown[];

  if (Array.isArray(value)) {
    items = value;
  } else if (typeof value === 'string') {
    items = value.split(',');
  } else {
    items = [];
  }

  const roles = items
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(isCommandRole);

  return [...new Set(roles)];
};

export const LOG_PREFIX = '[TwitchSongRequests]';

export const log = (...args: unknown[]): void => {
  console.log(LOG_PREFIX, ...args);
};

export const warn = (...args: unknown[]): void => {
  console.warn(LOG_PREFIX, ...args);
};

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const asJsonObject = (value: unknown): JsonObject | undefined =>
  isJsonObject(value) ? value : undefined;

export const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

export const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

export const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export const secondsToMs = (seconds: number): number => seconds * 1000;

/**
 * Twitch logins are 1-25 characters: letters, digits and underscores. Anything
 * else is rejected instead of being pasted into an IRC command.
 */
export const normaliseChannel = (value: unknown): string => {
  if (typeof value !== 'string') return '';

  const channel = value.trim().replace(/^#/, '').toLowerCase();

  return /^[a-z0-9_]{1,25}$/.test(channel) ? channel : '';
};

export const randomInt = (minimum: number, maximum: number): number => {
  const span = maximum - minimum;
  const offset = Math.random() * span;
  return Math.floor(minimum + offset);
};

export const getPath = (
  value: unknown,
  ...keys: (string | number)[]
): unknown => {
  let current: unknown = value;

  for (const key of keys) {
    if (typeof key === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[key];
      continue;
    }

    const object = asJsonObject(current);
    if (!object) return undefined;
    current = object[key];
  }

  return current;
};

/**
 * Extracts text from YouTube Music's `{ simpleText }` / `{ runs: [{ text }] }`
 * shapes.
 */
export const textOf = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value;

  const object = asJsonObject(value);
  if (!object) return undefined;

  const simpleText = asString(object.simpleText);
  if (simpleText !== undefined) return simpleText;

  const runs = asArray(object.runs);
  if (runs.length === 0) return undefined;

  const text = runs
    .map((run) => asString(asJsonObject(run)?.text) ?? '')
    .join('');

  return text.length > 0 ? text : undefined;
};

export const parseDurationText = (
  value: string | undefined,
): number | undefined => {
  if (!value) return undefined;

  const parts = value
    .trim()
    .split(':')
    .map((part) => Number(part));

  if (parts.length === 0 || parts.some((part) => !Number.isFinite(part))) {
    return undefined;
  }

  return parts.reduce((total, part) => {
    const minutes = total * 60;
    return minutes + part;
  }, 0);
};

export const formatDuration = (seconds: number): string => {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const remainingSeconds = safeSeconds % 60;
  const paddedSeconds = String(remainingSeconds).padStart(2, '0');

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${paddedSeconds}`;
  }

  return `${minutes}:${paddedSeconds}`;
};

export const truncateChat = (text: string, maxLength = 450): string => {
  const singleLine = text.replace(/[\r\n]+/g, ' ').trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxLength - 1))}…`;
};

export const sleep = async (milliseconds: number): Promise<void> =>
  await new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
