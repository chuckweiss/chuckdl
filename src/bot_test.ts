import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { ApplicationCommandOptionTypes, type InteractionCallbackData } from 'discordeno';
import { uploadBudget } from './budget.ts';
import {
  answerDl,
  ASSUMED_UPLOAD_LIMIT,
  type BotDeps,
  type CommandData,
  commandsFor,
  failureReply,
  isTooLarge,
  isTransient,
  linkReply,
  linkText,
  MESSAGE_LIMIT,
  parseRequest,
  type Responder,
  startRetrying,
  tooLargeReply,
  truncate,
  uploadLimitOf,
} from './bot.ts';
import type { Budget, Logger, Media, Share, VideoInfo } from './types.ts';

const dl = (url?: string, as?: string, speed?: string | number | boolean): CommandData => ({
  name: 'dl',
  options: [
    ...(url === undefined ? [] : [{ name: 'url', value: url }]),
    ...(as === undefined ? [] : [{ name: 'as', value: as }]),
    ...(speed === undefined ? [] : [{ name: 'speed', value: speed }]),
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

  // A number Discord itself keeps in range, offered whether or not there is a store.
  for (const canShare of [true, false]) {
    const speed = commandsFor(canShare)[0]?.options?.find((option) => option.name === 'speed');
    assertEquals(speed?.type, ApplicationCommandOptionTypes.Number);
    assertEquals(speed?.required, false);
    assertEquals([speed?.minValue, speed?.maxValue], [0.25, 4]);
    assertEquals(speed?.description, 'How fast it plays, from 0.25 to 4 (default: 1)');
  }
});

Deno.test('parseRequest', async (t) => {
  const cases: readonly [string, CommandData, boolean, ReturnType<typeof parseRequest>][] = [
    ['defaults to link when sharing', dl('https://x.com/a'), true, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'link', speed: 1 },
    }],
    ['defaults to file without sharing', dl('https://x.com/a'), false, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'file', speed: 1 },
    }],
    ['explicit gif, url trimmed', dl('  http://x.com/a  ', 'gif'), true, {
      ok: true,
      request: { url: 'http://x.com/a', mode: 'gif', speed: 1 },
    }],
    ['explicit file with sharing', dl('https://x.com/a', 'file'), true, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'file', speed: 1 },
    }],
    // One spelling goes downstream: no line breaks for the log, no fragment for yt-dlp.
    ['normalised', dl('HTTPS://X.com/a\nb?q=1#frag'), true, {
      ok: true,
      request: { url: 'https://x.com/ab?q=1', mode: 'link', speed: 1 },
    }],
    ['twice as fast', dl('https://x.com/a', undefined, 2), true, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'link', speed: 2 },
    }],
    ['a slow gif', dl('https://x.com/a', 'gif', 0.5), true, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'gif', speed: 0.5 },
    }],
    ['a fast file, kept to the hundredth', dl('https://x.com/a', 'file', 1.3333), false, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'file', speed: 1.33 },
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
    ['a machine on this network', dl('http://localhost:8787/a'), true, 'not a web link'],
    ['link without sharing', dl('https://x.com/a', 'link'), false, 'Link sharing is not set up'],
    ['unknown mode', dl('https://x.com/a', 'mp3'), true, 'Unknown option'],
    // Discord checks the range itself, but a client with an old definition of the command may not.
    ['too fast', dl('https://x.com/a', 'link', 8), true, 'a number from 0.25 to 4'],
    ['too slow', dl('https://x.com/a', 'gif', 0.1), true, 'a number from 0.25 to 4'],
    ['stopped', dl('https://x.com/a', 'file', 0), true, 'a number from 0.25 to 4'],
    ['a speed in words', dl('https://x.com/a', 'link', 'fast'), true, 'a number from 0.25 to 4'],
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

