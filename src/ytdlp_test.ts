import { assert, assertEquals, assertMatch, assertNotEquals, assertThrows } from '@std/assert';
import type { DownloadLimits } from './budget.ts';
import type { MediaOptions, VideoInfo } from './types.ts';
import {
  byAddress,
  downloadArgs,
  isNetworkFailure,
  parseDownloadOutput,
  parseProbeOutput,
  parseVideoInfo,
  probeArgs,
  selectionArgs,
  videoFormat,
  type Wanted,
} from './ytdlp.ts';

const H265: MediaOptions = { codec: 'h265' };
const URL_OK = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';

/** Everything a Discord user could type that must never reach yt-dlp. */
const REFUSED_URLS: readonly string[] = [
  '',
  '--exec=calc.exe',
  '-o',
  '--config-locations=//evil/share/yt-dlp.conf',
  'youtube.com/watch?v=jNQXAC9IVRw',
  'file:///C:/Windows/win.ini',
  'ftp://example.com/video.mp4',
  'javascript:alert(1)',
  'ytsearch:cats',
  'C:\\Users\\someone\\video.mp4',
  'http://localhost:8787/video',
  // With the catch-all on, yt-dlp fetches any address: none inside this network.
  'http://192.168.1.1/',
  'http://127.0.0.1:8080/video.mp4',
  'http://2130706433/video.mp4',
  'https://nas.local/video.mp4',
];

/** A 26-minute video: what `downloadLimits(1541, LINK_BUDGET)` allows. */
const LIMITS: DownloadLimits = {
  video: { bytes: 214_180_000, bitrate: 1_111_901 },
  total: { bytes: 245_000_000, bitrate: 1_271_901 },
  shortSide: 720,
};
const VIDEO: Wanted = { kind: 'video', limits: LIMITS };
/** What a GIF is made from: anything, 1080p at most. */
const GIF: Wanted = { kind: 'source', shortSide: 1080 };

/** Spelled out, because the string is the behaviour: yt-dlp's choices with it were checked on real videos. */
const KEPT =
  "[vcodec~=?'(?i)^(avc|hev|hvc|hevc|[hx][.]?26[45])'][height>0][width>=?360][height>=?360]";
const VIDEO_FORMAT = [
  `bv*${KEPT}[filesize<?214180000][filesize_approx<?214180000][tbr<?1111]+ba`,
  `b${KEPT}[filesize<?245000000][filesize_approx<?245000000][tbr<?1271]`,
  '(bv*[aspect_ratio>=?1][height<=?720]/bv*[width<=720])+ba',
  'b[aspect_ratio>=?1][height<=?720]',
  'b[width<=720]',
  'bv*+ba',
  'b',
].join('/');

Deno.test('videoFormat: the best H.264 or H.265 that fits, else a rendition the size of the encode', () => {
  assertEquals(videoFormat(LIMITS), VIDEO_FORMAT);

  // Without a length there is no bitrate to compare, only the sizes a site states.
  const unknown = videoFormat({
    video: { bytes: 245_000_000 },
    total: { bytes: 245_000_000 },
    shortSide: 720,
  });
  assertEquals(unknown.split('/').slice(0, 2), [
    `bv*${KEPT}[filesize<?245000000][filesize_approx<?245000000]+ba`,
    `b${KEPT}[filesize<?245000000][filesize_approx<?245000000]`,
  ]);

  // Two hours: nothing over 360p is fetched for the encode that follows.
  const long = videoFormat({
    video: { bytes: 101_000_000, bitrate: 112_222 },
    total: { bytes: 245_000_000, bitrate: 272_222 },
    shortSide: 360,
  });
  assertEquals(long.split('/'), [
    `bv*${KEPT}[filesize<?101000000][filesize_approx<?101000000][tbr<?112]+ba`,
    `b${KEPT}[filesize<?245000000][filesize_approx<?245000000][tbr<?272]`,
    '(bv*[aspect_ratio>=?1][height<=?360]',
    'bv*[width<=360])+ba',
    'b[aspect_ratio>=?1][height<=?360]',
    'b[width<=360]',
    'bv*+ba',
    'b',
  ]);
});

