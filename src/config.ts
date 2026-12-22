/** Validated configuration, read from an environment record. */

import type { ChatConfig, Codec, Config, ShareConfig } from './types.ts';

export type Env = Readonly<Record<string, string | undefined>>;

const CODECS: readonly Codec[] = ['h264', 'h265'];

/** Link sharing is all-or-nothing: these are set together, or not at all. */
const SHARE_VARIABLES = [
  'VIDEO_ORIGIN',
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
] as const;

const DEFAULTS = {
  codec: 'h265',
  logFile: 'chuckdl.log',
  /** A gigabyte under the 10 GB that R2 stores for free. */
  limitGb: 9,
  /** The model that answers mentions. */
  model: 'claude-sonnet-5-6',
} as const;

/** Gigabytes as Cloudflare counts them. */
const GIGABYTE = 1_000_000_000;

/** Problems found so far. Parsers append to it and fall back, so one pass finds them all. */
type Problems = string[];

/** The value of `name`, with blank and whitespace-only values counting as unset. */
const read = (env: Env, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value ? value : undefined;
};

const isCodec = (value: string): value is Codec => (CODECS as readonly string[]).includes(value);

const parseCodec = (env: Env, problems: Problems): Codec => {
  const text = read(env, 'VIDEO_CODEC')?.toLowerCase() ?? DEFAULTS.codec;
  if (isCodec(text)) return text;
  problems.push(`VIDEO_CODEC must be one of ${CODECS.join(', ')}, got "${text}"`);
  return DEFAULTS.codec;
};

/** Any https origin (a custom domain or an `r2.dev` URL), kept without a trailing slash. */
const parseVideoOrigin = (text: string, problems: Problems): string | undefined => {
  const url = URL.parse(text);
  const bare = url !== null && url.protocol === 'https:' && url.pathname === '/' &&
    !url.search && !url.hash && !url.username && !url.password;
  if (bare) return url.origin;
  problems.push(
    `VIDEO_ORIGIN must be a bare https origin such as https://v.example.com, got "${text}"`,
  );
  return undefined;
};

/**
 * How much the bucket may hold. At least a gigabyte, so that the largest video the bot stores
 * (500 MiB) always fits once older ones have made way.
 */
const parseLimit = (env: Env, problems: Problems): number => {
  const text = read(env, 'R2_LIMIT_GB');
  const gigabytes = text === undefined ? DEFAULTS.limitGb : Number(text);
  if (Number.isFinite(gigabytes) && gigabytes >= 1) return Math.floor(gigabytes * GIGABYTE);
  problems.push(`R2_LIMIT_GB must be a number of gigabytes, 1 or more, got "${text}"`);
  return DEFAULTS.limitGb * GIGABYTE;
};

/** Undefined when sharing is off, or when it is half set up (which is then a problem). */
const parseShare = (env: Env, problems: Problems): ShareConfig | undefined => {
  const missing = SHARE_VARIABLES.filter((name) => read(env, name) === undefined);
  if (missing.length === SHARE_VARIABLES.length) return undefined;
  if (missing.length > 0) {
    problems.push(
      `Link sharing needs all of ${SHARE_VARIABLES.join(', ')}; missing ${missing.join(', ')}`,
    );
  }

  const originText = read(env, 'VIDEO_ORIGIN');
  const videoOrigin = originText === undefined ? undefined : parseVideoOrigin(originText, problems);
  const accountId = read(env, 'R2_ACCOUNT_ID');
  const accessKeyId = read(env, 'R2_ACCESS_KEY_ID');
  const secretAccessKey = read(env, 'R2_SECRET_ACCESS_KEY');
  const bucket = read(env, 'R2_BUCKET');
  const limitBytes = parseLimit(env, problems);

  if (
    videoOrigin === undefined || accountId === undefined || accessKeyId === undefined ||
    secretAccessKey === undefined || bucket === undefined
  ) return undefined;

  return { videoOrigin, r2: { accountId, accessKeyId, secretAccessKey, bucket }, limitBytes };
};

/**
 * Undefined when there is no key, and mentions are then not answered. The model is not checked
 * against the ones there are: a new one must not need a new release of the bot.
 */
const parseChat = (env: Env): ChatConfig | undefined => {
  const apiKey = read(env, 'ANTHROPIC_API_KEY');
  if (apiKey === undefined) return undefined;
  return { apiKey, model: read(env, 'CLAUDE_MODEL') ?? DEFAULTS.model };
};

/**
 * Pure. Turns an environment record into a validated Config, or throws ONE Error listing
 * every problem. Messages name variables but never repeat the values of secret ones.
 */
export const loadConfig = (env: Env): Config => {
  const problems: Problems = [];

  const discordToken = read(env, 'DISCORD_TOKEN');
  if (discordToken === undefined) problems.push('DISCORD_TOKEN is required');

  const media = { codec: parseCodec(env, problems) };
  const share = parseShare(env, problems);

  if (discordToken === undefined || problems.length > 0) {
    throw new Error(`Invalid configuration:\n${problems.map((line) => `- ${line}`).join('\n')}`);
  }

  const cookiesFromBrowser = read(env, 'BROWSER_PROFILE');
  // Neither adapter is checked against the adapters there are: one that is down now may be
  // up for the next torrent or download, and until then those are refused, which is what
  // naming it asks for.
  const adapter = read(env, 'DOWNLOAD_ADAPTER');
  const torrentAdapter = read(env, 'TORRENT_ADAPTER');
  const chat = parseChat(env);
  return {
    discordToken,
    media: {
      ...media,
      ...(cookiesFromBrowser === undefined ? {} : { cookiesFromBrowser }),
      ...(adapter === undefined ? {} : { adapter }),
    },
    ...(share === undefined ? {} : { share }),
    ...(chat === undefined ? {} : { chat }),
    ...(torrentAdapter === undefined ? {} : { torrentAdapter }),
  };
};

/**
 * Where log lines are appended. Separate from `loadConfig` because the logger has to exist
 * before the rest of the configuration is read: it is where a bad configuration is reported.
 */
export const logFilePath = (env: Env): string => read(env, 'LOG_FILE') ?? DEFAULTS.logFile;
