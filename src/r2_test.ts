import { assert, assertEquals, assertMatch, assertRejects } from '@std/assert';
import { createR2Store } from './r2.ts';
import type { ShareConfig } from './types.ts';

const config: ShareConfig = {
  videoOrigin: 'https://v.example.com/',
  r2: {
    accountId: 'acct',
    accessKeyId: 'AKID',
    secretAccessKey: 'shhh',
    bucket: 'videos',
  },
};

/** A fetch that records what it is asked and answers `respond`. */
const recordingFetch = (respond: (request: Request) => Response) => {
  const requests: Request[] = [];
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    requests.push(request);
    return Promise.resolve(respond(request));
  };
  return { fetch: fetch as typeof globalThis.fetch, requests };
};

const withFile = async (bytes: Uint8Array, use: (path: string) => Promise<void>) => {
  const path = await Deno.makeTempFile({ prefix: 'chuckdl_test_' });
  try {
    await Deno.writeFile(path, bytes);
    await use(path);
  } finally {
    await Deno.remove(path);
  }
};

const assertSigned = (request: Request) => {
  const auth = request.headers.get('authorization') ?? '';
  assertMatch(auth, /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/auto\/s3\/aws4_request, /);
  assertMatch(auth, /SignedHeaders=[a-z0-9;-]*host[a-z0-9;-]*, Signature=[0-9a-f]{64}$/);
  assertEquals(request.headers.get('x-amz-content-sha256'), 'UNSIGNED-PAYLOAD');
};

Deno.test('r2: url is the public origin plus the key, its slashes kept', () => {
  const store = createR2Store(config, recordingFetch(() => new Response()).fetch);
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['youtube-abc.mp4', 'https://v.example.com/youtube-abc.mp4'],
    ['video/youtube-abc', 'https://v.example.com/video/youtube-abc'],
    ['video/youtube-abc.jpg', 'https://v.example.com/video/youtube-abc.jpg'],
    ['video/a b?#%.mp4', 'https://v.example.com/video/a%20b%3F%23%25.mp4'],
  ];
  for (const [key, expected] of cases) assertEquals(store.url(key), expected);
});

Deno.test('r2: a key with a folder reaches the bucket with its slash', async () => {
  const { fetch, requests } = recordingFetch(() => new Response(null, { status: 200 }));
  const store = createR2Store(config, fetch);

  await store.has('video/youtube-abc');
  await store.put('video/youtube-abc', { text: 'x', contentType: 'text/html; charset=utf-8' });
  assertEquals(requests.map(({ method, url }) => `${method} ${url}`), [
    'HEAD https://acct.r2.cloudflarestorage.com/videos/video/youtube-abc',
    'PUT https://acct.r2.cloudflarestorage.com/videos/video/youtube-abc',
  ]);
});

Deno.test('r2: put stores text as the type it is given', async () => {
  const { fetch, requests } = recordingFetch(() => new Response(null, { status: 200 }));
  const page = '<!doctype html><title>caf\u00e9</title>';

  await createR2Store(config, fetch).put('video/youtube-abc', {
    text: page,
    contentType: 'text/html; charset=utf-8',
  });

  const [request] = requests;
  assert(request);
  assertEquals(request.headers.get('content-type'), 'text/html; charset=utf-8');
  // Bytes, not characters: the accent takes two.
  assertEquals(request.headers.get('content-length'), String(page.length + 1));
  assertSigned(request);
  assertEquals(await request.text(), page);
});

Deno.test('r2: has sends a signed HEAD to the bucket endpoint', async () => {
  const { fetch, requests } = recordingFetch(() => new Response(null, { status: 200 }));
  const store = createR2Store(config, fetch);

  assertEquals(await store.has('youtube-abc.mp4'), true);
  const [request] = requests;
  assert(request);
  assertEquals(request.method, 'HEAD');
  assertEquals(request.url, 'https://acct.r2.cloudflarestorage.com/videos/youtube-abc.mp4');
  assertSigned(request);
});

