import { assertEquals, assertStringIncludes, assertThrows } from '@std/assert';
import { type Env, loadConfig, logFilePath } from './config.ts';

const TOKEN = 'token-zz9plural-1';

const R2: Env = {
  VIDEO_ORIGIN: 'https://v.example.com',
  R2_ACCOUNT_ID: 'account',
  R2_ACCESS_KEY_ID: 'access-zz9plural-3',
  R2_SECRET_ACCESS_KEY: 'secret-zz9plural-4',
  R2_BUCKET: 'videos',
};

const R2_CONFIG = {
  videoOrigin: 'https://v.example.com',
  r2: {
    accountId: 'account',
    accessKeyId: 'access-zz9plural-3',
    secretAccessKey: 'secret-zz9plural-4',
    bucket: 'videos',
  },
};

/** The message `loadConfig` throws for `env`. */
const problemsWith = (env: Env): string => assertThrows(() => loadConfig(env), Error).message;

Deno.test('defaults: only a token gives an upload-only bot', () => {
  assertEquals(loadConfig({ DISCORD_TOKEN: TOKEN }), {
    discordToken: TOKEN,
    media: { codec: 'h265', quality: 'low' },
  });
});

Deno.test('the log file is known without a valid configuration', () => {
  assertEquals(logFilePath({}), 'chuckdl.log');
  assertEquals(logFilePath({ LOG_FILE: ' ' }), 'chuckdl.log');
  assertEquals(logFilePath({ LOG_FILE: 'C:\\logs\\bot.log' }), 'C:\\logs\\bot.log');
});

Deno.test('blank and whitespace-only values count as unset', () => {
  const config = loadConfig({
    DISCORD_TOKEN: ` ${TOKEN} `,
    VIDEO_CODEC: '',
    LOG_FILE: '',
    BROWSER_PROFILE: ' ',
    LINK_KEY: '',
    R2_BUCKET: ' ',
  });
  assertEquals(config, {
    discordToken: TOKEN,
    media: { codec: 'h265', quality: 'low' },
  });
});

Deno.test('every variable is read', () => {
  const config = loadConfig({
    DISCORD_TOKEN: TOKEN,
    BROWSER_PROFILE: 'firefox',
    VIDEO_CODEC: 'H264',
    LOG_FILE: 'C:\\logs\\bot.log',
    ...R2,
    VIDEO_ORIGIN: 'https://pub-123.r2.dev/',
    LINK_KEY: 'key-zz9plural-2',
    PORT: '9000',
  });
  assertEquals(config, {
    discordToken: TOKEN,
    media: { codec: 'h264', quality: 'low', cookiesFromBrowser: 'firefox' },
    share: {
      ...R2_CONFIG,
      videoOrigin: 'https://pub-123.r2.dev',
      pages: { key: 'key-zz9plural-2', port: 9000 },
    },
  });
});

Deno.test('R2 alone shares links without the page server', () => {
  assertEquals(loadConfig({ DISCORD_TOKEN: TOKEN, ...R2, PORT: '9000' }).share, R2_CONFIG);
});

Deno.test('the page server port defaults to 8787', () => {
  const { share } = loadConfig({ DISCORD_TOKEN: TOKEN, ...R2, LINK_KEY: 'k' });
  assertEquals(share?.pages, { key: 'k', port: 8787 });
});

Deno.test('PORT without LINK_KEY is ignored, even when invalid', () => {
  assertEquals(loadConfig({ DISCORD_TOKEN: TOKEN, PORT: 'nope' }).share, undefined);
  assertEquals(loadConfig({ DISCORD_TOKEN: TOKEN, ...R2, PORT: 'nope' }).share, R2_CONFIG);
});

Deno.test('validation errors', async (t) => {
  const cases: readonly [string, Env, string][] = [
    ['missing token', { DISCORD_TOKEN: undefined }, 'DISCORD_TOKEN is required'],
    ['unknown codec', { VIDEO_CODEC: 'av1' }, 'VIDEO_CODEC must be one of h264, h265, got "av1"'],
    ['port zero', { ...R2, LINK_KEY: 'k', PORT: '0' }, 'PORT must be a whole number from 1'],
    ['port too big', { ...R2, LINK_KEY: 'k', PORT: '65536' }, 'PORT must be a whole number'],
    ['fractional port', { ...R2, LINK_KEY: 'k', PORT: '80.5' }, 'PORT must be a whole number'],
    ['http origin', { ...R2, VIDEO_ORIGIN: 'http://v.example.com' }, 'VIDEO_ORIGIN must be'],
    ['origin with path', { ...R2, VIDEO_ORIGIN: 'https://v.example.com/x' }, 'VIDEO_ORIGIN'],
    ['origin with query', { ...R2, VIDEO_ORIGIN: 'https://v.example.com?a' }, 'VIDEO_ORIGIN'],
    ['not a url', { ...R2, VIDEO_ORIGIN: 'v.example.com' }, 'VIDEO_ORIGIN must be'],
    ['key with a slash', { ...R2, LINK_KEY: 'a/b' }, 'LINK_KEY may only contain'],
    ['key without R2', { LINK_KEY: 'k' }, 'LINK_KEY needs link sharing'],
  ];
  for (const [name, env, expected] of cases) {
    await t.step(name, () => {
      assertStringIncludes(problemsWith({ DISCORD_TOKEN: TOKEN, ...env }), expected);
    });
  }
});

Deno.test('R2 sharing is all-or-nothing', async (t) => {
  await t.step('one variable set names the other four', () => {
    const message = problemsWith({ DISCORD_TOKEN: TOKEN, R2_BUCKET: 'videos' });
    assertStringIncludes(
      message,
      'missing VIDEO_ORIGIN, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY',
    );
  });
  await t.step('each variable is required on its own', () => {
    for (const name of Object.keys(R2)) {
      const message = problemsWith({ DISCORD_TOKEN: TOKEN, ...R2, [name]: undefined });
      assertStringIncludes(message, `missing ${name}`);
    }
  });
});

Deno.test('all problems are reported at once', () => {
  const message = problemsWith({
    VIDEO_CODEC: 'vp9',
    LINK_KEY: 'k',
    PORT: 'y',
    VIDEO_ORIGIN: 'ftp://nope',
  });
  for (const name of ['DISCORD_TOKEN', 'VIDEO_CODEC', 'PORT', 'VIDEO_ORIGIN', 'R2_BUCKET']) {
    assertStringIncludes(message, name);
  }
  assertEquals(message.split('\n').filter((line) => line.startsWith('- ')).length, 5);
});

Deno.test('messages never contain secret values', () => {
  const message = problemsWith({
    DISCORD_TOKEN: TOKEN,
    ...R2,
    LINK_KEY: 'bad/key-zz9plural-5',
    R2_BUCKET: undefined,
    PORT: 'nope',
  });
  assertEquals(message.includes('zz9plural'), false, message);
});
