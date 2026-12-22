import { assert, assertEquals } from '@std/assert';
import { MESSAGE_LIMIT } from './format.ts';
import {
  answerMention,
  type ChannelMessage,
  type Conversation,
  isMention,
  lineOf,
  splitReply,
} from './mention.ts';
import type { Chat, ChatLine, Logger } from './types.ts';

const SELF = 100n;
const BOT = { id: SELF, username: 'chuckdl', bot: true };
const ALICE = { id: 1n, username: 'alice99', globalName: 'Alice' };
const BOB = { id: 2n, username: 'bob' };

const message = (
  author: ChannelMessage['author'],
  content: string,
  more: Partial<ChannelMessage> = {},
): ChannelMessage => ({ content, timestamp: 1_000, author, ...more });

Deno.test('isMention: a person naming the bot, and nothing else', () => {
  const cases: readonly (readonly [ChannelMessage, boolean])[] = [
    [message(ALICE, '<@100> hi', { mentions: [BOT] }), true],
    [message(ALICE, 'hi <@2> and <@100>', { mentions: [BOB, BOT] }), true],
    [message(ALICE, '<@2> hi', { mentions: [BOB] }), false],
    [message(ALICE, 'hi'), false],
    // Another bot, or the bot answering itself, would never stop.
    [message({ id: 3n, username: 'other', bot: true }, '<@100>', { mentions: [BOT] }), false],
    [message(BOT, '<@100>', { mentions: [BOT] }), false],
  ];
  for (const [input, expected] of cases) assertEquals(isMention(input, SELF), expected);
});

Deno.test('lineOf spells mentions as names and names what is attached', () => {
  assertEquals(
    lineOf(message(ALICE, '<@100> ask <@!2> or <@999>', { mentions: [BOT, BOB] }), SELF),
    { author: 'Alice', text: '@chuckdl ask @bob or <@999>', sentAt: 1_000, mine: false },
  );
  assertEquals(
    lineOf(message(BOB, ' look ', { attachments: [{ filename: 'cat.png' }] }), SELF)?.text,
    'look\n[file: cat.png]',
  );
  assertEquals(
    lineOf(message(BOB, '', { attachments: [{ filename: 'cat.png' }] }), SELF)?.text,
    '[file: cat.png]',
  );
});

Deno.test('lineOf knows the bot, and goes by the name a channel shows', () => {
  assertEquals(lineOf(message(BOT, 'done'), SELF), {
    author: 'chuckdl',
    text: 'done',
    sentAt: 1_000,
    mine: true,
  });
  assertEquals(lineOf(message({ ...ALICE, globalName: '' }, 'hi'), SELF)?.author, 'alice99');
});

Deno.test('lineOf has nothing to show for a message without text', () => {
  // What Discord hands over of a message whose text it keeps back.
  assertEquals(lineOf(message(ALICE, ''), SELF), undefined);
  assertEquals(lineOf(message(ALICE, '  \n'), SELF), undefined);
});

Deno.test('splitReply leaves what fits alone', () => {
  assertEquals(splitReply('  hello  '), ['hello']);
  assertEquals(splitReply(''), []);
  assertEquals(splitReply('x'.repeat(MESSAGE_LIMIT)).length, 1);
});

Deno.test('splitReply breaks after a paragraph, a line or a word, in that order', () => {
  assertEquals(splitReply('aaaa bbbb\n\ncccc dddd\neeee', 20), ['aaaa bbbb', 'cccc dddd\neeee']);
  assertEquals(splitReply('aaaa bbbb cc\ndddd eeee', 20), ['aaaa bbbb cc', 'dddd eeee']);
  assertEquals(splitReply('aaaa bbbb cccc dddd eeee', 20), ['aaaa bbbb cccc dddd', 'eeee']);
  // A break too early would leave a stub, so the limit is the break.
  assertEquals(splitReply(`a ${'b'.repeat(30)}`, 20), [`a ${'b'.repeat(18)}`, 'b'.repeat(12)]);
});