Deno.test('selectionArgs: a video wants the best H.264 or H.265 that fits, a source for an encode a rendition of anything, no bigger than it will be made', () => {
  const cases: ReadonlyArray<readonly [MediaOptions, Wanted, string[]]> = [
    [
      { codec: 'h265' },
      VIDEO,
      ['-f', VIDEO_FORMAT, '-S', 'lang,res,fps,hdr:sdr,vcodec:h265,acodec:aac,channels:2'],
    ],
    [
      { codec: 'h264' },
      VIDEO,
      ['-f', VIDEO_FORMAT, '-S', 'lang,res,fps,hdr:sdr,vcodec:h264,acodec:aac,channels:2'],
    ],
    // No `-f`: yt-dlp's default takes the best of whatever the 1080 cap leaves.
    [{ codec: 'h265' }, GIF, ['-S', 'lang,res:1080,fps,hdr:sdr,vcodec:h265,acodec:aac,channels:2']],
    [{ codec: 'h264' }, GIF, ['-S', 'lang,res:1080,fps,hdr:sdr,vcodec:h264,acodec:aac,channels:2']],
    // A video at another speed is encoded whatever it comes as, at 720p or less.
    [{ codec: 'h265' }, { kind: 'source', shortSide: 720 }, [
      '-S',
      'lang,res:720,fps,hdr:sdr,vcodec:h265,acodec:aac,channels:2',
    ]],
    [{ codec: 'h265' }, { kind: 'source', shortSide: 360 }, [
      '-S',
      'lang,res:360,fps,hdr:sdr,vcodec:h265,acodec:aac,channels:2',
    ]],
  ];

  for (const [options, wanted, expected] of cases) {
    assertEquals(selectionArgs(options, wanted), expected);
  }
});

Deno.test('one video from whatever is at the link, with the browser logins when configured', () => {
  const site = ['--no-playlist', '--playlist-items', '1'];
  const cases: ReadonlyArray<readonly [MediaOptions, string[]]> = [
    [{ codec: 'h265' }, site],
    [{ codec: 'h265', cookiesFromBrowser: '' }, site],
    [{ codec: 'h265', cookiesFromBrowser: 'firefox' }, [
      ...site,
      '--cookies-from-browser',
      'firefox',
    ]],
  ];
  for (const [options, expected] of cases) {
    for (const args of [probeArgs(URL_OK, options), downloadArgs(URL_OK, 'dir', options, GIF)]) {
      const start = args.indexOf('--no-playlist');
      assertEquals(args.slice(start, start + expected.length), expected);
      // No list of extractors: yt-dlp then uses them all, its catch-all included.
      assert(!args.includes('--use-extractors'));
      assertEquals(args.includes('--cookies-from-browser'), expected.length > site.length);
    }
  }
});

Deno.test('probeArgs prints JSON and puts the url last, behind --', () => {
  const args = probeArgs(URL_OK, H265);

  assertEquals(args.slice(-3), ['-j', '--', URL_OK]);
  assertEquals(args.includes('--ignore-config'), true);
  assertEquals(args.includes('--no-cache-dir'), true);
  assertEquals(args.includes('--no-progress'), true);
  assertEquals(args.slice(args.indexOf('--match-filters'), args.indexOf('--match-filters') + 2), [
    '--match-filters',
    '!is_live',
  ]);
  // No selection: the probe is asked who and how long, and what to fetch is decided from that.
  assertEquals(args.includes('-f') || args.includes('-S'), false);
});

Deno.test('downloadArgs keeps every file in the given directory and puts the url last, behind --', () => {
  const dir = 'C:\\Temp\\chuckdl_abc\\source';
  const args = downloadArgs(URL_OK, dir, { ...H265, cookiesFromBrowser: 'firefox' }, VIDEO);
  const valueOf = (flag: string): string | undefined => args[args.indexOf(flag) + 1];

  assertEquals(args.slice(-2), ['--', URL_OK]);
  assertEquals(args.indexOf('--'), args.length - 2);
  assertEquals(valueOf('-P'), dir);
  assertEquals(valueOf('-o'), '%(extractor)s-%(id)s.%(ext)s');
  assertEquals(valueOf('--merge-output-format'), 'mp4');
  assertEquals(valueOf('--print'), 'after_move:%(filepath)j');
  assertEquals(valueOf('--cookies-from-browser'), 'firefox');
  assertEquals(valueOf('-f'), VIDEO_FORMAT);
  assertEquals(downloadArgs(URL_OK, dir, H265, GIF).includes('-f'), false);
  for (const flag of ['--no-simulate', '--restrict-filenames', '--no-cache-dir', '--no-progress']) {
    assertEquals(args.includes(flag), true, flag);
  }
});

