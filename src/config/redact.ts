/**
 * Plugin config fields that must stay inside the main process. Renderer code
 * runs in the real music.youtube.com page, so anything exposed there can be
 * read or overwritten by page scripts.
 */
const SENSITIVE_PLUGIN_KEYS: Record<string, readonly string[]> = {
  'twitch-song-requests': [
    'accessToken',
    'anonymousChannel',
    'anonymousMode',
    'botAccessToken',
    'botRefreshToken',
    'botUsername',
    'channel',
    'clientId',
    'refreshToken',
    'spotifyClientSecret',
    'username',
  ],
};

/**
 * Removes connection and secret fields from a plugin config, so the value can
 * be handed to the renderer or written by it without leaking credentials.
 */
export const redactPluginConfig = <Config extends object>(
  id: string,
  value: Config,
): Config => {
  const keys = SENSITIVE_PLUGIN_KEYS[id];
  if (!keys) return value;

  const result = { ...value } as Record<string, unknown>;
  for (const key of keys) {
    delete result[key];
  }

  return result as Config;
};
