import { readFile } from 'node:fs/promises';

import prompt from 'custom-electron-prompt';
import { dialog, shell, type MenuItemConstructorOptions } from 'electron';

import { t } from '@/i18n';
import promptOptions from '@/providers/prompt-options';

import { getConnectionStatus, reconnectTwitch } from './backend';
import {
  mergeBlocklists,
  parseBlocklist,
  parseImportedList,
} from './blocklist';
import { encryptSecret, SecureStorageUnavailableError } from './secrets';
import {
  BOT_SCOPES,
  pollDeviceToken,
  requestDeviceCode,
  REQUIRED_SCOPES,
  type TwitchIdentity,
  type TwitchTokens,
  validateToken,
} from './twitch/api';
import {
  errorMessage,
  normaliseChannel,
  parseCommandRoles,
  secondsToMs,
} from './utils';

import type {
  CommandAccess,
  CommandAccessConfig,
  CommandRole,
  TwitchSongRequestsConfig,
} from './types';
import type { MenuTemplate } from '@/menu';
import type { MenuContext } from '@/types/contexts';

type Config = TwitchSongRequestsConfig;

const key = (path: string): string => `plugins.twitch-song-requests.${path}`;

const askText = async (
  ctx: MenuContext<Config>,
  title: string,
  label: string,
  value: string,
  inputAttrs?: Partial<HTMLInputElement>,
): Promise<string | undefined> => {
  const result = await prompt(
    {
      title,
      label,
      value,
      type: 'input',
      width: 420,
      ...(inputAttrs ? { inputAttrs } : {}),
      ...promptOptions(),
    },
    ctx.window,
  ).catch(() => null);

  return typeof result === 'string' ? result.trim() : undefined;
};

const askNumber = async (
  ctx: MenuContext<Config>,
  title: string,
  label: string,
  value: number,
  minimum: number,
  maximum: number,
): Promise<number | undefined> => {
  const result: unknown = await prompt(
    {
      title,
      label,
      value: String(value),
      type: 'counter',
      counterOptions: { minimum, maximum },
      width: 380,
      ...promptOptions(),
    },
    ctx.window,
  ).catch(() => null);

  // The counter prompt resolves with the raw input string, not a number.
  if (typeof result !== 'string' && typeof result !== 'number') {
    return undefined;
  }

  const text = String(result).trim();
  if (!text) return undefined;

  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return undefined;

  return Math.min(maximum, Math.max(minimum, Math.round(parsed)));
};

const reportError = (title: string, error: unknown): void => {
  if (error instanceof SecureStorageUnavailableError) {
    dialog.showErrorBox(
      t(key('login.storage-title')),
      t(key('login.storage-message')),
    );
    return;
  }

  dialog.showErrorBox(t(key(title)), errorMessage(error));
};

const apply = async (
  ctx: MenuContext<Config>,
  patch: Partial<Omit<Config, 'enabled'>>,
): Promise<void> => {
  try {
    await ctx.setConfig(patch);
    await ctx.refresh();
  } catch (error) {
    dialog.showErrorBox(t(key('dialog.error-title')), errorMessage(error));
  }
};

type BlocklistField = 'blockedArtists' | 'blockedTracks';

const blocklistPatch = (
  field: BlocklistField,
  value: string,
): Partial<Omit<Config, 'enabled'>> =>
  field === 'blockedArtists'
    ? { blockedArtists: value }
    : { blockedTracks: value };

const blocklistLabel = (field: BlocklistField): string =>
  field === 'blockedArtists'
    ? t(key('menu.blocklist-artists'))
    : t(key('menu.blocklist-tracks'));

const addBlockedEntry = async (
  ctx: MenuContext<Config>,
  field: BlocklistField,
  current: string,
): Promise<void> => {
  const value = await askText(
    ctx,
    blocklistLabel(field),
    t(key('prompt.blocklist-entry.label')),
    '',
  );

  if (!value) return;

  await apply(ctx, blocklistPatch(field, mergeBlocklists(current, [value])));
};

