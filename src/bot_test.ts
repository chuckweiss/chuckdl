import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { RetryError } from '@std/async';
import { join } from '@std/path';
import type { InteractionCallbackData } from 'discordeno';
import {
  answerDl,
  attachmentSizeLimit,
  type BotDeps,
  type CommandData,
  commandsFor,
  errorMessage,
  escapeMarkdown,
  failureReply,
  formatMegabytes,
  isTooLarge,
  isTransient,
  linkReply,
  MESSAGE_LIMIT,
  parseRequest,
  type Responder,
  truncate,
} from './bot.ts';
const MEGABYTE = 1024 * 1024;
import type { Logger, Media, Share, VideoInfo } from './types.ts';

const dl = (url?: string, as?: string): CommandData => ({
  name: 'dl',
  options: [
    ...(url === undefined ? [] : [{ name: 'url', value: url }]),
    ...(as === undefined ? [] : [{ name: 'as', value: as }]),
  ],
});

Deno.test('commandsFor: one global /dl, everywhere, with link only when sharing', () => {
  const choices = (canShare: boolean) => {
    const [command] = commandsFor(canShare);
    return command?.options?.find((option) => option.name === 'as')?.choices?.map((c) => c.value);
  };
  assertEquals(choices(true), ['link', 'file', 'gif']);
  assertEquals(choices(false), ['file', 'gif']);

  const [command, ...rest] = commandsFor(true);
  assertEquals(rest, []);
  assertEquals(command?.name, 'dl');
  assertEquals(command?.integrationTypes, [0, 1]);
  assertEquals(command?.contexts, [0, 1, 2]);
  const url = command?.options?.find((option) => option.name === 'url');
  assertEquals(url?.required, true);
  assert((command?.description.length ?? 0) <= 100);
  for (const option of command?.options ?? []) assert(option.description.length <= 100);
});

Deno.test('parseRequest', async (t) => {
  const cases: readonly [string, CommandData, boolean, ReturnType<typeof parseRequest>][] = [
    ['defaults to link when sharing', dl('https://x.com/a'), true, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'link' },
    }],
    ['defaults to file without sharing', dl('https://x.com/a'), false, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'file' },
    }],
    ['explicit gif, url trimmed', dl('  http://x.com/a  ', 'gif'), true, {
      ok: true,
      request: { url: 'http://x.com/a', mode: 'gif' },
    }],
    ['explicit file with sharing', dl('https://x.com/a', 'file'), true, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'file' },
    }],
  ];
  for (const [name, data, canShare, expected] of cases) {
    await t.step(name, () => assertEquals(parseRequest(data, canShare), expected));
  }

  const rejected: readonly [string, CommandData, boolean, string][] = [
    ['no url', dl(), true, 'not a web link'],
    ['not a url', dl('cat videos'), true, 'not a web link'],
    ['other scheme', dl('ftp://x.com/a'), true, 'not a web link'],
    ['javascript', dl('javascript:alert(1)'), true, 'not a web link'],
    ['link without sharing', dl('https://x.com/a', 'link'), false, 'Link sharing is not set up'],
    ['unknown mode', dl('https://x.com/a', 'mp3'), true, 'Unknown option'],
  ];
  for (const [name, data, canShare, expected] of rejected) {
    await t.step(name, () => {
      const result = parseRequest(data, canShare);
      assert(!result.ok);
      assertStringIncludes(result.message, expected);
    });
  }
});

Deno.test('truncate never exceeds the limit or splits a surrogate pair', () => {
  assertEquals(truncate('short', 10), 'short');
  assertEquals(truncate('abcdef', 4), 'abc…');
  const emoji = '😀😀😀';
  const cut = truncate(emoji, 4);
  assert(cut.length <= 4);
  assertEquals(cut, '😀…');
});

Deno.test('escapeMarkdown', () => {
  assertEquals(
    escapeMarkdown('*bold* _it_ [x](y) @everyone'),
    '\\*bold\\* \\_it\\_ \\[x\\]\\(y\\) \\@everyone',
  );
});

Deno.test('linkReply: masked link with an escaped, one-line title', () => {
  assertEquals(
    linkReply('A *great*\nvideo', 'https://v.example.com/youtube-abc.mp4'),
    '[A \\*great\\* video](https://v.example.com/youtube-abc.mp4)',
  );
  assertEquals(
    linkReply('  ', 'https://v.example.com/a.mp4'),
    '[Video](https://v.example.com/a.mp4)',
  );
});

