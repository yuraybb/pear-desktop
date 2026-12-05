import { t } from '@/i18n';

import { allow, isPrivileged } from './access';
import { isOwnChatMessage, reply } from './chat';
import { getQueueSnapshot, skipCurrent, syncRendererRequests } from './player';
import { clearRequestQueue, enqueueRequest, withRequestLock } from './queue';
import { pruneRequests } from './requests';
import { state } from './state';
import {
  type CommandAccessConfig,
  type SongRequest,
  type TwitchSongRequestsConfig,
} from './types';
import { formatDuration, key } from './utils';

import type { ChatMessage } from './twitch/irc';

type Config = TwitchSongRequestsConfig;

/** Command settings accept several names separated by commas. */
const commandNames = (value: string): string[] =>
  value
    .split(',')
    .map((part) => part.trim().replace(/^!/, ''))
    .filter(Boolean);

const primaryCommandName = (value: string, fallback: string): string =>
  commandNames(value)[0] ?? fallback;
const buildQueueMessage = async (): Promise<string> => {
  const snapshotAt = Date.now();
  const queue = await getQueueSnapshot();
  if (queue) pruneRequests(queue, snapshotAt);

  if (state.requests.length === 0) {
    return '';
  }

  const previewCount = Math.max(1, state.config.queuePreviewCount);
  const preview = state.requests.slice(0, previewCount);

  const lines = preview.map(
    (request, index) => `${index + 1}. ${request.title} (@${request.user})`,
  );

  const more =
    state.requests.length > preview.length
      ? t(key('chat.queue-more'), {
          extra: state.requests.length - preview.length,
        })
      : '';

  return `${t(key('chat.queue'), {
    total: state.requests.length,
    items: lines.join(' | '),
  })}${more}`;
};

const buildNowPlayingMessage = (): string => {
  if (!state.currentSong) return t(key('chat.nothing-playing'));

  const author = state.currentSong.author
    ? ` — ${state.currentSong.author}`
    : '';
  const duration = state.currentSong.lengthSeconds
    ? ` (${formatDuration(state.currentSong.lengthSeconds)})`
    : '';

  return `${t(key('chat.now-playing'), {
    title: state.currentSong.title,
  })}${author}${duration}`;
};

const buildHelpMessage = (): string => {
  const prefix = state.config.commandPrefix || '!';
  const { commands } = state.config;

  const line = (command: string, descriptionKey: string): string =>
    t(key(descriptionKey), { prefix, command });

  const lines: string[] = [];

  if (commands.request.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.requestCommand, 'sr'),
        'chat.help-request',
      ),
    );
  }
  if (commands.priority.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.priorityCommand, 'priority'),
        'chat.help-priority',
      ),
    );
  }
  if (commands.queue.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.queueCommand, 'queue'),
        'chat.help-queue',
      ),
    );
  }
  if (commands.skip.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.skipCommand, 'skip'),
        'chat.help-skip',
      ),
    );
  }
  if (commands.remove.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.removeCommand, 'remove'),
        'chat.help-remove',
      ),
    );
  }
  if (commands.nowPlaying.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.nowPlayingCommand, 'np'),
        'chat.help-now-playing',
      ),
    );
  }
  if (commands.play.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.playCommand, 'play'),
        'chat.help-play',
      ),
    );
  }
  if (commands.pause.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.pauseCommand, 'pause'),
        'chat.help-pause',
      ),
    );
  }
  if (commands.volume.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.volumeCommand, 'volume'),
        'chat.help-volume',
      ),
    );
  }
  if (commands.next.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.nextCommand, 'next'),
        'chat.help-next',
      ),
    );
  }
  if (commands.clearQueue.enabled) {
    lines.push(
      line(
        primaryCommandName(state.config.clearQueueCommand, 'clearqueue'),
        'chat.help-clear-queue',
      ),
    );
  }

  return lines.join(' | ');
};

const handleSkip = (message: ChatMessage): string => {
  const threshold = Math.max(0, state.config.skipVoteThreshold);

  // Skipping itself is silent: the track changes right away, so a message
  // would only spend chat quota. Only vote progress is reported.
  if (threshold <= 0) return '';

  if (state.skipVotes.has(message.userLogin)) {
    return t(key('chat.skip-already-voted'), { user: message.displayName });
  }

  state.skipVotes.add(message.userLogin);

  if (state.skipVotes.size >= threshold) {
    skipCurrent();
    return '';
  }

  return t(key('chat.skip-vote'), { votes: state.skipVotes.size, threshold });
};

const handleRemove = async (
  message: ChatMessage,
  argument: string,
): Promise<string> =>
  await withRequestLock(async () => {
    const queue = await getQueueSnapshot();
    if (queue) pruneRequests(queue);

    let target: SongRequest | undefined;

    if (argument && isPrivileged(message) && /^\d+$/.test(argument)) {
      const position = Number(argument);
      if (position >= 1 && position <= state.requests.length) {
        target = state.requests[position - 1];
      }
    }

    if (!target) {
      target = [...state.requests]
        .reverse()
        .find((request) => request.userLogin === message.userLogin);
    }

    if (!target) {
      return '';
    }

    const removed = target;
    const queueIndex =
      queue?.findIndex((item) => item.videoId === removed.videoId) ?? -1;

    if (queueIndex >= 0) {
      state.context?.ipc.send('peard:remove-from-queue', queueIndex);
    }

    state.requests = state.requests.filter(
      (request) => request.videoId !== removed.videoId,
    );

    if (state.priorityRequest?.videoId === removed.videoId) {
      state.priorityRequest = null;
    }

    syncRendererRequests();

    return t(key('chat.remove-done'), {
      user: message.displayName,
      title: removed.title,
    });
  });