Deno.test('linkText: a title that Discord shows as written and never as raw markup', () => {
  const cases: [title: string, expected: string][] = [
    // Harmless in link text, so untouched.
    [
      'Rick Astley - Never Gonna Give You Up (Official Video)',
      'Rick Astley - Never Gonna Give You Up (Official Video)',
    ],
    [
      'Song | Artist ~ live #1 @home 100% C:\\clips',
      'Song | Artist ~ live #1 @home 100% C:\\clips',
    ],
    ['Pokémon: ポケモン — “Été”', 'Pokémon: ポケモン — “Été”'],
    ['see example.com/x?y=1', 'see example.com/x?y=1'],
    // Formatting cannot be escaped, so it is swapped for lookalikes.
    ['*a* **b** _c_ `d`', '∗a∗ ∗∗b∗∗ ˍcˍ ˋdˋ'],
    ['||spoiler|| ~~gone~~', 'ǀǀspoilerǀǀ ∼∼gone∼∼'],
    ['my_file_name 2*3', 'myˍfileˍname 2∗3'],
    // What would stop the link from being a link.
    ['[HD] part [2', '(HD) part (2'],
    ['watch https://example.com/x and HTTP://B.CO', 'watch example.com/x and B.CO'],
    ['hi <@123> in <#456> <:kek:789> I <3 U', 'hi ‹@123› in ‹#456› ‹:kek:789› I ‹3 U'],
    ['@everyone @here @hereford', 'everyone here hereford'],
    ['🔥 INSANE 😂😂 clip 👨‍👩‍👧 🇺🇸 👍🏽 ❤️', 'INSANE clip'],
    ['Top 1️⃣0 #️⃣ tags', 'Top 10 # tags'],
    ['one\n two\t three ', 'one two three'],
    ['😀', ''],
  ];
  for (const [title, expected] of cases) assertEquals(linkText(title), expected, title);
});

Deno.test('linkReply: masked link with a one-line title', () => {
  assertEquals(
    linkReply('A *great*\nvideo 🔥', 'https://v.example.com/video/youtube-abc'),
    '[A ∗great∗ video](https://v.example.com/video/youtube-abc)',
  );
  for (const blank of ['  ', '😀']) {
    assertEquals(linkReply(blank, 'https://v.example.com/a'), '[Video](https://v.example.com/a)');
  }
});

Deno.test('linkReply: long titles fit in one message', () => {
  const url = 'https://v.example.com/video/youtube-abc';
  for (const title of ['a'.repeat(5000), '*'.repeat(5000), '😀a'.repeat(5000)]) {
    const reply = linkReply(title, url);
    assert(reply.length <= MESSAGE_LIMIT, `${reply.length}`);
    assert(reply.endsWith(`…](${url})`));
  }
});