Deno.test('urls that are not http(s) are refused before any arguments exist', () => {
  for (const url of REFUSED_URLS) {
    assertThrows(() => probeArgs(url, H265), Error, 'Not an http(s) URL', url);
    assertThrows(() => downloadArgs(url, 'dir', H265, VIDEO), Error, 'Not an http(s) URL', url);
  }
  for (const url of ['http://example.com/v', 'https://example.com/v?x=--exec']) {
    assertEquals(probeArgs(url, H265).slice(-2), ['--', url]);
  }
});

Deno.test('yt-dlp is handed the normalised url, without line breaks or a fragment', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['HTTPS://X.COM/a', 'https://x.com/a'],
    ['https://x.com/a\nb', 'https://x.com/ab'],
    // yt-dlp reads instructions of its own out of the fragment.
    ['https://x.com/a#__youtubedl_smuggle=%7B%7D', 'https://x.com/a'],
  ];
  for (const [url, expected] of cases) {
    assertEquals(probeArgs(url, H265).slice(-2), ['--', expected]);
    assertEquals(downloadArgs(url, 'dir', H265, VIDEO).slice(-2), ['--', expected]);
  }
});

Deno.test('parseVideoInfo narrows yt-dlp JSON to the fields we use', () => {
  const cases: ReadonlyArray<readonly [string, unknown, VideoInfo]> = [
    [
      'everything present',
      {
        extractor: 'youtube',
        id: 'jNQXAC9IVRw',
        title: 'Me at the zoo',
        thumbnail: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg',
        width: 320,
        height: 240,
        duration: 19,
        formats: [{ format_id: '18' }],
      },
      {
        url: URL_OK,
        extractor: 'youtube',
        id: 'jNQXAC9IVRw',
        title: 'Me at the zoo',
        durationSeconds: 19,
      },
    ],
    [
      'only what is required: the title falls back to the id',
      { extractor: 'twitter', id: '123' },
      { url: URL_OK, extractor: 'twitter', id: '123', title: '123' },
    ],
    [
      'wrong types and nonsense values are dropped, not passed on',
      {
        extractor: 'vimeo',
        id: '9',
        title: '',
        thumbnail: 'javascript:alert(1)',
        width: '1280',
        height: null,
        duration: -1,
      },
      { url: URL_OK, extractor: 'vimeo', id: '9', title: '9' },
    ],
    [
      'a length with a fraction, and a title that is not ASCII',
      {
        extractor: 'reddit',
        id: 'abc',
        title: 'clip 🎉',
        width: 720,
        height: 1280,
        duration: 12.5,
      },
      {
        url: URL_OK,
        extractor: 'reddit',
        id: 'abc',
        title: 'clip 🎉',
        durationSeconds: 12.5,
      },
    ],
  ];

  for (const [name, json, expected] of cases) {
    assertEquals(parseVideoInfo(URL_OK, json), expected, name);
  }
});

Deno.test('parseVideoInfo refuses JSON that does not identify a video', () => {
  const cases: readonly unknown[] = [
    null,
    undefined,
    'youtube',
    42,
    [],
    {},
    { extractor: 'youtube' },
    { id: 'abc' },
    { extractor: '', id: 'abc' },
    { extractor: 'youtube', id: 7 },
  ];

  for (const json of cases) {
    assertThrows(
      () => parseVideoInfo(URL_OK, json),
      Error,
      `yt-dlp did not identify a video at ${URL_OK}`,
    );
  }
});

Deno.test('parseProbeOutput reads the first video and explains an empty answer', () => {
  const first = JSON.stringify({ extractor: 'youtube', id: 'a', title: 'A' });
  const second = JSON.stringify({ extractor: 'youtube', id: 'b', title: 'B' });

  assertEquals(parseProbeOutput(URL_OK, `${first}\n${second}`).id, 'a');
  assertThrows(() => parseProbeOutput(URL_OK, ''), Error, 'live streams are skipped');
});