interface CommandDefinition {
  access: keyof CommandAccessConfig;
  aliases: (config: Config) => string[];
  run: (message: ChatMessage, argument: string) => Promise<void> | void;
}

/**
 * Chooses the subscription outcome for a chat request. A bare command and a
 * queued job that was rejected as a duplicate stay silent on purpose.
 */
const queueChatRequest = async (
  message: ChatMessage,
  argument: string,
  priority: boolean,
): Promise<void> => {
  if (!argument) return;

  const outcome = enqueueRequest(
    message.userLogin,
    message.displayName,
    argument,
    'chat',
    { priority },
  );

  if (!outcome.queued) {
    if (outcome.reason === 'full') reply(message, t(key('chat.busy')));
    return;
  }

  const result = await outcome.done;
  if (result) reply(message, result.message);
};

const COMMANDS: CommandDefinition[] = [
  {
    access: 'priority',
    aliases: (config) => [config.priorityCommand, 'priority', 'pr'],
    run: (message, argument) => queueChatRequest(message, argument, true),
  },
  {
    access: 'request',
    aliases: (config) => [
      config.requestCommand,
      'sr',
      'songrequest',
      'request',
    ],
    run: (message, argument) => queueChatRequest(message, argument, false),
  },
  {
    access: 'queue',
    aliases: (config) => [config.queueCommand, 'queue', 'q'],
    run: async (message) => {
      const text = await buildQueueMessage();
      if (text) reply(message, text);
    },
  },
  {
    access: 'skip',
    aliases: (config) => [config.skipCommand, 'skip', 'voteskip'],
    run: (message) => {
      const text = handleSkip(message);
      if (text) reply(message, text);
    },
  },
  {
    access: 'remove',
    aliases: (config) => [config.removeCommand, 'remove', 'wrongsong'],
    run: async (message, argument) => {
      const text = await handleRemove(message, argument);
      if (text) reply(message, text);
    },
  },
  {
    access: 'nowPlaying',
    aliases: (config) => [config.nowPlayingCommand, 'np', 'song'],
    run: (message) => {
      reply(message, buildNowPlayingMessage());
    },
  },
  {
    access: 'help',
    aliases: (config) => [config.helpCommand, 'help', 'commands'],
    run: (message) => {
      reply(message, buildHelpMessage());
    },
  },
  {
    access: 'pause',
    aliases: (config) => [config.pauseCommand, 'pause'],
    run: (message) => {
      state.context?.ipc.send('peard:pause');
      reply(message, t(key('chat.paused')));
    },
  },
  {
    access: 'play',
    aliases: (config) => [config.playCommand, 'play', 'resume'],
    run: (message) => {
      state.context?.ipc.send('peard:play');
      reply(message, t(key('chat.resumed')));
    },
  },
  {
    access: 'volume',
    aliases: (config) => [config.volumeCommand, 'volume'],
    run: (_message, argument) => {
      const volume = Number(argument);
      if (!argument || !Number.isFinite(volume) || volume < 0 || volume > 100) {
        return;
      }

      // Volume changes are silent on purpose: a reply per command would only
      // flood the chat with messages that carry no new information.
      state.context?.ipc.send('peard:update-volume', Math.round(volume));
    },
  },
  {
    access: 'next',
    aliases: (config) => [config.nextCommand, 'next'],
    run: (message) => {
      skipCurrent();
      reply(message, t(key('chat.next')));
    },
  },
  {
    access: 'clearQueue',
    aliases: (config) => [config.clearQueueCommand, 'clearqueue'],
    run: async (message) => {
      await clearRequestQueue();
      reply(message, t(key('chat.queue-cleared')));
    },
  },
];

/**
 * Config values are comma separated alias lists, so every command name is
 * expanded and normalised before it is matched against the incoming message.
 */
const buildCommandIndex = (config: Config): Map<string, CommandDefinition> => {
  const index = new Map<string, CommandDefinition>();

  for (const definition of COMMANDS) {
    const names = definition
      .aliases(config)
      .flatMap((value) => value.split(','))
      .map((value) => value.trim().toLowerCase().replace(/^!/, ''))
      .filter(Boolean);

    for (const name of names) index.set(name, definition);
  }

  return index;
};

const commandIndexes = new WeakMap<Config, Map<string, CommandDefinition>>();

const commandsFor = (config: Config): Map<string, CommandDefinition> => {
  const cached = commandIndexes.get(config);
  if (cached) return cached;

  const index = buildCommandIndex(config);
  commandIndexes.set(state.config, index);

  return index;
};

export const handleChatMessage = async (
  message: ChatMessage,
): Promise<void> => {
  if (!state.started) return;

  // Only ignore the echo of our own replies, not every message from the
  // authenticated account: the broadcaster usually tests with that account.
  if (isOwnChatMessage(message.message)) return;

  const prefix = state.config.commandPrefix || '!';
  if (!message.message.startsWith(prefix)) return;

  const body = message.message.slice(prefix.length).trim();
  if (!body) return;

  const [rawCommand, ...rest] = body.split(/\s+/);
  const command = rawCommand.toLowerCase();
  const argument = rest.join(' ').trim();

  const definition = commandsFor(state.config).get(command);
  if (!definition) return;

  if (!(await allow(message, state.config.commands[definition.access]))) return;

  await definition.run(message, argument);
};