Deno.test('linkReply: long titles fit in one message without a dangling escape', () => {
  const url = 'https://v.example.com/youtube-abc.mp4';
  for (const title of ['a'.repeat(5000), '*'.repeat(5000), `a${'*'.repeat(5000)}`]) {
    const reply = linkReply(title, url);
    assert(reply.length <= MESSAGE_LIMIT, `${reply.length}`);
    assert(reply.endsWith(`…](${url})`));
    // An odd run of backslashes before the ellipsis would escape it, not a character.
    const run = /\\*(?=…\]\()/.exec(reply)?.[0].length ?? 0;
    assertEquals(run % 2, 0);
  }
});

Deno.test('errorMessage: plain, with a REST cause, retried', () => {
  assertEquals(errorMessage(new Error('nope')), 'nope');
  assertEquals(errorMessage('string'), 'string');
  const rest = new Error('Failed to send request to discord.', {
    cause: { ok: false, status: 413, body: 'too big' },
  });
  assertEquals(
    errorMessage(rest),
    'Failed to send request to discord.\n{"ok":false,"status":413,"body":"too big"}',
  );
  assertEquals(errorMessage(new RetryError(new Error('inner'), 4)), 'inner');
});

Deno.test('isTransient: retry network and 5xx, not 4xx', () => {
  const rest = (status: number) => new Error('x', { cause: { status } });
  assertEquals(isTransient(rest(413)), false);
  assertEquals(isTransient(rest(400)), false);
  assertEquals(isTransient(rest(502)), true);
  assertEquals(isTransient(rest(999)), true);
  assertEquals(isTransient(new TypeError('network')), true);
});

Deno.test('failureReply: url, code block, within the limit', () => {
  assertEquals(
    failureReply('https://x.com/a', new Error('yt-dlp exited with code 1\nERROR: gone')),
    'Failed to download https://x.com/a\n```\nyt-dlp exited with code 1\nERROR: gone\n```',
  );
  const huge = failureReply(`https://x.com/${'a'.repeat(5000)}`, new Error('b'.repeat(5000)));
  assert(huge.length <= MESSAGE_LIMIT, `${huge.length}`);
  assert(huge.endsWith('…\n```'));
  const fenced = failureReply('https://x.com/a', new Error('a ``` b'));
  assertEquals(fenced.split('```').length, 3);
});

Deno.test('formatMegabytes', () => {
  assertEquals(formatMegabytes(10 * MEGABYTE), '10 MB');
  assertEquals(formatMegabytes(23.44 * MEGABYTE), '23.4 MB');
});

Deno.test('attachmentSizeLimit reads the raw interaction payload', () => {
  assertEquals(attachmentSizeLimit({ attachment_size_limit: 26214400 }), 26214400);
  assertEquals(attachmentSizeLimit({ attachment_size_limit: '1' }), undefined);
  assertEquals(attachmentSizeLimit({ attachment_size_limit: 0 }), undefined);
  assertEquals(attachmentSizeLimit({}), undefined);
});

// The whole /dl flow against fakes.

type Recorded = { calls: string[]; edits: InteractionCallbackData[]; errors: string[] };

/** `failEdit` decides, per edit, whether Discord rejects it. */
const fakeResponder = (
  recorded: Recorded,
  failEdit: (data: InteractionCallbackData) => Error | undefined = () => undefined,
): Responder => ({
  defer: () => {
    recorded.calls.push('defer');
    return Promise.resolve();
  },
  edit: (data) => {
    recorded.calls.push('edit');
    recorded.edits.push(data);
    const error = failEdit(data);
    return error ? Promise.reject(error) : Promise.resolve();
  },
  respondPrivately: (data) => {
    recorded.calls.push(`private: ${data.content}`);
    return Promise.resolve();
  },
});

const fakeLog = (recorded: Recorded): Logger => ({
  info: () => {},
  warn: () => {},
  error: (message) => recorded.errors.push(message),
});

const INFO: VideoInfo = { url: 'https://x.com/a', extractor: 'x', id: 'a', title: 'Cat' };

const fakeMedia = (bytes: number): Media => ({
  probe: () => Promise.resolve(INFO),
  video: async (_url, dir) => {
    const path = join(dir, 'x-a.mp4');
    await Deno.writeFile(path, new Uint8Array(bytes));
    return { path, bytes };
  },
  gif: () => Promise.reject(new Error('no gif for you')),
});

const fakeShare: Share = {
  probe: () => Promise.resolve(INFO),
  videoUrl: () => 'https://v.example.com/x-a.mp4',
  publish: () => Promise.resolve('https://v.example.com/x-a.mp4'),
};

const deps = (recorded: Recorded, media: Media, share?: Share): BotDeps => ({
  config: {
    discordToken: 'unused',
    media: { codec: 'h265', quality: 'low' },
    logFile: 'unused',
  },
  media,
  share,
  log: fakeLog(recorded),
});

