import { state } from './state';
import { log, truncateChat } from './utils';

import type { ChatMessage } from './twitch/irc';

/** Matches links that must not stay in chat when link removal is enabled. */
export const LINK_PATTERN = /\b(?:https?:\/\/|www\.)\S+/i;

/**
 * Twitch echoes our own PRIVMSG back. Remember what we sent so replies are not
 * parsed as commands (the prefix is configurable and could match a reply).
 */
const recentChatMessages: { text: string; at: number }[] = [];

export const sayInChat = (text: string, replyToId?: string): void => {
  const chatText = truncateChat(text);
  if (!chatText) return;

  // Prefer the optional bot account; fall back to the streamer account.
  const sender = state.botIrc?.isConnected() ? state.botIrc : state.irc;

  if (!sender?.say(chatText, replyToId)) {
    if (state.config.anonymousMode) {
      // Anonymous chat is read-only, so replies become in-app notifications.
      state.context?.ipc.send('twitch-sr:notice', chatText);
      log('Chat reply shown in the app (anonymous mode):', chatText);
      return;
    }

    log('Chat reply not sent (Twitch account is not connected):', chatText);
    return;
  }

  recentChatMessages.push({ text: chatText, at: Date.now() });
  if (recentChatMessages.length > 20) recentChatMessages.shift();
};

export const isOwnChatMessage = (text: string): boolean => {
  const chatText = truncateChat(text);
  const now = Date.now();

  return recentChatMessages.some(
    (entry) => now - entry.at < 30_000 && entry.text === chatText,
  );
};

/** Threaded replies already show the recipient, so drop the leading mention. */
const stripLeadingMention = (text: string, message: ChatMessage): string => {
  const lower = text.toLowerCase();

  for (const name of [message.displayName, message.userLogin]) {
    if (!name) continue;

    const mention = `@${name.toLowerCase()}`;
    if (lower.startsWith(mention)) return text.slice(mention.length).trim();
  }

  return text;
};

/** Channel points have no chat message to reply to, so mention the user. */
export const withMention = (userName: string, text: string): string =>
  text.includes(`@${userName}`) ? text : `@${userName} ${text}`;

export const reply = (message: ChatMessage, text: string): void => {
  // Only the command message that will actually be removed loses its context:
  // mention the requester then, and keep threaded replies for everything else.
  const willBeDeleted =
    !state.config.anonymousMode &&
    state.config.removeLinks &&
    LINK_PATTERN.test(message.message);
  const chatText = truncateChat(
    willBeDeleted
      ? withMention(message.displayName, text)
      : stripLeadingMention(text, message),
  );

  // Anonymous mode cannot write to chat, so always surface replies in the app.
  if (state.config.announceInChat || state.config.anonymousMode) {
    sayInChat(chatText, willBeDeleted ? undefined : message.id);
  }

  log(`Reply to ${message.userLogin}: ${chatText}`);
};
