/**
 * Answering a message that mentions the bot: which messages count, how a channel's messages
 * are read, and how the answer is posted. Nothing here knows discordeno or Claude: the bot
 * hands in a `Conversation`, and the answer comes from a `Chat`.
 */

import { MESSAGE_LIMIT, SECOND, seconds, truncate, userMessage } from './format.ts';
import type { Chat, ChatLine, Logger } from './types.ts';

/** How many of a channel's messages are read for a reply: the most Discord hands over at once. */
export const HISTORY_MESSAGES = 100;

/** An answer longer than this many messages is cut short, so that one cannot flood a channel. */
const REPLY_PARTS = 3;

/** Discord shows "is typing" for ten seconds each time it is told to. */
const TYPING_EVERY = 8 * SECOND;

type Author = Readonly<{ id: bigint; username: string; globalName?: string; bot?: boolean }>;

/** The parts of a discordeno message that answering a mention reads. */
export type ChannelMessage = Readonly<{
  content: string;
  /** When it was sent, in milliseconds since the epoch. */
  timestamp: number;
  author: Author;
  mentions?: readonly Author[];
  attachments?: readonly Readonly<{ filename: string }>[];
}>;

/**
 * The slice of a Discord channel that answering a mention needs, so the whole flow can run
 * against a fake.
 */
export type Conversation = Readonly<{
  /** What was said before the mention, oldest first. */
  history: () => Promise<readonly ChatLine[]>;
  /** Shows that the bot is typing, for a few seconds. */
  typing: () => Promise<unknown>;
  /** Posts `text`. The first is a reply to the mention, and the rest follow it. */
  send: (text: string, first: boolean) => Promise<unknown>;
}>;

export type MentionDeps = Readonly<{ chat: Chat; log: Logger }>;

const nameOf = ({ globalName, username }: Author): string => globalName || username;

/**
 * Pure. Whether `message` asks the bot `self` something. A bot's mention is not answered,
 * so that two bots can never keep each other talking. A reply to one of the bot's messages
 * mentions it too, unless its author turned that off.
 */
export const isMention = (message: ChannelMessage, self: bigint): boolean =>
  !message.author.bot && (message.mentions ?? []).some(({ id }) => id === self);

/**
 * Pure. `message` as a line of the channel, or nothing when it has no text to show: an embed
 * on its own, or a message whose text Discord keeps from the bot.
 */
export const lineOf = (message: ChannelMessage, self: bigint): ChatLine | undefined => {
  const names = new Map((message.mentions ?? []).map((user) => [String(user.id), nameOf(user)]));
  // Discord writes a mention as the user's id. Whoever reads it wants the name.
  const said = message.content.replace(/<@!?(\d+)>/g, (whole, id: string) => {
    const name = names.get(id);
    return name === undefined ? whole : `@${name}`;
  });
  const files = (message.attachments ?? []).map(({ filename }) => `[file: ${filename}]`);
  const text = [said.trim(), ...files].filter(Boolean).join('\n');
  if (!text) return undefined;

  return {
    author: nameOf(message.author),
    text,
    sentAt: message.timestamp,
    mine: message.author.id === self,
  };
};

/**
 * Where to end a message of at most `limit` characters cut from the front of `text`: after a
 * paragraph, a line or a word when one ends in its second half, and otherwise at the limit.
 */
const breakAt = (text: string, limit: number): number => {
  const head = text.slice(0, limit);
  const natural = ['\n\n', '\n', ' '].map((mark) => head.lastIndexOf(mark))
    .find((at) => at >= limit / 2);
  if (natural !== undefined) return natural;
  const last = head.charCodeAt(limit - 1);
  return last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
};

/**
 * Pure. `text` as messages Discord takes: each at most `limit` characters, and at most `most`
 * of them, the last one cut short when even that is not enough.
 */
export const splitReply = (
  text: string,
  limit: number = MESSAGE_LIMIT,
  most: number = REPLY_PARTS,
): string[] => {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit && parts.length < most - 1) {
    const at = breakAt(rest, limit);
    parts.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  return rest ? [...parts, truncate(rest, limit)] : parts;
};

/**
 * Answers `mention` in its channel. Every failure ends here: it is logged, and the channel
 * is told in a sentence, so that a question is never met with silence.
 */
export const answerMention = async (
  deps: MentionDeps,
  conversation: Conversation,
  mention: ChatLine,
): Promise<void> => {
  const { chat, log } = deps;
  const started = performance.now();
  // Only a courtesy, so it is never the reason an answer fails.
  const typing = (): void => void conversation.typing().catch(() => {});
  typing();
  const timer = setInterval(typing, TYPING_EVERY);

  try {
    // An answer without the channel is still an answer.
    const history = await conversation.history().catch((error): readonly ChatLine[] => {
      log.warn(`could not read the channel before a mention: ${userMessage(error)}`);
      return [];
    });
    const reply = await chat.reply(history, mention);
    // Before posting, or a late tick would show the bot typing again under its own answer.
    clearInterval(timer);
    for (const [index, part] of splitReply(reply).entries()) {
      await conversation.send(part, index === 0);
    }
    const took = seconds((performance.now() - started) / SECOND);
    log.info(`answered ${mention.author} from ${history.length} earlier messages in ${took}`);
  } catch (error) {
    clearInterval(timer);
    log.error(`could not answer ${mention.author}`, error);
    await conversation.send(
      truncate(`Could not answer: ${userMessage(error)}`, MESSAGE_LIMIT),
      true,
    )
      .catch((failure) => log.error('could not say that an answer failed', failure));
  }
};
