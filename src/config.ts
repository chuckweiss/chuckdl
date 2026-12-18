/** Validated configuration, read from an environment record. */

import type { Codec, Config, PagesConfig, ShareConfig } from './types.ts';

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
  port: 8787,
} as const;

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

const parsePort = (env: Env, problems: Problems): number => {
  const text = read(env, 'PORT');
  if (text === undefined) return DEFAULTS.port;
  const value = /^\d+$/.test(text) ? Number(text) : 0;
  if (value >= 1 && value <= 65535) return value;
  problems.push(`PORT must be a whole number from 1 to 65535, got "${text}"`);
  return DEFAULTS.port;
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

/** The key is the first path segment of every page URL, so it must survive routing untouched. */
const parsePages = (env: Env, problems: Problems): PagesConfig | undefined => {
  const key = read(env, 'LINK_KEY');
  if (key === undefined) return undefined;
  const port = parsePort(env, problems);
  if (/^[A-Za-z0-9_-]+$/.test(key)) return { key, port };
  problems.push(`LINK_KEY may only contain letters, digits, '-' and '_'`);
  return undefined;
};

/** Undefined when sharing is off, or when it is half set up (which is then a problem). */
const parseShare = (env: Env, problems: Problems): ShareConfig | undefined => {
  const missing = SHARE_VARIABLES.filter((name) => read(env, name) === undefined);
  const pages = parsePages(env, problems);

  if (missing.length === SHARE_VARIABLES.length) {
    if (read(env, 'LINK_KEY') !== undefined) {
      problems.push(`LINK_KEY needs link sharing; also set ${SHARE_VARIABLES.join(', ')}`);
    }
    return undefined;
  }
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

  if (
    videoOrigin === undefined || accountId === undefined || accessKeyId === undefined ||
    secretAccessKey === undefined || bucket === undefined
  ) return undefined;

  const r2 = { accountId, accessKeyId, secretAccessKey, bucket };
  return pages === undefined ? { videoOrigin, r2 } : { videoOrigin, r2, pages };
};

/**
 * Pure. Turns an environment record into a validated Config, or throws ONE Error listing
 * every problem. Messages name variables but never repeat the values of secret ones.
 */
export const loadConfig = (env: Env): Config => {
  const problems: Problems = [];

  const discordToken = read(env, 'DISCORD_TOKEN');
  if (discordToken === undefined) problems.push('DISCORD_TOKEN is required');

  const media = { codec: parseCodec(env, problems), quality: 'low' } as const;
  const share = parseShare(env, problems);

  if (discordToken === undefined || problems.length > 0) {
    throw new Error(`Invalid configuration:\n${problems.map((line) => `- ${line}`).join('\n')}`);
  }

  const cookiesFromBrowser = read(env, 'BROWSER_PROFILE');
  return {
    discordToken,
    media: cookiesFromBrowser === undefined ? media : { ...media, cookiesFromBrowser },
    ...(share === undefined ? {} : { share }),
  };
};

/**
 * Where log lines are appended. Separate from `loadConfig` because the logger has to exist
 * before the rest of the configuration is read: it is where a bad configuration is reported.
 */
export const logFilePath = (env: Env): string => read(env, 'LOG_FILE') ?? DEFAULTS.logFile;