Deno.test('parseDownloadOutput decodes the printed path', () => {
  const path = 'C:\\Users\\Zoë\\Temp\\chuckdl_1\\source\\youtube--62C9R_41Sc.mp4';
  // What yt-dlp prints for `%(filepath)j`: JSON, escaped down to ASCII.
  const printed =
    '"C:\\\\Users\\\\Zo\\u00eb\\\\Temp\\\\chuckdl_1\\\\source\\\\youtube--62C9R_41Sc.mp4"';

  assertEquals(parseDownloadOutput(URL_OK, printed), path);
  assertThrows(() => parseDownloadOutput(URL_OK, ''), Error, 'Nothing was downloaded');
  assertThrows(() => parseDownloadOutput(URL_OK, 'null'), Error, 'did not say where');
  assertThrows(() => parseDownloadOutput(URL_OK, '""'), Error, 'did not say where');
});

Deno.test('byAddress: a video of a site yt-dlp knows keeps the name the site gave it', async () => {
  for (
    const extractor of ['youtube', 'twitter', 'Instagram', 'torrent', 'genericsite', 'html5video']
  ) {
    const info: VideoInfo = { url: URL_OK, extractor, id: 'jNQXAC9IVRw', title: 'Me at the zoo' };
    assertEquals(await byAddress(info), info, extractor);
  }
});

Deno.test('byAddress: what the catch-all found is named after its whole address', async () => {
  const found = (url: string, extractor = 'generic', id = 'clip'): Promise<VideoInfo> =>
    byAddress({ url, extractor, id, title: 'A clip', durationSeconds: 7 });

  // Everything but the name is as it was, and the name says where it is from.
  const one = await found('https://a.example.com/clip.mp4');
  assertEquals({ ...one, id: '' }, {
    url: 'https://a.example.com/clip.mp4',
    extractor: 'generic',
    id: '',
    title: 'A clip',
    durationSeconds: 7,
  });
  assertMatch(one.id, /^a\.example\.com-[0-9a-f]{16}$/);

  // The same address is the same video, whichever part of the catch-all found it.
  assertEquals(await found('https://a.example.com/clip.mp4'), one);
  for (const extractor of ['html5', 'generic:quoted-html']) {
    assertEquals(
      await found('https://a.example.com/clip.mp4', extractor, 'clip-1'),
      one,
      extractor,
    );
  }

  // yt-dlp calls all of these `clip` or `watch`. They are not one video.
  const others = [
    'https://b.example.com/clip.mp4',
    'https://a.example.com/other/clip.mp4',
    'https://a.example.com/clip.mp4?v=2',
    'http://a.example.com/clip.mp4',
    'https://a.example.com/watch?v=1',
    'https://a.example.com/watch?v=2',
  ];
  const ids = [
    one.id,
    ...(await Promise.all(others.map((url) => found(url)))).map((info) => info.id),
  ];
  assertEquals(new Set(ids).size, ids.length);
  assertNotEquals(ids[5], ids[6]);
});

