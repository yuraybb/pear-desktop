import { isFollower } from './followers';
import { state } from './state';
import {
  type CommandAccess,
  type CommandAccessConfig,
  type CommandRole,
  type TwitchSongRequestsConfig,
} from './types';
import {
  asJsonObject,
  asString,
  isCommandRole,
  parseCommandRoles,
} from './utils';

import type { ChatMessage } from './twitch/irc';
import type { BackendContext } from '@/types/contexts';

type Config = TwitchSongRequestsConfig;
/**
 * Older versions stored a single `role` per command. Convert it to the role
 * list once, so the user's previous choice is not lost.
 */
export const migrateCommandRoles = async (
  ctx: BackendContext<Config>,
): Promise<void> => {
  if (state.config.commandRolesMigrated) return;

  const commands = { ...state.config.commands };
  let changed = false;

  for (const name of Object.keys(commands) as (keyof CommandAccessConfig)[]) {
    const legacy = asString(asJsonObject(commands[name])?.role);
    if (!legacy || !isCommandRole(legacy)) continue;

    commands[name] = { ...commands[name], roles: legacy };
    changed = true;
  }

  state.config = { ...state.config, commands, commandRolesMigrated: true };

  if (changed) {
    await ctx.setConfig({ commands, commandRolesMigrated: true });
  } else {
    await ctx.setConfig({ commandRolesMigrated: true });
  }
};

export const isPrivileged = (message: ChatMessage): boolean =>
  message.isBroadcaster || message.isMod;

const resolveRole = async (
  message: ChatMessage,
  checkFollower = true,
): Promise<CommandRole> => {
  if (message.isBroadcaster) return 'broadcaster';
  if (message.isMod) return 'moderator';
  if (message.badges.includes('vip')) return 'vip';
  if (message.isSubscriber) return 'subscriber';
  if (checkFollower && (await isFollower(message))) return 'follower';
  return 'everyone';
};

/**
 * Disabled commands and viewers without the required role are ignored silently:
 * answering every denied attempt would flood chat and eat Twitch rate limits.
 */
export const allow = async (
  message: ChatMessage,
  access: CommandAccess,
): Promise<boolean> => {
  if (!access.enabled) return false;

  const roles = parseCommandRoles(access.roles);

  if (roles.length === 0) return false;
  if (roles.includes('everyone')) return true;

  const role = await resolveRole(
    message,
    !state.config.anonymousMode && roles.includes('follower'),
  );

  return roles.includes(role);
};
