/**
 * The link server: `https://<host>/<key>/<source-url>`.
 *
 * Discord's crawler gets Open Graph HTML pointing at the video in storage; people get
 * redirected to the video once it is there, and a self-refreshing page until then.
 */

import { timingSafeEqual } from '@std/crypto/timing-safe-equal';
import { userMessage } from './format.ts';
import { parseHttpUrl } from './narrow.ts';
import { embedPage, errorPage, processingPage } from './pages.ts';
import type { Logger, Share, VideoInfo } from './types.ts';

/** Query parameter reserved for busting Discord's preview cache; never part of the source. */
const CACHE_BUSTER = '_';

const encoder = new TextEncoder();

const sameSecret = (given: string, key: string): boolean => {
  const a = encoder.encode(given);
  const b = encoder.encode(key);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
};

const decode = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
};

/** A source pasted already percent-encoded, e.g. `https%3A%2F%2Fyoutu.be%2Fabc`. */
const ENCODED_SCHEME = /^[a-z][a-z0-9+.-]*%3a/i;
/** `http:` or `https:` with however many slashes a proxy left of the two. */
const HTTP_SCHEME = /^(https?):\/*/i;
/** Any other scheme. A colon followed by a digit is a port, as in `example.com:8080`. */
const OTHER_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d)/i;

const withScheme = (source: string): string | undefined => {
  const http = HTTP_SCHEME.exec(source);
  if (http) return `${http[1]?.toLowerCase()}://${source.slice(http[0].length)}`;
  if (OTHER_SCHEME.test(source)) return undefined;
  return `https://${source}`;
};

/** Appends the request's query, which belongs to the source URL rather than to us. */
const withQuery = (source: string, search: string): string => {
  if (!search) return source;
  return source.includes('?') ? `${source}&${search.slice(1)}` : `${source}${search}`;
};

/** Drops the cache-buster parameter and leaves every other one byte for byte as it was. */
const withoutCacheBuster = (search: string): string => {
  const kept = search.slice(1).split('&').filter((part) => {
    const name = part.split('=', 1)[0] ?? '';
    return part !== '' && (decode(name.replaceAll('+', ' ')) ?? name) !== CACHE_BUSTER;
  });
  return kept.length ? `?${kept.join('&')}` : '';
};

/** Pure. The source URL addressed by a request, or undefined when the key is wrong or there is no usable URL. */
export const parseSource = (url: URL, key: string): string | undefined => {
  const path = url.pathname.slice(1);
  const slash = path.indexOf('/');
  if (slash < 0) return undefined;
  if (!sameSecret(decode(path.slice(0, slash)) ?? '', key)) return undefined;

  const rest = path.slice(slash + 1);
  const raw = ENCODED_SCHEME.test(rest) ? decode(rest) : rest;
  if (!raw) return undefined;
  const absolute = withScheme(raw);
  if (!absolute) return undefined;

  const href = parseHttpUrl(withQuery(absolute, url.search));
  if (href === undefined) return undefined;
  const source = new URL(href);
  source.search = withoutCacheBuster(source.search);
  return source.href;
};

export const isCrawler = (userAgent: string | null): boolean =>
  userAgent?.includes('Discordbot') ?? false;

export type PageHandlerDeps = Readonly<{
  share: Share;
  /** Secret first path segment. */
  key: string;
  log: Logger;
  /**
   * How long the crawler is kept waiting, counted from when the request arrived. Discord gives a
   * whole preview 10 s, its own fetches of the thumbnail and the video included. Default 5000.
   */
  crawlerWaitMs?: number;
  /** How long a person is kept waiting before the processing page. Default 1500. */
  browserWaitMs?: number;
}>;

type Who = 'crawler' | 'browser';

/** How far a promise got by a deadline. */
type Settled<T> = Readonly<
  { state: 'done'; value: T } | { state: 'failed'; error: unknown } | { state: 'pending' }
>;

/** What to answer, before it becomes a `Response`. */
type Answer = Readonly<{
  status: number;
  /** For the log line. */
  outcome: string;
  html?: string;
  text?: string;
  headers?: Readonly<Record<string, string>>;
}>;

const REFRESH_SECONDS = 3;
const ALLOWED_METHODS = ['GET', 'HEAD'];