const importBlocklist = async (
  ctx: MenuContext<Config>,
  field: BlocklistField,
  current: string,
): Promise<void> => {
  const { canceled, filePaths } = await dialog.showOpenDialog(ctx.window, {
    title: blocklistLabel(field),
    properties: ['openFile'],
    filters: [
      { name: 'Text', extensions: ['txt', 'csv', 'list'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });

  if (canceled || filePaths.length === 0) return;

  try {
    const text = await readFile(filePaths[0], 'utf8');
    const entries = parseImportedList(text);

    if (entries.length === 0) {
      await dialog.showMessageBox(ctx.window, {
        type: 'info',
        title: blocklistLabel(field),
        message: t(key('dialog.blocklist-empty')),
        buttons: [t(key('status.close'))],
        defaultId: 0,
      });
      return;
    }

    await apply(ctx, blocklistPatch(field, mergeBlocklists(current, entries)));

    await dialog.showMessageBox(ctx.window, {
      type: 'info',
      title: blocklistLabel(field),
      message: t(key('dialog.blocklist-imported'), {
        count: entries.length,
      }),
      buttons: [t(key('status.close'))],
      defaultId: 0,
    });
  } catch (error) {
    dialog.showErrorBox(t(key('dialog.error-title')), errorMessage(error));
  }
};

const showBlocklist = async (
  ctx: MenuContext<Config>,
  field: BlocklistField,
  current: string,
): Promise<void> => {
  const entries = parseBlocklist(current);

  await dialog.showMessageBox(ctx.window, {
    type: 'info',
    title: blocklistLabel(field),
    message:
      entries.length > 0
        ? t(key('dialog.blocklist-title'))
        : t(key('dialog.blocklist-empty')),
    detail: wrapDialogText(entries.join('\n')),
    buttons: [t(key('status.close'))],
    defaultId: 0,
  });
};

const blocklistMenu = (
  ctx: MenuContext<Config>,
  config: Config,
  field: BlocklistField,
): MenuItemConstructorOptions => ({
  label: blocklistLabel(field),
  submenu: [
    {
      label: t(key('menu.blocklist-add')),
      click: async () => {
        await addBlockedEntry(ctx, field, config[field]);
      },
    },
    {
      label: t(key('menu.blocklist-import')),
      click: async () => {
        await importBlocklist(ctx, field, config[field]);
      },
    },
    {
      label: t(key('menu.blocklist-show')),
      click: async () => {
        await showBlocklist(ctx, field, config[field]);
      },
    },
    { type: 'separator' },
    {
      label: t(key('menu.blocklist-clear')),
      click: async () => {
        await apply(ctx, blocklistPatch(field, ''));
      },
    },
  ],
});

/**
 * Windows message boxes break words when text reaches the right edge, so long
 * details are wrapped to short lines before they are shown.
 */
const DIALOG_LINE_WIDTH = 62;

const wrapDialogLine = (line: string): string[] => {
  const prefix = /^\d+\.\s/.exec(line)?.[0] ?? '';
  const indent = ' '.repeat(prefix.length);
  const lines: string[] = [];
  let current = '';

  for (const word of line.split(' ')) {
    const candidate = current ? `${current} ${word}` : word;

    if (!current || candidate.length <= DIALOG_LINE_WIDTH) {
      current = candidate;
      continue;
    }

    lines.push(current);
    current = `${indent}${word}`;
  }

  if (current) lines.push(current);

  return lines;
};

const wrapDialogText = (text: string): string =>
  text
    .split('\n')
    .flatMap((line) => (line ? wrapDialogLine(line) : ['']))
    .join('\n');

const ROLE_ORDER: CommandRole[] = [
  'everyone',
  'follower',
  'subscriber',
  'vip',
  'moderator',
  'broadcaster',
];

const updateCommand = (
  config: Config,
  name: keyof CommandAccessConfig,
  access: CommandAccess,
): Partial<Omit<Config, 'enabled'>> => ({
  commands: { ...config.commands, [name]: access },
});

/**
 * `Everyone` is exclusive: selecting it clears the rest, selecting any other
 * role clears it. No selected roles means nobody can use the command.
 */
const toggleRole = (
  current: CommandRole[],
  role: CommandRole,
  checked: boolean,
): CommandRole[] => {
  if (!checked) return current.filter((value) => value !== role);

  if (role === 'everyone') return ['everyone'];

  const next = new Set([
    ...current.filter((value) => value !== 'everyone'),
    role,
  ]);
  return ROLE_ORDER.filter((value) => next.has(value));
};

type CommandNameKey =
  | 'requestCommand'
  | 'priorityCommand'
  | 'queueCommand'
  | 'skipCommand'
  | 'removeCommand'
  | 'nowPlayingCommand'
  | 'helpCommand'
  | 'playCommand'
  | 'pauseCommand'
  | 'volumeCommand'
  | 'nextCommand'
  | 'clearQueueCommand';

interface CommandMenuOptions {
  /** Adds a "command names…" item above the enable/role switches. */
  names?: { field: CommandNameKey; prompt: string };
  extra?: MenuItemConstructorOptions[];
}

const commandMenu = (
  ctx: MenuContext<Config>,
  config: Config,
  name: keyof CommandAccessConfig,
  label: string,
  options: CommandMenuOptions = {},
): MenuItemConstructorOptions => {
  const access = config.commands[name];
  const roles = parseCommandRoles(access.roles);
  const submenu: MenuItemConstructorOptions[] = [];

  if (options.names) {
    const { field, prompt } = options.names;

    submenu.push(
      {
        label: t(key(`menu.${prompt}-command`)),
        click: async () => {
          const value = await askText(
            ctx,
            t(key(`prompt.${prompt}-command.title`)),
            t(key(`prompt.${prompt}-command.label`)),
            config[field],
          );

          if (value === undefined) return;

          const patch: Partial<Omit<Config, 'enabled'>> = {};
          patch[field] = value.replace(/^!/, '').toLowerCase();
          await apply(ctx, patch);
        },
      },
      { type: 'separator' },
    );
  }

  submenu.push(
    {
      label: t(key('menu.command-enabled')),
      type: 'checkbox',
      checked: access.enabled,
      click: async (item) => {
        await apply(
          ctx,
          updateCommand(config, name, { ...access, enabled: item.checked }),
        );
      },
    },
    {
      label: t(key('menu.command-role')),
      submenu: ROLE_ORDER.map((role): MenuItemConstructorOptions => ({
        label: t(key(`menu.role-${role}`)),
        type: 'checkbox',
        checked: roles.includes(role),
        click: async (item) => {
          const next = toggleRole(roles, role, item.checked);

          await apply(
            ctx,
            updateCommand(config, name, {
              ...access,
              roles: next.join(','),
            }),
          );
        },
      })),
    },
  );

  if (options.extra && options.extra.length > 0) {
    submenu.push({ type: 'separator' }, ...options.extra);
  }

  return { label, submenu };
};

const showStatus = async (ctx: MenuContext<Config>): Promise<void> => {
  const status = getConnectionStatus();
  const identity = status.identity;
  const current = await ctx.getConfig();

  const lines = [
    `${t(key('status.chat'))}: ${status.chat}`,
    `${t(key('status.channel-points'))}: ${
      status.anonymous ? t(key('status.unavailable')) : status.eventsub
    }`,
    `${t(key('status.channel'))}: ${status.channel || '—'}`,
    `${t(key('status.account'))}: ${
      status.anonymous
        ? t(key('status.anonymous'))
        : identity
          ? `${identity.login} (${identity.scopes.join(', ')})`
          : t(key('status.not-connected'))
    }`,
    `${t(key('status.bot'))}: ${
      status.anonymous
        ? t(key('status.unavailable'))
        : status.botIdentity
          ? `${status.botIdentity.login} (${status.botChat})`
          : t(key('status.bot-not-connected'))
    }`,
    `${t(key('status.requests'))}: ${status.requests}`,
    `${t(key('status.waiting'))}: ${status.waiting}`,
    `${t(key('status.spotify'))}: ${
      !current.spotifyEnabled
        ? t(key('status.spotify-disabled'))
        : current.spotifyClientId
          ? t(key('status.spotify-configured'))
          : t(key('status.spotify-not-configured'))
    }`,
    `${t(key('status.current-song'))}: ${
      status.currentSong
        ? `${status.currentSong.title}${
            status.currentSong.author ? ` — ${status.currentSong.author}` : ''
          }`
        : '—'
    }`,
  ];

  await dialog.showMessageBox(ctx.window, {
    type: 'info',
    title: t(key('status.title')),
    message: t(key('status.message')),
    detail: wrapDialogText(lines.join('\n')),
    buttons: [t(key('status.close'))],
    defaultId: 0,
  });
};

const showTwitchHelp = async (ctx: MenuContext<Config>): Promise<void> => {
  const { response } = await dialog.showMessageBox(ctx.window, {
    type: 'info',
    title: t(key('dialog.twitch-help.title')),
    message: t(key('dialog.twitch-help.message')),
    detail: wrapDialogText(t(key('dialog.twitch-help.detail'))),
    buttons: [
      t(key('dialog.twitch-help.open')),
      t(key('dialog.twitch-help.close')),
    ],
    defaultId: 0,
    cancelId: 1,
  });

  if (response !== 0) return;

  try {
    await shell.openExternal('https://dev.twitch.tv/console/apps');
  } catch (error) {
    dialog.showErrorBox(t(key('dialog.error-title')), errorMessage(error));
  }
};

const showSpotifyHelp = async (ctx: MenuContext<Config>): Promise<void> => {
  const { response } = await dialog.showMessageBox(ctx.window, {
    type: 'info',
    title: t(key('dialog.spotify-help.title')),
    message: t(key('dialog.spotify-help.message')),
    detail: wrapDialogText(t(key('dialog.spotify-help.detail'))),
    buttons: [
      t(key('dialog.spotify-help.open')),
      t(key('dialog.spotify-help.close')),
    ],
    defaultId: 0,
    cancelId: 1,
  });

  if (response !== 0) return;

  try {
    await shell.openExternal('https://developer.spotify.com/dashboard');
  } catch (error) {
    dialog.showErrorBox(t(key('dialog.error-title')), errorMessage(error));
  }
};

const resolveClientId = async (
  ctx: MenuContext<Config>,
  current: Config,
): Promise<string> => {
  const existing = current.clientId.trim();
  if (existing) return existing;

  const value =
    (await askText(
      ctx,
      t(key('login.client-id-title')),
      t(key('login.client-id-label')),
      '',
    )) ?? '';

  if (!value) return '';

  await apply(ctx, { clientId: value });

  return value;
};

interface DeviceLogin {
  identity: TwitchIdentity;
  tokens: TwitchTokens;
}

const openDeviceLogin = async (
  ctx: MenuContext<Config>,
  clientId: string,
  scopes: readonly string[],
): Promise<DeviceLogin | null> => {
  try {
    const device = await requestDeviceCode(clientId, scopes);

    const result = await dialog.showMessageBox(ctx.window, {
      type: 'info',
      title: t(key('login.title')),
      message: t(key('login.code-message'), { code: device.userCode }),
      detail: t(key('login.code-detail'), { url: device.verificationUri }),
      buttons: [t(key('login.open-page')), t(key('login.cancel'))],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });

    if (result.response !== 0) return null;

    await shell.openExternal(device.verificationUri);

    const tokens = await pollDeviceToken(clientId, device, scopes);
    const identity = await validateToken(tokens.accessToken);

    if (!identity) {
      dialog.showErrorBox(
        t(key('login.error-title')),
        t(key('token.error-message')),
      );
      return null;
    }

    return { identity, tokens };
  } catch (error) {
    reportError('login.error-title', error);
    return null;
  }
};

const showLoginSuccess = async (
  ctx: MenuContext<Config>,
  title: string,
  message: string,
): Promise<void> => {
  await dialog.showMessageBox(ctx.window, {
    type: 'info',
    title,
    message,
    buttons: [t(key('status.close'))],
    defaultId: 0,
  });
};

const loginWithTwitch = async (ctx: MenuContext<Config>): Promise<void> => {
  const current = await ctx.getConfig();
  const clientId = await resolveClientId(ctx, current);
  if (!clientId) return;

  const session = await openDeviceLogin(ctx, clientId, REQUIRED_SCOPES);
  if (!session) return;

  try {
    await ctx.setConfig({
      clientId,
      anonymousMode: false,
      accessToken: await encryptSecret(session.tokens.accessToken),
      refreshToken: await encryptSecret(session.tokens.refreshToken ?? ''),
      tokenExpiresAt: Date.now() + secondsToMs(session.tokens.expiresIn),
      username: session.identity.login,
      channel: current.channel.trim() || session.identity.login,
    });
    await ctx.refresh();
    await reconnectTwitch();
  } catch (error) {
    reportError('login.error-title', error);
    return;
  }

  await showLoginSuccess(
    ctx,
    t(key('login.success-title')),
    t(key('login.success-message'), { login: session.identity.login }),
  );
};

const loginWithBot = async (ctx: MenuContext<Config>): Promise<void> => {
  const current = await ctx.getConfig();
  const clientId = await resolveClientId(ctx, current);
  if (!clientId) return;

  const session = await openDeviceLogin(ctx, clientId, BOT_SCOPES);
  if (!session) return;

  try {
    await ctx.setConfig({
      botUsername: session.identity.login,
      botAccessToken: await encryptSecret(session.tokens.accessToken),
      botRefreshToken: await encryptSecret(session.tokens.refreshToken ?? ''),
      botTokenExpiresAt: Date.now() + secondsToMs(session.tokens.expiresIn),
    });
    await ctx.refresh();
    await reconnectTwitch();
  } catch (error) {
    reportError('login.error-title', error);
    return;
  }

  await showLoginSuccess(
    ctx,
    t(key('login.bot-success-title')),
    t(key('login.bot-success-message'), { login: session.identity.login }),
  );
};

const setAnonymousChannel = async (ctx: MenuContext<Config>): Promise<void> => {
  const current = await ctx.getConfig();
  const value = await askText(
    ctx,
    t(key('prompt.channel.title')),
    t(key('prompt.channel.label')),
    current.anonymousChannel,
  );

  if (value === undefined) return;

  const raw = value.replace(/^#/, '').trim();
  const channel = normaliseChannel(raw);

  if (!channel) {
    if (raw) {
      dialog.showErrorBox(
        t(key('prompt.channel.title')),
        t(key('prompt.channel.invalid')),
      );
      return;
    }

    await apply(ctx, { anonymousMode: false, anonymousChannel: '' });
    return;
  }

  if (current.anonymousMode) {
    await apply(ctx, { anonymousChannel: channel });
    return;
  }

  const { response } = await dialog.showMessageBox(ctx.window, {
    type: 'info',
    title: t(key('login.anonymous-title')),
    message: t(key('login.anonymous-message')),
    detail: wrapDialogText(t(key('login.anonymous-detail'))),
    buttons: [t(key('login.anonymous-enable')), t(key('login.cancel'))],
    defaultId: 0,
    cancelId: 1,
  });

  if (response !== 0) return;

  await apply(ctx, { anonymousMode: true, anonymousChannel: channel });
};

const showAnonymousHelp = async (ctx: MenuContext<Config>): Promise<void> => {
  await dialog.showMessageBox(ctx.window, {
    type: 'info',
    title: t(key('login.anonymous-title')),
    message: t(key('login.anonymous-message')),
    detail: wrapDialogText(t(key('login.anonymous-detail'))),
    buttons: [t(key('status.close'))],
    defaultId: 0,
  });
};

const showBotHelp = async (ctx: MenuContext<Config>): Promise<void> => {
  await dialog.showMessageBox(ctx.window, {
    type: 'info',
    title: t(key('login.bot-title')),
    message: t(key('login.bot-help-message')),
    detail: wrapDialogText(t(key('login.bot-detail'))),
    buttons: [t(key('status.close'))],
    defaultId: 0,
  });
};

type BooleanField =
  | 'allowDuplicates'
  | 'announceInChat'
  | 'announceNowPlaying'
  | 'channelPointsCancelOnFailure'
  | 'channelPointsEnabled'
  | 'channelPointsFulfill'
  | 'removeLinks'
  | 'spotifyEnabled';

const checkboxItem = (
  ctx: MenuContext<Config>,
  field: BooleanField,
  label: string,
  checked: boolean,
  enabled = true,
): MenuItemConstructorOptions => ({
  label,
  type: 'checkbox',
  checked,
  enabled,
  click: async (item) => {
    const patch: Partial<Omit<Config, 'enabled'>> = {};
    patch[field] = item.checked;

    await apply(ctx, patch);
  },
});

type LimitField =
  | 'maxQueueSize'
  | 'maxRequestsPerUser'
  | 'maxSongDurationMinutes'
  | 'userCooldownSeconds';

const limitItem = (
  ctx: MenuContext<Config>,
  config: Config,
  field: LimitField,
  prompt: string,
  label: string,
  maximum: number,
): MenuItemConstructorOptions => ({
  label,
  click: async () => {
    const value = await askNumber(
      ctx,
      t(key(`prompt.${prompt}.title`)),
      t(key(`prompt.${prompt}.label`)),
      config[field],
      0,
      maximum,
    );

    if (value === undefined) return;

    const patch: Partial<Omit<Config, 'enabled'>> = {};
    patch[field] = value;

    await apply(ctx, patch);
  },
});

const anonymousSection = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => {
  const items: MenuItemConstructorOptions[] = [
    {
      label: config.anonymousChannel
        ? `${t(key('menu.channel'))}: ${config.anonymousChannel}`
        : t(key('menu.enter-channel')),
      click: async () => {
        await setAnonymousChannel(ctx);
      },
    },
    ...(config.anonymousMode
      ? [
          {
            label: t(key('menu.disconnect')),
            click: async () => {
              await apply(ctx, { anonymousMode: false, anonymousChannel: '' });
              await reconnectTwitch();
            },
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: t(key('menu.anonymous-help')),
      click: async () => {
        await showAnonymousHelp(ctx);
      },
    },
  ];

  return { label: t(key('menu.anonymous-section')), submenu: items };
};

const accountSection = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => {
  const items: MenuItemConstructorOptions[] = [
    {
      label: config.username
        ? `${t(key('menu.channel'))}: ${config.username}`
        : t(key('menu.login')),
      click: async () => {
        await loginWithTwitch(ctx);
      },
    },
    {
      label: t(key('menu.client-id')),
      click: async () => {
        const value = await askText(
          ctx,
          t(key('prompt.client-id.title')),
          t(key('prompt.client-id.label')),
          config.clientId,
        );

        if (value !== undefined) await apply(ctx, { clientId: value });
      },
    },
    ...(config.username
      ? [
          { type: 'separator' as const },
          {
            label: t(key('menu.disconnect')),
            click: async () => {
              await apply(ctx, {
                accessToken: '',
                refreshToken: '',
                tokenExpiresAt: 0,
                username: '',
                channel: '',
              });
              await reconnectTwitch();
            },
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: t(key('menu.twitch-help')),
      click: async () => {
        await showTwitchHelp(ctx);
      },
    },
  ];

  return { label: t(key('menu.account-section')), submenu: items };
};

const botSection = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => {
  const items: MenuItemConstructorOptions[] = [
    {
      label: config.botUsername
        ? `${t(key('menu.bot-account'))}: ${config.botUsername}`
        : t(key('menu.bot-login')),
      click: async () => {
        await loginWithBot(ctx);
      },
    },
    ...(config.botUsername
      ? [
          {
            label: t(key('menu.bot-logout')),
            click: async () => {
              await apply(ctx, {
                botUsername: '',
                botAccessToken: '',
                botRefreshToken: '',
                botTokenExpiresAt: 0,
              });
              await reconnectTwitch();
            },
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: t(key('menu.bot-help')),
      click: async () => {
        await showBotHelp(ctx);
      },
    },
  ];

  return {
    label: t(key('menu.bot-section')),
    enabled: !config.anonymousMode,
    submenu: items,
  };
};

const connectionMenu = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => ({
  label: t(key('menu.account')),
  submenu: [
    anonymousSection(ctx, config),
    { type: 'separator' },
    accountSection(ctx, config),
    { type: 'separator' },
    botSection(ctx, config),
  ],
});

const commandsMenu = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => {
  const items: MenuItemConstructorOptions[] = [
    {
      label: t(key('menu.prefix')),
      click: async () => {
        const value = await askText(
          ctx,
          t(key('prompt.prefix.title')),
          t(key('prompt.prefix.label')),
          config.commandPrefix,
        );

        if (value !== undefined) await apply(ctx, { commandPrefix: value });
      },
    },
    { type: 'separator' },
    commandMenu(ctx, config, 'request', t(key('menu.command-request')), {
      names: { field: 'requestCommand', prompt: 'request' },
    }),
    commandMenu(ctx, config, 'priority', t(key('menu.command-priority')), {
      names: { field: 'priorityCommand', prompt: 'priority' },
    }),
    commandMenu(ctx, config, 'queue', t(key('menu.command-queue')), {
      names: { field: 'queueCommand', prompt: 'queue' },
    }),
    commandMenu(ctx, config, 'skip', t(key('menu.command-skip')), {
      names: { field: 'skipCommand', prompt: 'skip' },
      extra: [
        {
          label: t(key('menu.skip-threshold')),
          click: async () => {
            const value = await askNumber(
              ctx,
              t(key('prompt.skip-threshold.title')),
              t(key('prompt.skip-threshold.label')),
              config.skipVoteThreshold,
              0,
              100,
            );

            if (value !== undefined) {
              await apply(ctx, { skipVoteThreshold: value });
            }
          },
        },
      ],
    }),
    commandMenu(ctx, config, 'next', t(key('menu.command-next')), {
      names: { field: 'nextCommand', prompt: 'next' },
    }),
    commandMenu(ctx, config, 'remove', t(key('menu.command-remove')), {
      names: { field: 'removeCommand', prompt: 'remove' },
    }),
    commandMenu(ctx, config, 'nowPlaying', t(key('menu.command-now-playing')), {
      names: { field: 'nowPlayingCommand', prompt: 'now-playing' },
    }),
    commandMenu(ctx, config, 'help', t(key('menu.command-help')), {
      names: { field: 'helpCommand', prompt: 'help' },
    }),
    commandMenu(ctx, config, 'play', t(key('menu.command-play')), {
      names: { field: 'playCommand', prompt: 'play' },
    }),
    commandMenu(ctx, config, 'pause', t(key('menu.command-pause')), {
      names: { field: 'pauseCommand', prompt: 'pause' },
    }),
    commandMenu(ctx, config, 'volume', t(key('menu.command-volume')), {
      names: { field: 'volumeCommand', prompt: 'volume' },
    }),
    commandMenu(ctx, config, 'clearQueue', t(key('menu.command-clear-queue')), {
      names: { field: 'clearQueueCommand', prompt: 'clear-queue' },
    }),
  ];

  return { label: t(key('menu.commands')), submenu: items };
};

const limitsMenu = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => ({
  label: t(key('menu.limits')),
  submenu: [
    limitItem(
      ctx,
      config,
      'userCooldownSeconds',
      'cooldown',
      t(key('menu.cooldown')),
      3600,
    ),
    limitItem(
      ctx,
      config,
      'maxQueueSize',
      'max-queue',
      t(key('menu.max-queue')),
      500,
    ),
    limitItem(
      ctx,
      config,
      'maxRequestsPerUser',
      'max-per-user',
      t(key('menu.max-per-user')),
      100,
    ),
    limitItem(
      ctx,
      config,
      'maxSongDurationMinutes',
      'max-duration',
      t(key('menu.max-duration')),
      240,
    ),
  ],
});

const behaviorMenu = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => ({
  label: t(key('menu.behavior')),
  submenu: [
    checkboxItem(
      ctx,
      'announceInChat',
      t(key('menu.announce')),
      config.announceInChat,
    ),
    checkboxItem(
      ctx,
      'announceNowPlaying',
      t(key('menu.announce-now-playing')),
      config.announceNowPlaying,
    ),
    checkboxItem(
      ctx,
      'allowDuplicates',
      t(key('menu.allow-duplicates')),
      config.allowDuplicates,
    ),
    { type: 'separator' },
    checkboxItem(
      ctx,
      'removeLinks',
      t(key('menu.remove-links')),
      config.removeLinks,
      !config.anonymousMode,
    ),
  ],
});

const blocklistSection = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => ({
  label: t(key('menu.blocklist')),
  submenu: [
    blocklistMenu(ctx, config, 'blockedArtists'),
    blocklistMenu(ctx, config, 'blockedTracks'),
  ],
});

const channelPointsMenu = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => ({
  label: t(key('menu.channel-points')),
  enabled: !config.anonymousMode,
  submenu: [
    checkboxItem(
      ctx,
      'channelPointsEnabled',
      t(key('menu.channel-points-enable')),
      config.channelPointsEnabled,
    ),
    {
      label: t(key('menu.channel-points-reward')),
      click: async () => {
        const value = await askText(
          ctx,
          t(key('prompt.reward.title')),
          t(key('prompt.reward.label')),
          config.channelPointsRewardTitle,
        );

        if (value !== undefined) {
          await apply(ctx, { channelPointsRewardTitle: value });
        }
      },
    },
    checkboxItem(
      ctx,
      'channelPointsFulfill',
      t(key('menu.channel-points-fulfill')),
      config.channelPointsFulfill,
    ),
    checkboxItem(
      ctx,
      'channelPointsCancelOnFailure',
      t(key('menu.channel-points-cancel')),
      config.channelPointsCancelOnFailure,
    ),
  ],
});

const spotifyMenu = (
  ctx: MenuContext<Config>,
  config: Config,
): MenuItemConstructorOptions => ({
  label: t(key('menu.spotify')),
  submenu: [
    checkboxItem(
      ctx,
      'spotifyEnabled',
      t(key('menu.spotify-enable')),
      config.spotifyEnabled,
    ),
    { type: 'separator' },
    {
      label: t(key('menu.spotify-help')),
      click: async () => {
        await showSpotifyHelp(ctx);
      },
    },
    { type: 'separator' },
    {
      label: t(key('menu.spotify-client-id')),
      click: async () => {
        const value = await askText(
          ctx,
          t(key('prompt.spotify-client-id.title')),
          t(key('prompt.spotify-client-id.label')),
          config.spotifyClientId,
        );

        if (value !== undefined) {
          await apply(ctx, { spotifyClientId: value.trim() });
        }
      },
    },
    {
      label: t(key('menu.spotify-client-secret')),
      click: async () => {
        const value = await askText(
          ctx,
          t(key('prompt.spotify-client-secret.title')),
          t(key('prompt.spotify-client-secret.label')),
          '',
          { type: 'password' },
        );

        if (!value) return;

        try {
          await apply(ctx, {
            spotifyClientSecret: await encryptSecret(value.trim()),
          });
        } catch (error) {
          reportError('dialog.error-title', error);
        }
      },
    },
    {
      label: t(key('menu.spotify-clear')),
      click: async () => {
        await apply(ctx, { spotifyClientId: '', spotifyClientSecret: '' });
      },
    },
    { type: 'separator' },
    {
      label: t(key('menu.open-spotify-apps')),
      click: () => {
        shell
          .openExternal('https://developer.spotify.com/dashboard')
          .catch((error: unknown) => {
            dialog.showErrorBox(
              t(key('dialog.error-title')),
              errorMessage(error),
            );
          });
      },
    },
  ],
});

export const onMenu = async (
  ctx: MenuContext<Config>,
): Promise<MenuTemplate> => {
  const config = await ctx.getConfig();

  return [
    {
      label: t(key('menu.status')),
      click: async () => {
        await showStatus(ctx);
      },
    },
    connectionMenu(ctx, config),
    commandsMenu(ctx, config),
    limitsMenu(ctx, config),
    behaviorMenu(ctx, config),
    blocklistSection(ctx, config),
    channelPointsMenu(ctx, config),
    spotifyMenu(ctx, config),
    { type: 'separator' },
    {
      label: t(key('menu.reconnect')),
      click: async () => {
        await reconnectTwitch();
      },
    },
  ];
};
