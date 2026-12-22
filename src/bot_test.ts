import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { delay } from '@std/async';
import { join } from '@std/path';
import { ApplicationCommandOptionTypes, type InteractionCallbackData } from 'discordeno';
import { uploadBudget } from './budget.ts';
import {
  answerDl,
  answerRetry,
  ASSUMED_UPLOAD_LIMIT,
  type CommandData,
  commandsFor,
  createRetries,
  type DlDeps,
  type DlRequest,
  failureReply,
  isTooLarge,
  isTransient,
  lateReply,
  linkReply,
  linkText,
  parseRequest,
  readsEveryMessage,
  replacing,
  type Responder,
  retryButton,
  retryIdOf,
  SPENT_BUTTON,
  startRetrying,
  tooLargeReply,
  uploadLimitOf,
} from './bot.ts';
import { MESSAGE_LIMIT } from './format.ts';
import type { Budget, Logger, Media, Share, VideoInfo } from './types.ts';

const dl = (
  url?: string,
  as?: string,
  speed?: string | number | boolean,
  file?: string,
): CommandData => ({
  name: 'dl',
  options: [
    ...(url === undefined ? [] : [{ name: 'url', value: url }]),
    ...(as === undefined ? [] : [{ name: 'as', value: as }]),
    ...(speed === undefined ? [] : [{ name: 'speed', value: speed }]),
    ...(file === undefined ? [] : [{ name: 'file', value: file }]),
  ],
});

/** Sintel, the Blender Foundation's open film. */
const HASH = '08ada5a7a6183aae1e09d831df6748d566095a10';
const MAGNET = `magnet:?xt=urn:btih:${HASH}`;
const TRACKED = `${MAGNET}&tr=udp%3A%2F%2Ftracker.example.com%3A1337%2Fannounce`;