const settleWithin = <T>(promise: Promise<T>, ms: number): Promise<Settled<T>> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => resolve({ state: 'pending' }), Math.max(0, ms));
  });
  const settled = promise.then(
    (value): Settled<T> => ({ state: 'done', value }),
    (error): Settled<T> => ({ state: 'failed', error }),
  );
  return Promise.race([settled, timeout]).finally(() => clearTimeout(timer));
};

/** The one line of an error a page has room for: yt-dlp and ffmpeg put the reason last. */
const reason = (error: unknown): string => {
  const lines = userMessage(error).split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 300);
};

const processing = (info: Pick<VideoInfo, 'title'>, outcome: string): Answer => ({
  status: 503,
  outcome,
  html: processingPage(info, REFRESH_SECONDS),
  headers: { 'Retry-After': String(REFRESH_SECONDS) },
});

const failed = (error: unknown, outcome: string): Answer => ({
  status: 502,
  outcome: `${outcome}: ${reason(error)}`,
  html: errorPage(`Could not get this video. ${reason(error)}`),
});

const toResponse = (answer: Answer, method: string): Response => {
  const headers = new Headers({ 'Cache-Control': 'no-store', ...answer.headers });
  const body = answer.html ?? answer.text;
  if (answer.html !== undefined) headers.set('Content-Type', 'text/html; charset=utf-8');
  else if (answer.text !== undefined) headers.set('Content-Type', 'text/plain; charset=utf-8');
  return new Response(method === 'HEAD' ? null : body, { status: answer.status, headers });
};

export const createPageHandler = (
  deps: PageHandlerDeps,
): (request: Request) => Promise<Response> => {
  const { share, key, log, crawlerWaitMs = 5000, browserWaitMs = 1500 } = deps;

  const answer = async (who: Who, source: string, deadline: number): Promise<Answer> => {
    const remaining = () => deadline - performance.now();

    const probed = await settleWithin(share.probe(source), remaining());
    if (probed.state === 'pending') return processing({ title: source }, 'probe pending');
    if (probed.state === 'failed') return failed(probed.error, 'probe failed');
    const info = probed.value;

    // Bounded on purpose: the download carries on after we answer, and share logs its failure.
    const published = await settleWithin(share.publish(info), remaining());
    if (who === 'crawler') {
      // Still pending is fine: the declared dimensions may be enough for Discord to embed.
      return published.state === 'failed' ? failed(published.error, 'publish failed') : {
        status: 200,
        outcome: `embed, video ${published.state}`,
        html: embedPage(info, share.videoUrl(info)),
      };
    }
    switch (published.state) {
      case 'done':
        return { status: 302, outcome: 'redirect', headers: { Location: published.value } };
      case 'pending':
        return processing(info, 'publish pending');
      case 'failed':
        return failed(published.error, 'publish failed');
    }
  };

  const route = async (request: Request, who: Who, arrived: number): Promise<Answer> => {
    if (!ALLOWED_METHODS.includes(request.method)) {
      return {
        status: 405,
        outcome: request.method,
        text: 'Method not allowed',
        headers: { Allow: ALLOWED_METHODS.join(', ') },
      };
    }
    const source = parseSource(new URL(request.url), key);
    // The same bare 404 whether or not the key was right.
    if (!source) return { status: 404, outcome: 'not found', text: 'Not found' };
    const waitMs = who === 'crawler' ? crawlerWaitMs : browserWaitMs;
    const answered = await answer(who, source, arrived + waitMs);
    return { ...answered, outcome: `${source} ${answered.outcome}` };
  };

  return async (request) => {
    const arrived = performance.now();
    const who: Who = isCrawler(request.headers.get('user-agent')) ? 'crawler' : 'browser';
    const elapsed = () => `${Math.round(performance.now() - arrived)}ms`;
    try {
      const answered = await route(request, who, arrived);
      // Never the request URL: its first segment is the key.
      const line = `${who} ${answered.status} ${answered.outcome} ${elapsed()}`;
      if (answered.status === 502) log.warn(line);
      else log.info(line);
      return toResponse(answered, request.method);
    } catch (error) {
      log.error(`${who} 500 ${elapsed()}`, error);
      return toResponse({ status: 500, outcome: 'error', text: 'Internal error' }, request.method);
    }
  };
};
