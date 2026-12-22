import Anthropic from '@anthropic-ai/sdk';
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from '@std/assert';
import {
  type Answer,
  createChat,
  HISTORY_CHARS,
  problemOf,
  promptFor,
  recent,
  replyOf,
  SYSTEM,
  written,
} from './chat.ts';
import type { ChatLine, Logger } from './types.ts';

/** 2026-12-22 14:03 UTC. */
const AT = Date.UTC(2026, 11, 22, 14, 3, 30);

const line = (author: string, text: string, mine = false): ChatLine => ({
  author,
  text,
  sentAt: AT,
  mine,
});

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

Deno.test('written: one line a message, with its minute in UTC and the bot marked', () => {
  assertEquals(written(line('alice', 'hi there')), '[2026-12-22 14:03] alice: hi there');
  assertEquals(written(line('chuckdl', 'hello', true)), '[2026-12-22 14:03] chuckdl (you): hello');
});

Deno.test('recent keeps the newest lines that fit, in their order', () => {
  const lines = ['one', 'two', 'three'].map((text) => line('a', text));
  const each = written(line('a', 'one')).length + 1;

  assertEquals(recent(lines, 10_000), lines);
  assertEquals(recent(lines, 2 * each + 5).map(({ text }) => text), ['two', 'three']);
  assertEquals(recent(lines, each - 1), []);
  assertEquals(recent([], 100), []);
});

Deno.test('promptFor shows the channel, then the message to answer', () => {
  const prompt = promptFor(
    [line('alice', 'first'), line('bob', 'second')],
    line('carol', '@bot ?'),
  );
  const [channel, mention] = prompt.split('The message that mentioned you:');

  assertStringIncludes(
    channel ?? '',
    '[2026-12-22 14:03] alice: first\n[2026-12-22 14:03] bob: second',
  );
  assertStringIncludes(mention ?? '', '[2026-12-22 14:03] carol: @bot ?');
  assert(!(mention ?? '').includes('alice'));
});

Deno.test('promptFor says so when there is no channel to show', () => {
  assertStringIncludes(promptFor([], line('carol', 'hi')), 'could be read');
});

Deno.test('promptFor shows no more of a channel than its budget', () => {
  const long = Array.from({ length: 200 }, (_, index) => line('a', `${index} ${'x'.repeat(500)}`));
  const prompt = promptFor(long, line('carol', 'hi'));

  assert(prompt.length < HISTORY_CHARS + 500, `${prompt.length}`);
  assertStringIncludes(prompt, ': 199 x');
  assert(!prompt.includes(': 0 x'));
});

const text = (value: string): Answer['content'][number] => ({
  type: 'text',
  text: value,
  citations: null,
});

Deno.test('replyOf reads the text of an answer and nothing else', () => {
  const thinking: Answer['content'][number] = { type: 'thinking', thinking: '', signature: 's' };

  assertEquals(replyOf({ stop_reason: 'end_turn', content: [text('  hello ')] }), 'hello');
  assertEquals(
    replyOf({ stop_reason: 'end_turn', content: [thinking, text('a'), text('b')] }),
    'ab',
  );
  // Cut short is still an answer.
  assertEquals(replyOf({ stop_reason: 'max_tokens', content: [text('half')] }), 'half');
});

Deno.test('replyOf throws when there is nothing to post', () => {
  assertThrows(() => replyOf({ stop_reason: 'refusal', content: [text('no')] }), Error, 'declined');
  assertThrows(() => replyOf({ stop_reason: 'max_tokens', content: [] }), Error, 'max_tokens');
  assertThrows(
    () => replyOf({ stop_reason: 'end_turn', content: [text('  ')] }),
    Error,
    'no answer',
  );
});

const apiError = (status: number, type: string, message: string): unknown =>
  Anthropic.APIError.generate(
    status,
    { type: 'error', error: { type, message } },
    message,
    new Headers(),
  );

Deno.test('problemOf says what went wrong in words for a channel', () => {
  const cases: readonly (readonly [unknown, string])[] = [
    [apiError(401, 'authentication_error', 'invalid x-api-key'), 'ANTHROPIC_API_KEY'],
    [apiError(402, 'billing_error', 'no credits'), 'credits are used up'],
    [apiError(429, 'rate_limit_error', 'slow down'), 'rate limit or its spend limit'],
    [new Anthropic.APIConnectionError({ message: 'socket hang up' }), 'could not be reached'],
    // What the API says itself, when it is none of the above.
    [apiError(404, 'not_found_error', 'model: nope'), 'model: nope'],
    [new Error('plain'), 'plain'],
  ];
  for (const [error, expected] of cases) assertStringIncludes(problemOf(error), expected);
});

/** A fetch that records what it was asked and answers with `status` and `body`. */
const fakeFetch = (status: number, body: unknown) => {
  const requests: Request[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    requests.push(new Request(input, init));
    return Promise.resolve(Response.json(body, { status }));
  };
  return { fetch, requests };
};

const ANSWER = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5-6',
  content: [{ type: 'text', text: 'hello back' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 120, output_tokens: 30 },
};

Deno.test('createChat asks the model it is given, and returns what it said', async () => {
  const { fetch, requests } = fakeFetch(200, ANSWER);
  const logged: string[] = [];
  const log: Logger = { ...quiet, info: (message) => void logged.push(message) };
  const chat = createChat({ apiKey: 'test-key', model: 'claude-sonnet-5-6' }, log, fetch);

  const reply = await chat.reply([line('alice', 'earlier')], line('bob', '@bot hello'));

  assertEquals(reply, 'hello back');
  assertEquals(requests.length, 1);
  const request = requests[0];
  assert(request);
  assertEquals(new URL(request.url).pathname, '/v1/messages');
  // Which header carries the key is the SDK's business. That it is this key is ours.
  assert([...request.headers.values()].some((value) => value.includes('test-key')));
  assertStringIncludes(request.headers.get('anthropic-beta') ?? '', 'server-side-fallback');

  const sent = await request.json();
  assertEquals(sent.model, 'claude-sonnet-5-6');
  assertEquals(sent.fallbacks, 'default');
  assertEquals(sent.output_config, { effort: 'medium' });
  assertEquals(sent.system, SYSTEM);
  assertEquals(sent.messages.length, 1);
  assertStringIncludes(sent.messages[0].content, 'alice: earlier');
  assertStringIncludes(sent.messages[0].content, 'bob: @bot hello');
  // What a reply cost is in the log, since the month's credits are all there is.
  assertEquals(logged, ['claude-sonnet-5-6 read 120 tokens and wrote 30']);
});

Deno.test('createChat turns a refused key into a sentence, and keeps the cause', async () => {
  const { fetch } = fakeFetch(401, {
    type: 'error',
    error: { type: 'authentication_error', message: 'invalid x-api-key' },
  });
  const chat = createChat({ apiKey: 'bad', model: 'claude-sonnet-5-6' }, quiet, fetch);

  const error = await assertRejects(() => chat.reply([], line('bob', 'hi')), Error, 'API key');
  assert(error.cause instanceof Anthropic.AuthenticationError);
});