Deno.test('commandsFor: one global /dl, everywhere, with link only when sharing', () => {
  const choices = (canShare: boolean) => {
    const [command] = commandsFor(canShare);
    return command?.options?.find((option) => option.name === 'as')?.choices?.map((c) => c.value);
  };
  assertEquals(choices(true), ['link', 'file', 'gif']);
  assertEquals(choices(false), ['file', 'gif']);

  // What each choice is called says what it does when a file is too big, and the default is named.
  const as = (canShare: boolean) =>
    commandsFor(canShare)[0]?.options?.find((option) => option.name === 'as');
  assertEquals(as(true)?.choices?.map((choice) => choice.name), [
    'File, or a link when it is too big for one',
    'File, made smaller when it is too big',
    'Silent looping GIF',
  ]);
  assertEquals(
    as(true)?.description,
    'How to send it (default: file, or a link when it is too big for one)',
  );
  assertEquals(
    as(false)?.description,
    'How to send it (default: file, made smaller when it is too big)',
  );

  const [command, ...rest] = commandsFor(true);
  assertEquals(rest, []);
  assertEquals(command?.name, 'dl');
  assertEquals(command?.integrationTypes, [0, 1]);
  assertEquals(command?.contexts, [0, 1, 2]);
  const url = command?.options?.find((option) => option.name === 'url');
  assertEquals(url?.required, true);
  assert((command?.description.length ?? 0) <= 100);
  for (const option of command?.options ?? []) assert(option.description.length <= 100);

  // What picks one video out of a torrent: free text, and only ever optional.
  const file = command?.options?.find((option) => option.name === 'file');
  assertEquals(file?.type, ApplicationCommandOptionTypes.String);
  assertEquals(file?.required, false);
  assertStringIncludes(url?.description ?? '', 'magnet link');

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
    // A magnet link in one spelling: the hash in lower-case hex, its trackers, nothing else.
    ['a magnet link', dl(`  MAGNET:?dn=Sintel&xt=urn:btih:${HASH.toUpperCase()}`), true, {
      ok: true,
      request: { url: MAGNET, mode: 'link', speed: 1 },
    }],
    ['a magnet link with a tracker, as a gif', dl(`${TRACKED}&dn=Sintel`, 'gif', 2), true, {
      ok: true,
      request: { url: TRACKED, mode: 'gif', speed: 2 },
    }],
    ['one video of a torrent, by name', dl(MAGNET, undefined, undefined, ' S01E03 '), true, {
      ok: true,
      request: { url: MAGNET, mode: 'link', speed: 1, file: 'S01E03' },
    }],
    [
      'one video of a torrent file, by number',
      dl('https://x.com/a.torrent', 'file', 1, '2'),
      true,
      {
        ok: true,
        request: { url: 'https://x.com/a.torrent', mode: 'file', speed: 1, file: '2' },
      },
    ],
    ['a blank file is no file', dl('https://x.com/a', 'link', 1, '   '), true, {
      ok: true,
      request: { url: 'https://x.com/a', mode: 'link', speed: 1 },
    }],
  ];
  for (const [name, data, canShare, expected] of cases) {
    await t.step(name, () => assertEquals(parseRequest(data, canShare), expected));
  }

  const rejected: readonly [string, CommandData, boolean, string][] = [
    ['no url', dl(), true, 'That is not a link'],
    ['not a url', dl('cat videos'), true, 'That is not a link'],
    ['other scheme', dl('ftp://x.com/a'), true, 'That is not a link'],
    ['javascript', dl('javascript:alert(1)'), true, 'That is not a link'],
    ['a machine on this network', dl('http://localhost:8787/a'), true, 'on a private network'],
    ['the router', dl('http://192.168.1.1/'), true, 'on a private network'],
    [
      'this machine, written as a number',
      dl('http://2130706433/a.mp4'),
      true,
      'on a private network',
    ],
    [
      'a torrent file on this network',
      dl('http://nas.local/a.torrent'),
      true,
      'on a private network',
    ],
    ['link without sharing', dl('https://x.com/a', 'link'), false, 'Link sharing is not set up'],
    ['unknown mode', dl('https://x.com/a', 'mp3'), true, 'Unknown option'],
    // Discord checks the range itself, but a client with an old definition of the command may not.
    ['too fast', dl('https://x.com/a', 'link', 8), true, 'a number from 0.25 to 4'],
    ['too slow', dl('https://x.com/a', 'gif', 0.1), true, 'a number from 0.25 to 4'],
    ['stopped', dl('https://x.com/a', 'file', 0), true, 'a number from 0.25 to 4'],
    ['a speed in words', dl('https://x.com/a', 'link', 'fast'), true, 'a number from 0.25 to 4'],
    ['a magnet link with no torrent in it', dl('magnet:?dn=Sintel'), true, 'That is not a link'],
    [
      'a file where there is no torrent',
      dl('https://x.com/a', 'link', 1, '2'),
      true,
      'out of a torrent',
    ],
  ];
  for (const [name, data, canShare, expected] of rejected) {
    await t.step(name, () => {
      const result = parseRequest(data, canShare);
      assert(!result.ok);
      assertStringIncludes(result.message, expected);
    });
  }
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
    'That video is too big for Discord to accept as a file here. ' +
      'Try `as: File, or a link when it is too big for one` instead.',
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

const deps = (recorded: Recorded, media: Media, share?: Share): DlDeps => ({
  media,
  share,
  log: fakeLog(recorded),
  retries: createRetries(),
});

/** The id the button of a reply carries, if the reply has one. */
const buttonOf = (reply: InteractionCallbackData | undefined): string | undefined => {
  const [row] = reply?.components ?? [];
  const [button] = row !== undefined && 'components' in row ? row.components : [];
  return button !== undefined && 'customId' in button ? retryIdOf(button.customId) : undefined;
};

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

Deno.test('answerDl: what fits is posted as a file, video or GIF, though there is a store', async () => {
  for (const mode of ['link', 'gif'] as const) {
    const recorded = fresh();
    const file = { name: 'x-a.bin', blob: new Blob([new Uint8Array(4)]) };
    const share: Share = {
      video: () => Promise.resolve({ title: 'Cat', file }),
      gif: () => Promise.resolve({ title: 'Cat', file }),
    };
    await answerDl(
      deps(recorded, fakeMedia(1), share),
      fakeResponder(recorded),
      dl('https://x.com/a', mode),
    );
    assertEquals(recorded.calls, ['defer', 'edit'], mode);
    assertEquals(recorded.edits[0]?.files, [file], mode);
    assertEquals(recorded.edits[0]?.content, undefined, mode);
    assertEquals(recorded.edits[0]?.allowedMentions, { parse: [] }, mode);
    assertEquals(recorded.errors, [], mode);
  }
});

Deno.test('answerDl: a file fits when Discord takes one that size where it was asked for', async () => {
  const boosted = 50 * 1024 * 1024;
  for (const limit of [ASSUMED_UPLOAD_LIMIT, boosted]) {
    const recorded = fresh();
    const answers: boolean[] = [];
    const share: Share = {
      ...fakeShare,
      video: (url, speed, file, fits) => {
        answers.push(...[limit - 1, limit, limit + 1].map((bytes) => fits?.(bytes) ?? false));
        return fakeShare.video(url, speed, file);
      },
    };
    await answerDl(
      deps(recorded, fakeMedia(1), share),
      { ...fakeResponder(recorded), uploadLimitBytes: limit },
      dl('https://x.com/a'),
    );
    assertEquals(answers, [true, true, false], String(limit));
  }
});

Deno.test('answerDl: nothing fits once it is too late to post, so it is stored for whoever asks again', async () => {
  const recorded = fresh();
  const answers: boolean[] = [];
  const share: Share = {
    ...fakeShare,
    video: async (url, speed, file, fits) => {
      answers.push(fits?.(1) ?? false);
      await delay(60);
      answers.push(fits?.(1) ?? false);
      return await fakeShare.video(url, speed, file);
    },
  };
  await answerDl(deps(recorded, fakeMedia(1), share), fakeResponder(recorded), dl(MAGNET), 20);
  assertEquals(answers, [true, false]);
});

Deno.test('answerDl: a file Discord refuses for its size is made again for the store, and linked', async () => {
  const recorded = fresh();
  const cause = { ok: false, status: 413, body: 'Request entity too large' };
  const refuse = (data: InteractionCallbackData) =>
    data.files ? new Error('Failed to send request to discord.', { cause }) : undefined;
  const attached: boolean[] = [];
  const file = { name: 'x-a.mp4', blob: new Blob([new Uint8Array(4)]) };
  const share: Share = {
    ...fakeShare,
    video: (url, speed, pick, fits) => {
      const attach = fits?.(4) ?? false;
      attached.push(attach);
      return attach ? Promise.resolve({ title: 'Cat', file }) : fakeShare.video(url, speed, pick);
    },
  };
  await answerDl(
    deps(recorded, fakeMedia(1), share),
    fakeResponder(recorded, refuse),
    dl('https://x.com/a'),
  );
  // Asked twice: the second time nothing fits, whatever its size.
  assertEquals(attached, [true, false]);
  assertEquals(recorded.calls, ['defer', 'edit', 'edit']);
  assertEquals(recorded.edits[1]?.content, '[Cat](https://v.example.com/video/x-a)');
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
  assertStringIncludes(recorded.calls[0] ?? '', 'private: That is not a link');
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
  const logged = (recorded: Recorded): DlDeps => ({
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

Deno.test('answerDl: what picks a video out of a torrent reaches whatever fetches it', async () => {
  type Asked = readonly [what: string, url: string, file: string | undefined];
  const cases: ReadonlyArray<readonly [string, CommandData, boolean, Asked]> = [
    ['a link', dl(TRACKED, 'link', 1, 'e03'), true, ['share.video', TRACKED, 'e03']],
    ['a link, nothing picked', dl(MAGNET), true, ['share.video', MAGNET, undefined]],
    ['a gif link', dl(MAGNET, 'gif', 1, '2'), true, ['share.gif', MAGNET, '2']],
    ['a file', dl(MAGNET, 'file', 1, '2'), true, ['media.probe', MAGNET, '2']],
    ['an attached gif', dl(MAGNET, 'gif', 1, 'e03'), false, ['media.probe', MAGNET, 'e03']],
  ];

  for (const [name, data, canShare, expected] of cases) {
    const recorded = fresh();
    const asked: Asked[] = [];
    const media: Media = {
      ...fakeMedia(5),
      probe: (url, file) => {
        asked.push(['media.probe', url, file]);
        return Promise.resolve({ ...INFO, url });
      },
      gif: async (info, dir) => {
        const path = join(dir, `${info.extractor}-${info.id}.avif`);
        await Deno.writeFile(path, new Uint8Array(3));
        return { path, bytes: 3 };
      },
    };
    const share: Share = {
      video: (url, speed, file) => {
        asked.push(['share.video', url, file]);
        return fakeShare.video(url, speed, file);
      },
      gif: (url, speed, file) => {
        asked.push(['share.gif', url, file]);
        return fakeShare.gif(url, speed, file);
      },
    };

    await answerDl(
      deps(recorded, media, canShare ? share : undefined),
      fakeResponder(recorded),
      data,
    );
    assertEquals(asked, [expected], name);
    assertEquals(recorded.calls, ['defer', 'edit'], name);
    assertEquals(recorded.errors, [], name);
  }
});

Deno.test('answerDl: a file picked where there is no torrent is answered privately without downloading', async () => {
  const recorded = fresh();
  const media: Media = { ...fakeMedia(1), probe: () => Promise.reject(new Error('not asked')) };
  await answerDl(
    deps(recorded, media, fakeShare),
    fakeResponder(recorded),
    dl('https://x.com/a', 'link', 1, '2'),
  );
  assertEquals(recorded.calls, [
    'private: The file option picks a video out of a torrent, and that link is not one.',
  ]);
  assertEquals(recorded.errors, []);
});

Deno.test('answerDl: a magnet link is logged and quoted without its trackers', async () => {
  const lines: string[] = [];
  const recorded = fresh();
  const share: Share = {
    ...fakeShare,
    video: () => Promise.reject(new Error('This torrent holds 3 videos.')),
  };
  await answerDl(
    {
      ...deps(recorded, fakeMedia(1), share),
      log: {
        info: (message) => void lines.push(message),
        warn: () => {},
        error: (message) => void lines.push(message),
      },
    },
    fakeResponder(recorded),
    dl(TRACKED, 'link', 2, 'e03'),
  );
  assertEquals(
    recorded.edits[0]?.content,
    `Failed to download ${MAGNET}\n\`\`\`\nThis torrent holds 3 videos.\n\`\`\``,
  );
  assertEquals(lines.map((line) => line.replace(/ after .*$/, '')), [
    `/dl link at 2x ${MAGNET} file "e03": failed`,
  ]);
});

Deno.test('lateReply: what can still be had once Discord has stopped waiting', () => {
  const late = `${MAGNET} is taking longer than the 15 minutes Discord allows for an answer`;
  const asked = (mode: 'link' | 'file' | 'gif') => ({ url: TRACKED, mode, speed: 1 });
  for (const mode of ['link', 'gif'] as const) {
    assertEquals(
      lateReply(asked(mode), true),
      `${late}, so it cannot be posted here. It is still being made: run the same command ` +
        'again in a few minutes, and it answers as soon as it is ready.',
    );
  }
  assertEquals(
    lateReply(asked('file'), true),
    `${late}, so the file cannot be posted. Use ` +
      '`as: File, or a link when it is too big for one` for something this big: ' +
      'what is finished late is kept as a link.',
  );
  // Without a store a GIF is a file too, and there is nothing else to suggest.
  for (const mode of ['file', 'gif'] as const) {
    assertEquals(lateReply(asked(mode), false), `${late}, so the file cannot be posted.`);
  }
});

Deno.test('answerDl: work that outlasts the time Discord gives an answer says so once, and sends nothing after', async () => {
  const outcomes: ReadonlyArray<
    readonly [string, () => Promise<never> | ReturnType<Share['video']>, string]
  > = [
    ['done late', () => fakeShare.video(MAGNET, 1), 'done in'],
    ['failed late', () => Promise.reject(new Error('no seeders')), 'failed after'],
  ];

  for (const [name, finish, logged] of outcomes) {
    const recorded = fresh();
    const lines: string[] = [];
    const record = (message: string) => void lines.push(message);
    const slow: Share = {
      ...fakeShare,
      video: async () => {
        await delay(60);
        return await finish();
      },
    };
    await answerDl(
      { ...deps(recorded, fakeMedia(1), slow), log: { info: record, warn: record, error: record } },
      fakeResponder(recorded),
      dl(TRACKED),
      20,
    );

    assertEquals(recorded.calls, ['defer', 'edit'], name);
    assertStringIncludes(recorded.edits[0]?.content ?? '', 'run the same command again', name);
    assertEquals(lines.length, 2, name);
    assertStringIncludes(lines[0] ?? '', `/dl link ${MAGNET}: not done after 0.02 s`, name);
    assertStringIncludes(lines[1] ?? '', logged, name);
  }
});

Deno.test('answerDl: work that is done in time is answered as ever, with no word about waiting', async () => {
  const recorded = fresh();
  await answerDl(deps(recorded, fakeMedia(1), fakeShare), fakeResponder(recorded), dl(MAGNET), 50);
  await delay(80);
  assertEquals(recorded.calls, ['defer', 'edit']);
  assertEquals(recorded.edits[0]?.content, '[Cat](https://v.example.com/video/x-a)');
});

Deno.test('readsEveryMessage goes by either of the two message-content flags', () => {
  const cases: readonly (readonly [number | undefined, boolean])[] = [
    [undefined, false],
    [0, false],
    // Presence and members, the other two privileged ones.
    [(1 << 13) | (1 << 15), false],
    [1 << 18, true],
    [1 << 19, true],
    [(1 << 19) | (1 << 23), true],
  ];
  for (const [flags, expected] of cases) assertEquals(readsEveryMessage(flags), expected);
});

Deno.test('createRetries: a request is kept under an id and handed back once', () => {
  const ids = ['a', 'b', 'c'];
  const retries = createRetries(2, () => ids.shift() ?? 'none');
  const request = (url: string): DlRequest => ({ url, mode: 'link', speed: 1 });

  assertEquals(retries.keep(request('https://x.com/1')), 'a');
  assertEquals(retries.take('a'), request('https://x.com/1'));
  // The button is spent with the press.
  assertEquals(retries.take('a'), undefined);
  assertEquals(retries.take('never kept'), undefined);
});

Deno.test('createRetries: the oldest make way once there are too many', () => {
  const ids = ['a', 'b', 'c'];
  const retries = createRetries(2, () => ids.shift() ?? 'none');
  for (const url of ['https://x.com/1', 'https://x.com/2', 'https://x.com/3']) {
    retries.keep({ url, mode: 'link', speed: 1 });
  }

  assertEquals(retries.take('a'), undefined);
  assertEquals(retries.take('b')?.url, 'https://x.com/2');
  assertEquals(retries.take('c')?.url, 'https://x.com/3');
});

Deno.test('retryButton and retryIdOf: a button carries an id, and only such a button gives one back', () => {
  assertEquals(buttonOf({ components: retryButton('abc') }), 'abc');
  assertEquals(retryIdOf('retry:abc'), 'abc');
  assertEquals(retryIdOf('something else'), undefined);
  assertEquals(retryIdOf(undefined), undefined);
  // Discord takes 100 characters, and an id is a UUID.
  const [row] = retryButton(crypto.randomUUID());
  assert(JSON.stringify(row).includes('Try again'));
  assert(`retry:${crypto.randomUUID()}`.length <= 100);
});

Deno.test('replacing: names what an edit would otherwise leave of the message before', () => {
  // A file: the text, the button and the switched-off embeds of the failure all have to go.
  assertEquals(replacing({ files: [] }), { files: [], content: '', components: [], flags: 0 });
  // A failure: what it says and carries stays as it is.
  const failed = { content: 'Failed', flags: 4, components: retryButton('abc') };
  assertEquals(replacing(failed), failed);
  // A link: `flags: undefined` must not survive as "leave the flags alone".
  assertEquals(replacing({ content: '[Cat](https://v.example.com)', flags: undefined }).flags, 0);
});

Deno.test('answerDl: a failure is answered with a button, and pressing it does the same again', async () => {
  const recorded = fresh();
  let tries = 0;
  const media: Media = {
    ...fakeMedia(1),
    probe: () => {
      tries += 1;
      return tries === 1
        ? Promise.reject(new Error('x.com did not answer'))
        : Promise.resolve(INFO);
    },
  };
  const all = deps(recorded, media);
  const asked: number[] = [];
  const watching: Media = {
    ...media,
    video: (info, dir, budget, speed) => {
      asked.push(speed);
      return media.video(info, dir, budget, speed);
    },
  };

  await answerDl(
    { ...all, media: watching },
    fakeResponder(recorded),
    dl('https://x.com/a', 'file', 2),
  );
  const id = buttonOf(recorded.edits[0]);
  assert(id !== undefined, 'the failure carries a button');
  assertStringIncludes(recorded.edits[0]?.content ?? '', 'x.com did not answer');

  await answerRetry({ ...all, media: watching }, fakeResponder(recorded), id);
  assertEquals(recorded.calls, ['defer', 'edit', 'defer', 'edit']);
  // The same request: the mode and the speed asked for the first time.
  assertEquals(asked, [2]);
  assertEquals(recorded.edits[1]?.files?.length, 1);
  assertEquals(buttonOf(recorded.edits[1]), undefined);
  assertEquals(recorded.errors.length, 1);
});

Deno.test('answerRetry: a second failure is answered with a new button', async () => {
  const recorded = fresh();
  const all = deps(recorded, fakeMedia(1));

  await answerDl(all, fakeResponder(recorded), dl('https://x.com/a', 'gif'));
  const first = buttonOf(recorded.edits[0]);
  assert(first !== undefined);
  await answerRetry(all, fakeResponder(recorded), first);
  const second = buttonOf(recorded.edits[1]);

  assert(second !== undefined && second !== first);
  assertStringIncludes(recorded.edits[1]?.content ?? '', 'no gif for you');
  assertEquals(all.retries.take(first), undefined);
  assertEquals(all.retries.take(second)?.mode, 'gif');
});

Deno.test('answerRetry: a button that is spent or forgotten says so privately, and nothing is done', async () => {
  const recorded = fresh();
  const media: Media = { ...fakeMedia(1), probe: () => Promise.reject(new Error('must not run')) };

  await answerRetry(deps(recorded, media), fakeResponder(recorded), 'kept before a restart');
  assertEquals(recorded.calls, [`private: ${SPENT_BUTTON}`]);
  assertEquals(recorded.errors, []);
});

Deno.test('answerDl: a file Discord refuses for its size gets no button, since it would be refused again', async () => {
  const recorded = fresh();
  const tooLarge = new Error('Request Entity Too Large', { cause: { status: 413 } });
  await answerDl(
    deps(recorded, fakeMedia(1)),
    fakeResponder(recorded, (data) => data.files ? tooLarge : undefined),
    dl('https://x.com/a', 'file'),
  );
  assertEquals(buttonOf(recorded.edits.at(-1)), undefined);
  assertEquals(recorded.edits.at(-1)?.content, tooLargeReply(false));
});