Deno.test('isTransient: retry 5xx and no answer at all, nothing else', () => {
  const rest = (status: number) => new Error('x', { cause: { status } });
  assertEquals(isTransient(rest(413)), false);
  assertEquals(isTransient(rest(400)), false);
  assertEquals(isTransient(rest(401)), false);
  assertEquals(isTransient(rest(502)), true);
  // What discordeno reports when the request never got an answer.
  assertEquals(isTransient(rest(999)), true);
  // Not a request at all: trying again would only fail the same way.
  assertEquals(isTransient(new TypeError('a bug of our own')), false);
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

Deno.test('failureReply: the cause chain is never shown', () => {
  const circular: Record<string, unknown> = { id: 1n };
  circular.self = circular;
  const causes: readonly unknown[] = [
    new Error('error sending request for url (https://acct.r2.cloudflarestorage.com/bucket/k)'),
    { ok: false, status: 400, body: '{"message": "Invalid Form Body"}' },
    circular,
  ];
  for (const cause of causes) {
    assertEquals(
      failureReply('https://x.com/a', new Error('Storage is unavailable', { cause })),
      'Failed to download https://x.com/a\n```\nStorage is unavailable\n```',
    );
  }
});

Deno.test('tooLargeReply suggests the link mode only when there is one', () => {
  assertEquals(
    tooLargeReply(true),
    'That video is too big for Discord to accept as a file here. Try `as: Link that plays inline` instead.',
  );
  assertEquals(tooLargeReply(false), 'That video is too big for Discord to accept as a file here.');
});

// The whole /dl flow against fakes.

type Recorded = { calls: string[]; edits: InteractionCallbackData[]; errors: string[] };

/** `failEdit` decides, per edit, whether Discord rejects it. */
const fakeResponder = (
  recorded: Recorded,
  failEdit: (data: InteractionCallbackData) => Error | undefined = () => undefined,
): Responder => ({
  uploadLimitBytes: ASSUMED_UPLOAD_LIMIT,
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
  video: async (_info, dir) => {
    const path = join(dir, 'x-a.mp4');
    await Deno.writeFile(path, new Uint8Array(bytes));
    return { path, bytes, width: 1280, height: 720, durationSeconds: 60 };
  },
  poster: () => Promise.reject(new Error('no poster for a file')),
  gif: () => Promise.reject(new Error('no gif for you')),
});

const fakeShare: Share = {
  video: () => Promise.resolve({ title: 'Cat', url: 'https://v.example.com/video/x-a' }),
  gif: () => Promise.resolve({ title: 'Cat', url: 'https://v.example.com/gif/x-a.avif' }),
};

const deps = (recorded: Recorded, media: Media, share?: Share): BotDeps => ({
  token: 'unused',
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
  assertEquals(recorded.edits[0]?.content, '[Cat](https://v.example.com/video/x-a)');
  assertEquals(recorded.edits[0]?.allowedMentions, { parse: [] });
  assertEquals(recorded.errors, []);
});

Deno.test('answerDl: gif mode posts the link alone when there is a store', async () => {
  const recorded = fresh();
  await answerDl(
    deps(recorded, fakeMedia(1), fakeShare),
    fakeResponder(recorded),
    dl('https://x.com/a', 'gif'),
  );
  assertEquals(recorded.calls, ['defer', 'edit']);
  assertEquals(recorded.edits[0]?.content, 'https://v.example.com/gif/x-a.avif');
  assertEquals(recorded.edits[0]?.files, undefined);
  assertEquals(recorded.edits[0]?.allowedMentions, { parse: [] });
  assertEquals(recorded.errors, []);
});

Deno.test('answerDl: gif mode attaches the animation when there is no store', async () => {
  const recorded = fresh();
  const media: Media = {
    ...fakeMedia(1),
    gif: async (info, dir) => {
      const path = join(dir, `${info.extractor}-${info.id}.avif`);
      await Deno.writeFile(path, new Uint8Array(3));
      return { path, bytes: 3 };
    },
  };
  await answerDl(deps(recorded, media), fakeResponder(recorded), dl('https://x.com/a', 'gif'));
  assertEquals(recorded.calls, ['defer', 'edit']);
  const [file] = recorded.edits[0]?.files ?? [];
  assertEquals(file?.name, 'x-a.avif');
  assertEquals(file?.blob.size, 3);
});

Deno.test('answerDl: file mode attaches the downloaded file', async () => {
  const recorded = fresh();
  await answerDl(deps(recorded, fakeMedia(5)), fakeResponder(recorded), dl('https://x.com/a'));
  assertEquals(recorded.calls, ['defer', 'edit']);
  const [file] = recorded.edits[0]?.files ?? [];
  assertEquals(file?.name, 'x-a.mp4');
  assertEquals(file?.blob.size, 5);
});

Deno.test('answerDl: a file is made to fit what Discord takes where it was asked for', async () => {
  const boosted = 50 * 1024 * 1024;
  for (const limit of [ASSUMED_UPLOAD_LIMIT, boosted]) {
    const recorded = fresh();
    const budgets: Budget[] = [];
    const media: Media = {
      ...fakeMedia(5),
      video: (info, dir, budget) => {
        budgets.push(budget);
        return fakeMedia(5).video(info, dir, budget, 1);
      },
    };
    await answerDl(
      deps(recorded, media, fakeShare),
      { ...fakeResponder(recorded), uploadLimitBytes: limit },
      dl('https://x.com/a', 'file'),
    );
    assertEquals(budgets, [uploadBudget(limit)]);
    assertEquals(recorded.edits[0]?.files?.length, 1);
  }
});

Deno.test('answerDl: a video too long for a file is refused in its own words', async () => {
  const recorded = fresh();
  const tooLong = 'This video is 15.0 minutes long. Discord takes no file over 10.5 MB here.';
  const media: Media = { ...fakeMedia(5), video: () => Promise.reject(new Error(tooLong)) };
  await answerDl(deps(recorded, media), fakeResponder(recorded), dl('https://x.com/a'));
  assertEquals(recorded.calls, ['defer', 'edit']);
  assertEquals(
    recorded.edits[0]?.content,
    `Failed to download https://x.com/a\n\`\`\`\n${tooLong}\n\`\`\``,
  );
});

Deno.test('uploadLimitOf: what the payload states, or 10 MiB when it states nothing usable', () => {
  assertEquals(ASSUMED_UPLOAD_LIMIT, 10_485_760);
  const cases: ReadonlyArray<readonly [unknown, number]> = [
    [{ id: '1', attachment_size_limit: 10_485_760 }, 10_485_760],
    [{ attachment_size_limit: 524_288_000 }, 524_288_000],
    [{ id: '1' }, ASSUMED_UPLOAD_LIMIT],
    [{ attachment_size_limit: '524288000' }, ASSUMED_UPLOAD_LIMIT],
    [{ attachment_size_limit: 0 }, ASSUMED_UPLOAD_LIMIT],
    [{ attachment_size_limit: -1 }, ASSUMED_UPLOAD_LIMIT],
    [{ attachment_size_limit: NaN }, ASSUMED_UPLOAD_LIMIT],
    [null, ASSUMED_UPLOAD_LIMIT],
    [undefined, ASSUMED_UPLOAD_LIMIT],
    ['attachment_size_limit', ASSUMED_UPLOAD_LIMIT],
  ];
  for (const [payload, expected] of cases) {
    assertEquals(uploadLimitOf(payload), expected, Deno.inspect(payload));
  }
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
    // A plain sentence: nothing failed to download, and Discord's raw answer is not the user's business.
    assertEquals(recorded.edits[1]?.content, tooLargeReply(true));
    assertEquals(recorded.errors.length, 1);
  }
});

Deno.test('answerDl: a failed upload is reported by its own message, without the cause', async () => {
  const recorded = fresh();
  const cause = { ok: false, status: 400, body: '{"message": "Invalid Form Body"}' };
  const refuse = (data: InteractionCallbackData) =>
    data.files ? new Error('Failed to send request to discord.', { cause }) : undefined;
  await answerDl(
    deps(recorded, fakeMedia(5)),
    fakeResponder(recorded, refuse),
    dl('https://x.com/a'),
  );
  assertEquals(recorded.calls, ['defer', 'edit', 'edit']);
  assertEquals(
    recorded.edits[1]?.content,
    'Failed to download https://x.com/a\n```\nFailed to send request to discord.\n```',
  );
});

Deno.test('isTooLarge', () => {
  const rest = (cause: unknown) => new Error('x', { cause });
  assertEquals(isTooLarge(rest({ status: 413 })), true);
  assertEquals(isTooLarge(rest({ status: 400, body: '{"code":40005}' })), true);
  assertEquals(isTooLarge(rest({ status: 400, body: '{"code":50035}' })), false);
  assertEquals(isTooLarge(new Error('plain')), false);
});

const QUICK = { maxAttempts: 4, minTimeout: 1, maxTimeout: 1, jitter: 0, isRetriable: isTransient };

Deno.test('startRetrying: keeps trying while Discord cannot be reached', async () => {
  const recorded = fresh();
  const warnings: string[] = [];
  const log: Logger = { ...fakeLog(recorded), warn: (message) => void warnings.push(message) };
  let attempts = 0;
  const start = () => {
    attempts++;
    return attempts < 3
      ? Promise.reject(new Error('Failed to send request to discord.', { cause: { status: 999 } }))
      : Promise.resolve();
  };

  await startRetrying(start, log, QUICK);
  assertEquals(attempts, 3);
  assertEquals(warnings, [
    'Could not reach Discord: Failed to send request to discord.',
    'Could not reach Discord: Failed to send request to discord.',
  ]);
});

Deno.test('startRetrying: a refusal is final at once, and giving up rejects with the last error', async () => {
  const log = fakeLog(fresh());
  let attempts = 0;
  const failing = (status: number) => () => {
    attempts++;
    return Promise.reject(new Error(`status ${status}`, { cause: { status } }));
  };

  await assertRejects(() => startRetrying(failing(401), log, QUICK), Error, 'status 401');
  assertEquals(attempts, 1);

  attempts = 0;
  await assertRejects(() => startRetrying(failing(503), log, QUICK), Error, 'status 503');
  assertEquals(attempts, 4);
});

Deno.test('answerDl: the speed asked for reaches whatever makes the video or the GIF', async () => {
  type Made = readonly [what: string, speed: number];
  const cases: ReadonlyArray<readonly [string, CommandData, boolean, Made]> = [
    ['a link', dl('https://x.com/a', 'link', 2), true, ['share.video', 2]],
    ['a link at the usual speed', dl('https://x.com/a'), true, ['share.video', 1]],
    ['a gif link', dl('https://x.com/a', 'gif', 0.5), true, ['share.gif', 0.5]],
    ['a file', dl('https://x.com/a', 'file', 1.5), true, ['media.video', 1.5]],
    ['a file without a store', dl('https://x.com/a', undefined, 4), false, ['media.video', 4]],
    ['an attached gif', dl('https://x.com/a', 'gif', 0.25), false, ['media.gif', 0.25]],
  ];

  for (const [name, data, canShare, expected] of cases) {
    const recorded = fresh();
    const made: Made[] = [];
    const media: Media = {
      ...fakeMedia(5),
      video: (info, dir, budget, speed) => {
        made.push(['media.video', speed]);
        return fakeMedia(5).video(info, dir, budget, speed);
      },
      gif: async (info, dir, speed) => {
        made.push(['media.gif', speed]);
        const path = join(dir, `${info.extractor}-${info.id}.avif`);
        await Deno.writeFile(path, new Uint8Array(3));
        return { path, bytes: 3 };
      },
    };
    const share: Share = {
      video: (url, speed) => {
        made.push(['share.video', speed]);
        return fakeShare.video(url, speed);
      },
      gif: (url, speed) => {
        made.push(['share.gif', speed]);
        return fakeShare.gif(url, speed);
      },
    };

    await answerDl(
      deps(recorded, media, canShare ? share : undefined),
      fakeResponder(recorded),
      data,
    );
    assertEquals(made, [expected], name);
    assertEquals(recorded.calls, ['defer', 'edit'], name);
    assertEquals(recorded.errors, [], name);
  }
});

Deno.test('answerDl: a speed out of range is answered privately without downloading', async () => {
  const recorded = fresh();
  const media: Media = { ...fakeMedia(1), probe: () => Promise.reject(new Error('not asked')) };
  await answerDl(
    deps(recorded, media, fakeShare),
    fakeResponder(recorded),
    dl('https://x.com/a', 'link', 9),
  );
  assertEquals(recorded.calls, ['private: The speed has to be a number from 0.25 to 4.']);
  assertEquals(recorded.errors, []);
});

Deno.test('answerDl: the log says what speed was asked for, and nothing of the usual one', async () => {
  const lines: string[] = [];
  const logged = (recorded: Recorded): BotDeps => ({
    ...deps(recorded, fakeMedia(1), fakeShare),
    log: { info: (message) => void lines.push(message), warn: () => {}, error: () => {} },
  });
  for (const speed of [undefined, 2]) {
    const recorded = fresh();
    await answerDl(logged(recorded), fakeResponder(recorded), dl('https://x.com/a', 'gif', speed));
  }
  assertEquals(lines.map((line) => line.replace(/: ok in .*$/, '')), [
    '/dl gif https://x.com/a',
    '/dl gif at 2x https://x.com/a',
  ]);
});