Deno.test('r2: has maps statuses', async (t) => {
  const cases: ReadonlyArray<readonly [number, boolean | 'throws']> = [
    [200, true],
    [404, false],
    [403, 'throws'],
    [500, 'throws'],
  ];
  for (const [status, expected] of cases) {
    await t.step(`${status} -> ${expected}`, async () => {
      const body = status === 404 || status === 200 ? null : 'AccessDenied';
      const { fetch } = recordingFetch(() => new Response(body, { status }));
      const store = createR2Store(config, fetch);
      if (expected === 'throws') {
        await assertRejects(
          () => store.has('k.mp4'),
          Error,
          `failed with ${status}: AccessDenied`,
        );
      } else {
        assertEquals(await store.has('k.mp4'), expected);
      }
    });
  }
});

Deno.test('r2: put sends a signed PUT with the file, its type and its length', async () => {
  const bytes = new TextEncoder().encode('not really an mp4');
  const { fetch, requests } = recordingFetch(() => new Response(null, { status: 200 }));
  const store = createR2Store(config, fetch);

  await withFile(bytes, async (path) => {
    await store.put('youtube-abc.mp4', { path, contentType: 'video/mp4' });
  });

  const [request] = requests;
  assert(request);
  assertEquals(request.method, 'PUT');
  assertEquals(request.url, 'https://acct.r2.cloudflarestorage.com/videos/youtube-abc.mp4');
  assertEquals(request.headers.get('content-type'), 'video/mp4');
  assertEquals(request.headers.get('content-length'), String(bytes.byteLength));
  assertSigned(request);
  assertEquals(new Uint8Array(await request.arrayBuffer()), bytes);
});

Deno.test('r2: put throws with the status and body on failure', async () => {
  const { fetch } = recordingFetch(() => new Response('<Error>SlowDown</Error>', { status: 503 }));
  const store = createR2Store(config, fetch);
  await withFile(new Uint8Array(4), async (path) => {
    await assertRejects(
      () => store.put('k.mp4', { path, contentType: 'video/mp4' }),
      Error,
      'R2 PUT k.mp4 failed with 503: <Error>SlowDown</Error>',
    );
  });
});

Deno.test('r2: a request that never answers ends at its deadline', async () => {
  // What a stalled connection looks like to fetch: nothing, until the request's signal gives up.
  const stalled = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { signal } = new Request(input, init);
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  };
  const store = createR2Store(config, stalled, { head: 20, put: 40 });

  const head = await assertRejects(
    () => store.has('k.mp4'),
    Error,
    'R2 HEAD k.mp4 timed out after 0.02 s',
  );
  assert(head.cause instanceof DOMException);
  await withFile(new Uint8Array(4), async (path) => {
    await assertRejects(
      () => store.put('k.mp4', { path, contentType: 'video/mp4' }),
      Error,
      'R2 PUT k.mp4 timed out after 0.04 s',
    );
  });
});

Deno.test('r2: a failure that is not the deadline is passed on as it is', async () => {
  const offline = () => Promise.reject(new TypeError('fetch failed'));
  await assertRejects(() => createR2Store(config, offline).has('k.mp4'), TypeError, 'fetch failed');
});

Deno.test('r2: put goes out on the wire with Content-Length, not chunked', async () => {
  // S3 PutObject refuses chunked uploads without a declared length. Deno's fetch sends a
  // stream body chunked even when Content-Length is set, so put must hand it known-length bytes.
  const seen: Array<Readonly<{ length: string | null; encoding: string | null; size: number }>> =
    [];
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (req) => {
    const size = (await req.arrayBuffer()).byteLength;
    seen.push({
      length: req.headers.get('content-length'),
      encoding: req.headers.get('transfer-encoding'),
      size,
    });
    return new Response(null, { status: 200 });
  });
  // Send the exact signed request to the loopback server instead of R2.
  const loopback = `http://127.0.0.1:${server.addr.port}/`;
  const toLoopback = (input: RequestInfo | URL, init?: RequestInit) =>
    globalThis.fetch(new Request(loopback, new Request(input, init)));

  try {
    const bytes = new Uint8Array(256 * 1024).fill(7);
    await withFile(bytes, async (path) => {
      await createR2Store(config, toLoopback).put('k.mp4', { path, contentType: 'video/mp4' });
    });
  } finally {
    await server.shutdown();
  }

  assertEquals(seen, [{ length: String(256 * 1024), encoding: null, size: 256 * 1024 }]);
});
