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
  // A gigabyte under R2's free 10 GB, unless R2_LIMIT_GB says otherwise.
  limitBytes: 9_000_000_000,
};

/** The message `loadConfig` throws for `env`. */
const problemsWith = (env: Env): string => assertThrows(() => loadConfig(env), Error).message;

Deno.test('defaults: only a token gives an upload-only bot', () => {
  assertEquals(loadConfig({ DISCORD_TOKEN: TOKEN }), {
    discordToken: TOKEN,
    media: { codec: 'h265' },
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
    DOWNLOAD_ADAPTER: ' ',
    TORRENT_ADAPTER: ' ',
    ANTHROPIC_API_KEY: ' ',
    // A model without a key is not a chat.
    CLAUDE_MODEL: 'claude-haiku-5-5',
    R2_BUCKET: ' ',
  });
  assertEquals(config, {
    discordToken: TOKEN,
    media: { codec: 'h265' },
  });
});

Deno.test('every variable is read', () => {
  const config = loadConfig({
    DISCORD_TOKEN: TOKEN,
    BROWSER_PROFILE: 'firefox',
    VIDEO_CODEC: 'H264',
    LOG_FILE: 'C:\\logs\\bot.log',
    // Names as Windows spells them, spaces and all.
    DOWNLOAD_ADAPTER: ' Ethernet 11 ',
    TORRENT_ADAPTER: ' Wi-Fi 4 ',
    ANTHROPIC_API_KEY: ' key ',
    CLAUDE_MODEL: 'claude-haiku-5-5',
    ...R2,
    VIDEO_ORIGIN: 'https://pub-123.r2.dev/',
  });
  assertEquals(config, {
    discordToken: TOKEN,
    media: { codec: 'h264', cookiesFromBrowser: 'firefox', adapter: 'Ethernet 11' },
    share: { ...R2_CONFIG, videoOrigin: 'https://pub-123.r2.dev' },
    chat: { apiKey: 'key', model: 'claude-haiku-5-5' },
    torrentAdapter: 'Wi-Fi 4',
  });
});

Deno.test('a key alone turns the chat on, with the model it has by default', () => {
  assertEquals(loadConfig({ DISCORD_TOKEN: TOKEN, ANTHROPIC_API_KEY: 'key' }).chat, {
    apiKey: 'key',
    model: 'claude-sonnet-5-6',
  });
});

Deno.test('the five R2 settings are all that link sharing needs', () => {
  assertEquals(loadConfig({ DISCORD_TOKEN: TOKEN, ...R2 }).share, R2_CONFIG);
});

Deno.test('R2_LIMIT_GB sets how much the bucket may hold, in decimal gigabytes', () => {
  const limit = (text: string): number | undefined =>
    loadConfig({ DISCORD_TOKEN: TOKEN, ...R2, R2_LIMIT_GB: text }).share?.limitBytes;
  assertEquals(limit('50'), 50_000_000_000);
  assertEquals(limit(' 1 '), 1_000_000_000);
  assertEquals(limit('2.5'), 2_500_000_000);
  assertEquals(limit(''), 9_000_000_000);

  // Under a gigabyte, the largest video could not be stored at all.
  for (const text of ['0', '0.5', '-3', 'lots', 'Infinity']) {
    assertStringIncludes(
      problemsWith({ DISCORD_TOKEN: TOKEN, ...R2, R2_LIMIT_GB: text }),
      `R2_LIMIT_GB must be a number of gigabytes, 1 or more, got "${text}"`,
    );
  }
  // Without link sharing there is no bucket for it to be about.
  assertEquals(loadConfig({ DISCORD_TOKEN: TOKEN, R2_LIMIT_GB: '50' }).share, undefined);
});

Deno.test('settings of the link server that no longer exists are ignored', () => {
  const env = { DISCORD_TOKEN: TOKEN, LINK_KEY: 'a/b', PORT: 'nope' };
  assertEquals(loadConfig(env).share, undefined);
  assertEquals(loadConfig({ ...env, ...R2 }).share, R2_CONFIG);
});

Deno.test('validation errors', async (t) => {
  const cases: readonly [string, Env, string][] = [
    ['missing token', { DISCORD_TOKEN: undefined }, 'DISCORD_TOKEN is required'],
    ['unknown codec', { VIDEO_CODEC: 'av1' }, 'VIDEO_CODEC must be one of h264, h265, got "av1"'],
    ['http origin', { ...R2, VIDEO_ORIGIN: 'http://v.example.com' }, 'VIDEO_ORIGIN must be'],
    ['origin with path', { ...R2, VIDEO_ORIGIN: 'https://v.example.com/x' }, 'VIDEO_ORIGIN'],
    ['origin with query', { ...R2, VIDEO_ORIGIN: 'https://v.example.com?a' }, 'VIDEO_ORIGIN'],
    ['not a url', { ...R2, VIDEO_ORIGIN: 'v.example.com' }, 'VIDEO_ORIGIN must be'],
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
    VIDEO_ORIGIN: 'ftp://nope',
  });
  for (const name of ['DISCORD_TOKEN', 'VIDEO_CODEC', 'VIDEO_ORIGIN', 'R2_BUCKET']) {
    assertStringIncludes(message, name);
  }
  assertEquals(message.split('\n').filter((line) => line.startsWith('- ')).length, 4);
});

Deno.test('messages never contain secret values', () => {
  const message = problemsWith({
    DISCORD_TOKEN: TOKEN,
    ...R2,
    R2_BUCKET: undefined,
  });
  assertEquals(message.includes('zz9plural'), false, message);
});
