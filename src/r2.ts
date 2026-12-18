/** Cloudflare R2 as a `Store`, through its S3 API. */

import { unescape } from '@std/html';
import { AwsClient } from 'aws4fetch';
import { MINUTE, SECOND, span } from './format.ts';
import type { ShareConfig, Store, StoredObject, Upload } from './types.ts';

/** Enough of an error response to explain it, without dumping a whole HTML page into the log. */
const ERROR_BODY_LIMIT = 500;

/** How long a request may take, in milliseconds: an upload, and everything else. */
export type R2Timeouts = Readonly<{ quick: number; put: number }>;

/** What a request is about: its URL, and the name an error calls it by. */
type Target = Readonly<{ name: string; url: string }>;

/** One page of a listing, and where the next one starts when there is one. */
export type ListingPage = Readonly<{ objects: readonly StoredObject[]; next?: string }>;

/**
 * Deno's fetch has no deadline of its own, and a connection that stalls (the PC slept, the
 * network changed) would otherwise leave the upload, and everyone waiting on it, hanging.
 */
const TIMEOUTS: R2Timeouts = { quick: 30 * SECOND, put: 15 * MINUTE };

/** A key as a URL path: each segment escaped, the slashes between them kept. */
const keyPath = (key: string): string => key.split('/').map(encodeURIComponent).join('/');

/**
 * Read whole on purpose: given a stream, Deno's fetch drops the declared Content-Length and
 * sends chunked transfer encoding, which PutObject rejects. Nothing stored is over 500 MiB,
 * which fits in memory; anything bigger would want a multipart upload instead.
 */
const bodyOf = async (upload: Upload): Promise<Uint8Array<ArrayBuffer>> =>
  'path' in upload ? await Deno.readFile(upload.path) : new TextEncoder().encode(upload.text);

/** The text of the first `<name>` element in `xml`, with its character references resolved. */
const element = (xml: string, name: string): string | undefined => {
  const text = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
  return text === undefined ? undefined : unescape(text);
};

/**
 * Pure. Narrows the XML that ListObjectsV2 answers with. It is flat and regular, and keys
 * arrive escaped, so no `<` can be anything but a tag: patterns read it without a parser.
 * An entry that does not say what it is throws, because a size left out would be a size
 * the limit never sees.
 */
export const parseListing = (xml: string): ListingPage => {
  const objects = [...xml.matchAll(/<Contents>(.*?)<\/Contents>/gs)].map(([, entry = '']) => {
    const key = element(entry, 'Key');
    const bytes = Number(element(entry, 'Size') ?? NaN);
    const storedAt = Date.parse(element(entry, 'LastModified') ?? '');
    if (!key || !Number.isFinite(bytes) || !Number.isFinite(storedAt)) {
      throw new Error(`R2 listed an object without a key, a size or a date: ${entry}`);
    }
    return { key, bytes, storedAt };
  });
  const next = element(xml, 'NextContinuationToken');
  return next === undefined ? { objects } : { objects, next };
};

export const createR2Store = (
  config: ShareConfig,
  fetch: typeof globalThis.fetch = globalThis.fetch,
  timeouts: R2Timeouts = TIMEOUTS,
): Store => {
  const { accountId, accessKeyId, secretAccessKey, bucket } = config.r2;
  const signer = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' });
  const bucketUrl = `https://${accountId}.r2.cloudflarestorage.com/${encodeURIComponent(bucket)}`;

  const object = (key: string): Target => ({ name: key, url: `${bucketUrl}/${keyPath(key)}` });

  const listing = (from?: string): Target => ({
    name: 'listing',
    url: `${bucketUrl}?list-type=2${
      from === undefined ? '' : `&continuation-token=${encodeURIComponent(from)}`
    }`,
  });

  // Only aws4fetch's signing is used; its own fetch would retry and bypass the injected one.
  const send = async (
    method: 'HEAD' | 'PUT' | 'GET' | 'DELETE',
    { name, url }: Target,
    timeoutMs: number,
    init: RequestInit = {},
  ): Promise<Response> => {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      return await fetch(await signer.sign(url, { ...init, method, signal }));
    } catch (cause) {
      if (!signal.aborted) throw cause;
      throw new Error(`R2 ${method} ${name} timed out after ${span(timeoutMs)}`, { cause });
    }
  };

  const failure = async (method: string, name: string, response: Response): Promise<Error> => {
    const body = (await response.text().catch(() => '')).trim().slice(0, ERROR_BODY_LIMIT);
    return new Error(
      `R2 ${method} ${name} failed with ${response.status}${body ? `: ${body}` : ''}`,
    );
  };

  const has = async (key: string): Promise<boolean> => {
    const response = await send('HEAD', object(key), timeouts.quick);
    if (response.status === 404) return false;
    if (response.ok) return true;
    throw await failure('HEAD', key, response);
  };

  const put = async (key: string, upload: Upload): Promise<void> => {
    const body = await bodyOf(upload);
    const response = await send('PUT', object(key), timeouts.put, {
      // R2 serves an object as the type it was stored with. A page stored as anything but
      // text/html is offered as a download, and Discord then shows a plain link.
      headers: { 'Content-Type': upload.contentType, 'Content-Length': String(body.byteLength) },
      body,
    });
    if (!response.ok) throw await failure('PUT', key, response);
    await response.body?.cancel();
  };

  /** A listing comes a thousand objects at a time: this page, then the ones after it. */
  const list = async (from?: string): Promise<readonly StoredObject[]> => {
    const target = listing(from);
    const response = await send('GET', target, timeouts.quick);
    if (!response.ok) throw await failure('GET', target.name, response);
    const { objects, next } = parseListing(await response.text());
    return next === undefined ? objects : [...objects, ...await list(next)];
  };

  const remove = async (key: string): Promise<void> => {
    // S3 answers 204 whether or not the key was there.
    const response = await send('DELETE', object(key), timeouts.quick);
    if (!response.ok) throw await failure('DELETE', key, response);
    await response.body?.cancel();
  };

  const origin = config.videoOrigin.replace(/\/+$/, '');
  const url = (key: string): string => `${origin}/${keyPath(key)}`;

  return { has, put, list: () => list(), remove, url };
};
