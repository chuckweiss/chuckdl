/** Cloudflare R2 as a `Store`, through its S3 API. */

import { AwsClient } from 'aws4fetch';
import { MINUTE, SECOND, span } from './format.ts';
import type { ShareConfig, Store, Upload } from './types.ts';

/** Enough of an error response to explain it, without dumping a whole HTML page into the log. */
const ERROR_BODY_LIMIT = 500;

/** How long each kind of request may take, in milliseconds. */
export type R2Timeouts = Readonly<{ head: number; put: number }>;

/**
 * Deno's fetch has no deadline of its own, and a connection that stalls (the PC slept, the
 * network changed) would otherwise leave the upload, and everyone waiting on it, hanging.
 */
const TIMEOUTS: R2Timeouts = { head: 30 * SECOND, put: 15 * MINUTE };

/** A key as a URL path: each segment escaped, the slashes between them kept. */
const keyPath = (key: string): string => key.split('/').map(encodeURIComponent).join('/');

/**
 * Read whole on purpose: given a stream, Deno's fetch drops the declared Content-Length and
 * sends chunked transfer encoding, which PutObject rejects. Nothing stored is over 500 MiB,
 * which fits in memory; anything bigger would want a multipart upload instead.
 */
const bodyOf = async (upload: Upload): Promise<Uint8Array<ArrayBuffer>> =>
  'path' in upload ? await Deno.readFile(upload.path) : new TextEncoder().encode(upload.text);

export const createR2Store = (
  config: ShareConfig,
  fetch: typeof globalThis.fetch = globalThis.fetch,
  timeouts: R2Timeouts = TIMEOUTS,
): Store => {
  const { accountId, accessKeyId, secretAccessKey, bucket } = config.r2;
  const signer = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' });
  const bucketUrl = `https://${accountId}.r2.cloudflarestorage.com/${encodeURIComponent(bucket)}`;

  // Only aws4fetch's signing is used; its own fetch would retry and bypass the injected one.
  const send = async (
    method: 'HEAD' | 'PUT',
    key: string,
    timeoutMs: number,
    init: RequestInit = {},
  ): Promise<Response> => {
    const signal = AbortSignal.timeout(timeoutMs);
    const url = `${bucketUrl}/${keyPath(key)}`;
    try {
      return await fetch(await signer.sign(url, { ...init, method, signal }));
    } catch (cause) {
      if (!signal.aborted) throw cause;
      throw new Error(`R2 ${method} ${key} timed out after ${span(timeoutMs)}`, { cause });
    }
  };

  const failure = async (method: string, key: string, response: Response): Promise<Error> => {
    const body = (await response.text().catch(() => '')).trim().slice(0, ERROR_BODY_LIMIT);
    return new Error(
      `R2 ${method} ${key} failed with ${response.status}${body ? `: ${body}` : ''}`,
    );
  };

  const has = async (key: string): Promise<boolean> => {
    const response = await send('HEAD', key, timeouts.head);
    if (response.status === 404) return false;
    if (response.ok) return true;
    throw await failure('HEAD', key, response);
  };

  const put = async (key: string, upload: Upload): Promise<void> => {
    const body = await bodyOf(upload);
    const response = await send('PUT', key, timeouts.put, {
      // R2 serves an object as the type it was stored with. A page stored as anything but
      // text/html is offered as a download, and Discord then shows a plain link.
      headers: { 'Content-Type': upload.contentType, 'Content-Length': String(body.byteLength) },
      body,
    });
    if (!response.ok) throw await failure('PUT', key, response);
    await response.body?.cancel();
  };

  const origin = config.videoOrigin.replace(/\/+$/, '');
  const url = (key: string): string => `${origin}/${keyPath(key)}`;

  return { has, put, url };
};