Deno.test('splitReply never exceeds the limit, the count, or splits a surrogate pair', () => {
  const parts = splitReply('word '.repeat(5000));
  assertEquals(parts.length, 3);
  for (const part of parts) assert(part.length <= MESSAGE_LIMIT, `${part.length}`);
  assert(parts.at(-1)?.endsWith('…'));

  const emoji = splitReply('😀'.repeat(30), 5, 20);
  assertEquals(emoji.join(''), '😀'.repeat(30));
  for (const part of emoji) assert(part.length <= 5);
});

type Sent = Readonly<{ text: string; first: boolean }>;

const fakeConversation = (history: () => Promise<readonly ChatLine[]>) => {
  const sent: Sent[] = [];
  let typed = 0;
  const conversation: Conversation = {
    history,
    typing: () => Promise.resolve(void (typed += 1)),
    send: (text, first) => Promise.resolve(void sent.push({ text, first })),
  };
  return { conversation, sent, typed: () => typed };
};

const fakeLog = () => {
  const warnings: string[] = [];
  const errors: string[] = [];
  const log: Logger = {
    info: () => {},
    warn: (text) => void warnings.push(text),
    error: (text) => void errors.push(text),
  };
  return { log, warnings, errors };
};

const MENTION: ChatLine = { author: 'Alice', text: '@chuckdl hi', sentAt: 2_000, mine: false };
const EARLIER: ChatLine = { author: 'bob', text: 'before', sentAt: 1_000, mine: false };

Deno.test('answerMention asks with the channel before it, and replies to the mention', async () => {
  const asked: (readonly [readonly ChatLine[], ChatLine])[] = [];
  const chat: Chat = {
    reply: (history, mention) => {
      asked.push([history, mention]);
      return Promise.resolve('hello Alice');
    },
  };
  const { conversation, sent, typed } = fakeConversation(() => Promise.resolve([EARLIER]));
  const { log, errors } = fakeLog();

  await answerMention({ chat, log }, conversation, MENTION);

  assertEquals(asked, [[[EARLIER], MENTION]]);
  assertEquals(sent, [{ text: 'hello Alice', first: true }]);
  assertEquals(typed(), 1);
  assertEquals(errors, []);
});

Deno.test('answerMention posts a long answer as several messages, the first a reply', async () => {
  const chat: Chat = { reply: () => Promise.resolve('word '.repeat(600)) };
  const { conversation, sent } = fakeConversation(() => Promise.resolve([]));

  await answerMention({ chat, log: fakeLog().log }, conversation, MENTION);

  assertEquals(sent.map(({ first }) => first), [true, false]);
  for (const { text } of sent) assert(text.length <= MESSAGE_LIMIT);
});

Deno.test('answerMention answers without the channel when it cannot be read', async () => {
  const asked: (readonly ChatLine[])[] = [];
  const chat: Chat = {
    reply: (history) => {
      asked.push(history);
      return Promise.resolve('still here');
    },
  };
  const { conversation, sent } = fakeConversation(() =>
    Promise.reject(new Error('Missing Access'))
  );
  const { log, warnings } = fakeLog();

  await answerMention({ chat, log }, conversation, MENTION);

  assertEquals(asked, [[]]);
  assertEquals(sent, [{ text: 'still here', first: true }]);
  assertEquals(warnings, ['could not read the channel before a mention: Missing Access']);
});

Deno.test('answerMention says so in the channel when no answer came', async () => {
  const chat: Chat = {
    reply: () => Promise.reject(new Error("This month's Claude credits are used up.")),
  };
  const { conversation, sent } = fakeConversation(() => Promise.resolve([]));
  const { log, errors } = fakeLog();

  await answerMention({ chat, log }, conversation, MENTION);

  assertEquals(sent, [{
    text: "Could not answer: This month's Claude credits are used up.",
    first: true,
  }]);
  assertEquals(errors, ['could not answer Alice']);
});

Deno.test('answerMention survives a channel it cannot post to', async () => {
  const chat: Chat = { reply: () => Promise.resolve('hello') };
  const conversation: Conversation = {
    history: () => Promise.resolve([]),
    typing: () => Promise.reject(new Error('Missing Permissions')),
    send: () => Promise.reject(new Error('Missing Permissions')),
  };
  const { log, errors } = fakeLog();

  await answerMention({ chat, log }, conversation, MENTION);

  assertEquals(errors, ['could not answer Alice', 'could not say that an answer failed']);
});