const fresh = (): Recorded => ({ calls: [], edits: [], errors: [] });

Deno.test('answerDl: link mode replies with the masked link', async () => {
  const recorded = fresh();
  await answerDl(
    deps(recorded, fakeMedia(1), fakeShare),
    fakeResponder(recorded),
    dl('https://x.com/a'),
  );
  assertEquals(recorded.calls, ['defer', 'edit']);
  assertEquals(recorded.edits[0]?.content, '[Cat](https://v.example.com/x-a.mp4)');
  assertEquals(recorded.edits[0]?.allowedMentions, { parse: [] });
  assertEquals(recorded.errors, []);
});

Deno.test('answerDl: file mode attaches the downloaded file', async () => {
  const recorded = fresh();
  await answerDl(deps(recorded, fakeMedia(5)), fakeResponder(recorded), dl('https://x.com/a'));
  assertEquals(recorded.calls, ['defer', 'edit']);
  const [file] = recorded.edits[0]?.files ?? [];
  assertEquals(file?.name, 'x-a.mp4');
  assertEquals(file?.blob.size, 5);
});

Deno.test("answerDl: a file over Discord's known limit is not uploaded", async () => {
  const recorded = fresh();
  const media = fakeMedia(3 * MEGABYTE);
  await answerDl(
    deps(recorded, media, fakeShare),
    fakeResponder(recorded),
    dl('https://x.com/a', 'file'),
    MEGABYTE,
  );
  const content = recorded.edits[0]?.content ?? '';
  assertStringIncludes(content, 'Failed to download https://x.com/a');
  assertStringIncludes(content, "The file is 3 MB, over Discord's 1 MB upload limit here.");
  assertStringIncludes(content, 'as: Link that plays inline');
  assertEquals(recorded.edits[0]?.files, undefined);
  assertEquals(recorded.errors.length, 1);
});

Deno.test('answerDl: a failure is reported once and logged once', async () => {
  const recorded = fresh();
  await answerDl(
    deps(recorded, fakeMedia(1)),
    fakeResponder(recorded),
    dl('https://x.com/a', 'gif'),
  );
  assertEquals(recorded.calls, ['defer', 'edit']);
  assertStringIncludes(recorded.edits[0]?.content ?? '', '```\nno gif for you\n```');
  assertEquals(recorded.edits[0]?.flags, 4);
  assertEquals(recorded.errors.length, 1);
});

Deno.test('answerDl: an error while reporting an error does not reject', async () => {
  const recorded = fresh();
  await answerDl(
    deps(recorded, fakeMedia(1), fakeShare),
    fakeResponder(recorded, () => new Error('edit failed')),
    dl('https://x.com/a'),
  );
  assertEquals(recorded.calls, ['defer', 'edit', 'edit']);
  assertEquals(recorded.errors.length, 2);
});

Deno.test('answerDl: a bad url is answered privately without downloading', async () => {
  const recorded = fresh();
  const media: Media = {
    ...fakeMedia(1),
    video: () => Promise.reject(new Error('must not run')),
  };
  await answerDl(deps(recorded, media), fakeResponder(recorded), dl('not a url'));
  assertEquals(recorded.calls.length, 1);
  assertStringIncludes(recorded.calls[0] ?? '', 'private: That is not a web link');
});

Deno.test('answerDl: an upload Discord refuses for size is not retried', async () => {
  for (
    const cause of [
      { ok: false, status: 413, body: 'Request entity too large' },
      { ok: false, status: 400, body: '{"code": 40005, "message": "Request entity too large"}' },
    ]
  ) {
    const recorded = fresh();
    const refuse = (data: InteractionCallbackData) =>
      data.files ? new Error('Failed to send request to discord.', { cause }) : undefined;
    await answerDl(
      deps(recorded, fakeMedia(5), fakeShare),
      fakeResponder(recorded, refuse),
      dl('https://x.com/a', 'file'),
    );
    assertEquals(recorded.calls, ['defer', 'edit', 'edit']);
    const content = recorded.edits[1]?.content ?? '';
    assertStringIncludes(content, 'The file is 0 MB, too big for Discord to accept here.');
    assertStringIncludes(content, 'as: Link that plays inline');
    assertEquals(recorded.errors.length, 1);
  }
});

Deno.test('isTooLarge', () => {
  const rest = (cause: unknown) => new Error('x', { cause });
  assertEquals(isTooLarge(rest({ status: 413 })), true);
  assertEquals(isTooLarge(rest({ status: 400, body: '{"code":40005}' })), true);
  assertEquals(isTooLarge(rest({ status: 400, body: '{"code":50035}' })), false);
  assertEquals(isTooLarge(new Error('plain')), false);
});