Deno.test('isNetworkFailure: the connection or the server, never the video', () => {
  const failed = (line: string): Error => new Error(`yt-dlp exited with code 1\n${line}`);
  // Each line is what yt-dlp 2026.12.12 printed, run with the bot's own arguments.
  const cases: readonly (readonly [unknown, boolean])[] = [
    // Its own HTTP client, as the sites it knows by name use it.
    [
      failed(
        "ERROR: [twitter] 2135140620482318583: Unable to download JSON metadata: (<HTTPSConnection(host='x.com', port=443) at 0x17335f02510>, 'Connection to x.com timed out. (connect timeout=20.0)') (caused by TransportError(\"(<HTTPSConnection(host='x.com', port=443) at 0x17335f02510>, 'Connection to x.com timed out. (connect timeout=20.0)')\"))",
      ),
      true,
    ],
    // curl, which the catch-all poses as a browser with.
    [
      failed(
        "ERROR: [generic] clip: Unable to download webpage: Failed to perform, curl: (28) Connection timed out after 20013 milliseconds. See https://curl.se/libcurl/c/libcurl-errors.html first for more details. (caused by TransportError('Failed to perform, curl: (28) Connection timed out after 20013 milliseconds.'))",
      ),
      true,
    ],
    [
      failed(
        "ERROR: [generic] clip: Unable to download webpage: Failed to perform, curl: (6) Could not resolve host: example.invalid (Domain name not found). (caused by TransportError('Failed to perform, curl: (6) Could not resolve host: example.invalid (Domain name not found).'))",
      ),
      true,
    ],
    [
      failed(
        "ERROR: [generic] clip: Unable to download webpage: Failed to perform, curl: (7) Failed to connect to 127.0.0.1:9 after 0 ms: Could not connect to server. (caused by TransportError('Failed to perform, curl: (7) Failed to connect to 127.0.0.1:9 after 0 ms: Could not connect to server.'))",
      ),
      true,
    ],
    [
      failed(
        'ERROR: [generic] 503: Unable to download webpage: HTTP Error 503: Service Unavailable (caused by <HTTPError 503: Service Unavailable>)',
      ),
      true,
    ],
    [
      failed(
        'ERROR: [generic] 500: Unable to download webpage: HTTP Error 500: Internal Server Error (caused by <HTTPError 500: Internal Server Error>)',
      ),
      true,
    ],
    // The answer stopped halfway, which yt-dlp reports without naming a site.
    [
      failed(
        'ERROR: A network error has occurred. (caused by <IncompleteRead: 6 bytes read, 4994 more expected>)',
      ),
      true,
    ],
    [
      failed(
        "ERROR: [generic] clip: Unable to download webpage: ('Connection aborted.', RemoteDisconnected('Remote end closed connection without response')) (caused by TransportError(\"('Connection aborted.', RemoteDisconnected('Remote end closed connection without response'))\"))",
      ),
      true,
    ],
    [
      failed(
        "ERROR: [generic] clip: Unable to download webpage: HTTPConnectionPool(host='127.0.0.1', port=58056): Read timed out. (read timeout=20.0) (caused by TransportError(\"HTTPConnectionPool(host='127.0.0.1', port=58056): Read timed out. (read timeout=20.0)\"))",
      ),
      true,
    ],
    // A handshake that broke, by each client.
    [
      failed(
        "ERROR: [generic] clip: Unable to download webpage: Failed to perform, curl: (35) TLS connect error: error:100000f7:SSL routines:OPENSSL_internal:WRONG_VERSION_NUMBER. (caused by SSLError('Failed to perform, curl: (35) TLS connect error: error:100000f7:SSL routines:OPENSSL_internal:WRONG_VERSION_NUMBER.'))",
      ),
      true,
    ],
    [
      failed(
        "ERROR: [generic] clip: Unable to download webpage: [SSL: WRONG_VERSION_NUMBER] wrong version number (_ssl.c:1087) (caused by SSLError('[SSL: WRONG_VERSION_NUMBER] wrong version number (_ssl.c:1087)'))",
      ),
      true,
    ],
    // A certificate that does not verify will not verify the next time either.
    [
      failed(
        "ERROR: [generic] clip: Unable to download webpage: Failed to perform, curl: (60) SSL certificate OpenSSL verify result: self signed certificate (18). (caused by CertificateVerifyError('Failed to perform, curl: (60) SSL certificate OpenSSL verify result: self signed certificate (18).'))",
      ),
      false,
    ],
    [
      failed(
        "ERROR: [generic] clip: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: self-signed certificate (_ssl.c:1087) (caused by CertificateVerifyError('[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: self-signed certificate (_ssl.c:1087)'))",
      ),
      false,
    ],
    // What the site answered is the same the next time.
    [
      failed(
        'ERROR: [generic] 404: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)',
      ),
      false,
    ],
    [
      failed(
        'ERROR: [generic] 403: Unable to download webpage: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>)',
      ),
      false,
    ],
    [
      failed(
        'ERROR: [generic] 429: Unable to download webpage: HTTP Error 429: Too Many Requests (caused by <HTTPError 429: Too Many Requests>)',
      ),
      false,
    ],
    [failed('ERROR: [youtube] abc: Video unavailable. This video is private'), false],
    // The bot's own deadline ran out: half an hour was not enough, and three would not be.
    [new Error('yt-dlp timed out after 30 min'), false],
    [new Error('Nothing to download at https://example.com (live streams are skipped)'), false],
    ['TransportError', false],
    [undefined, false],
  ];
  for (const [error, expected] of cases) assertEquals(isNetworkFailure(error), expected);
});
