import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from '@std/assert';
import type { Outcome } from './process.ts';
import {
  adapterAddress,
  checkSize,
  chooseVideo,
  downloadArgs,
  downloadFailure,
  fetchedMagnet,
  fileName,
  isTorrentLink,
  MAX_VIDEO_BYTES,
  metadataArgs,
  metadataFailure,
  parseMagnet,
  parseMagnetLink,
  parseTorrent,
  PUBLIC_TRACKERS,
  shortLink,
  type Torrent,
  type TorrentFile,
  torrentInfo,
  videoOf,
  videosIn,
} from './torrent.ts';
import { encodeBencode, torrentFile } from './torrent_fixture.ts';

/** Sintel, the Blender Foundation's open film: a hash that is safe to have in a test. */
const HASH = '08ada5a7a6183aae1e09d831df6748d566095a10';
/** The same hash in base32, by `@std/encoding`. */
const HASH_BASE32 = 'BCW2LJ5GDA5K4HQJ3AY56Z2I2VTASWQQ';
const BARE = `magnet:?xt=urn:btih:${HASH}`;

const MB = 1_000_000;
const GB = 1_000_000_000;

/** A torrent of the files given as `[path, bytes]`, numbered the way aria2c numbers them. */
const torrentOf = (...files: readonly (readonly [string, number])[]): Torrent => ({
  infoHash: HASH,
  isPrivate: false,
  files: files.map(([path, bytes], at) => ({ index: at + 1, path, bytes })),
});

Deno.test('parseMagnet: the hash, however it is spelled, and the trackers worth asking', () => {
  const cases: readonly [string, string, ReturnType<typeof parseMagnet>][] = [
    ['bare', BARE, { infoHash: HASH, trackers: [] }],
    ['upper case, padded', `  MAGNET:?xt=urn:btih:${HASH.toUpperCase()}\n`, {
      infoHash: HASH,
      trackers: [],
    }],
    ['base32', `magnet:?xt=urn:btih:${HASH_BASE32}`, { infoHash: HASH, trackers: [] }],
    ['base32 in lower case', `magnet:?xt=urn:btih:${HASH_BASE32.toLowerCase()}`, {
      infoHash: HASH,
      trackers: [],
    }],
    [
      "a name and trackers, in the link's order and once each",
      `${BARE}&dn=Sintel&tr=udp%3A%2F%2Fexplodie.org%3A6969&tr=http%3A%2F%2Ft.example.com%2Fannounce` +
      '&tr=udp%3A%2F%2Fexplodie.org%3A6969',
      { infoHash: HASH, trackers: ['udp://explodie.org:6969', 'http://t.example.com/announce'] },
    ],
    [
      // A hybrid link names the torrent twice: the old hash is the one aria2c can use.
      'a v2 hash beside the v1 one',
      `magnet:?xt=urn:btmh:1220${'ab'.repeat(32)}&xt=urn:btih:${HASH}`,
      { infoHash: HASH, trackers: [] },
    ],
    [
      'trackers that are not trackers on the internet are dropped',
      `${BARE}&tr=wss%3A%2F%2Ftracker.example.com&tr=http%3A%2F%2Flocalhost%3A8080%2Fannounce` +
      '&tr=file%3A%2F%2F%2Fetc%2Fpasswd&tr=--exec&tr=udp%3A%2F%2Ftracker.example.com%3A1337',
      { infoHash: HASH, trackers: ['udp://tracker.example.com:1337'] },
    ],
  ];
  for (const [name, link, expected] of cases) assertEquals(parseMagnet(link), expected, name);
});

Deno.test('parseMagnet: what is not a magnet link this can fetch is nothing', () => {
  const refused: readonly string[] = [
    '',
    'magnet:',
    'magnet:?dn=Sintel',
    `magnet:?xt=urn:btih:${HASH.slice(1)}`,
    `magnet:?xt=urn:btih:${HASH}0`,
    'magnet:?xt=urn:btih:zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
    // Only the newer kind of hash, which aria2c cannot use.
    `magnet:?xt=urn:btmh:1220${'ab'.repeat(32)}`,
    `magnet:?xt=urn:sha1:${HASH}`,
    `https://example.com/?xt=urn:btih:${HASH}`,
    HASH,
    '--bt-metadata-only=false',
  ];
  for (const link of refused) assertEquals(parseMagnet(link), undefined, link);
});

Deno.test('parseMagnetLink: one spelling, with nothing of the link but its hash and trackers', () => {
  assertEquals(parseMagnetLink(` magnet:?dn=Sintel&xt=urn:btih:${HASH_BASE32}`), BARE);
  assertEquals(
    parseMagnetLink(
      `${BARE}&dn=a+b&tr=udp%3A%2F%2Ftracker.example.com%3A1337%2Fannounce` +
        '&ws=https%3A%2F%2Fexample.com%2F&x.pe=10.0.0.1%3A6881&so=0',
    ),
    `${BARE}&tr=udp%3A%2F%2Ftracker.example.com%3A1337%2Fannounce`,
  );
  assertEquals(parseMagnetLink('https://example.com/a'), undefined);

  // More trackers than anyone needs: every dead one is a wait, so the list is cut.
  const many = Array.from({ length: 50 }, (_, at) => `&tr=udp%3A%2F%2Ft${at}.example.com%3A1`);
  assertEquals(parseMagnetLink(`${BARE}${many.join('')}`)?.split('&tr=').length, 21);
});

Deno.test('isTorrentLink: a magnet link, or a web link to a .torrent file', () => {
  const cases: readonly [string, boolean][] = [
    [BARE, true],
    ['https://example.com/files/sintel.torrent', true],
    ['https://example.com/files/Sintel.TORRENT?key=1', true],
    ['https://cdn.discordapp.com/attachments/1/2/a.torrent?ex=1&is=2&hm=3', true],
    ['https://www.youtube.com/watch?v=jNQXAC9IVRw', false],
    ['https://example.com/torrent', false],
    ['https://example.com/a.torrent/page', false],
    ['https://example.com/?file=a.torrent', false],
  ];
  for (const [url, expected] of cases) assertEquals(isTorrentLink(url), expected, url);
});

Deno.test('shortLink: a magnet link without its trackers, anything else as it is', () => {
  assertEquals(shortLink(`${BARE}&tr=udp%3A%2F%2Ftracker.example.com%3A1337`), BARE);
  assertEquals(shortLink(BARE), BARE);
  assertEquals(shortLink('https://x.com/a?b=1&c=2'), 'https://x.com/a?b=1&c=2');
});

Deno.test("fetchedMagnet: the known trackers first, the link's own after, each once", () => {
  const magnet = {
    infoHash: HASH,
    trackers: ['udp://dead.example.com:1', 'udp://known.example.com:2'],
  };
  assertEquals(
    fetchedMagnet(magnet, ['udp://known.example.com:2', 'udp://other.example.com:3']),
    `${BARE}&tr=udp%3A%2F%2Fknown.example.com%3A2&tr=udp%3A%2F%2Fother.example.com%3A3` +
      '&tr=udp%3A%2F%2Fdead.example.com%3A1',
  );
  assertEquals(fetchedMagnet({ infoHash: HASH, trackers: [] }, []), BARE);
  // What is built in has to survive the same check a link's trackers get.
  assertEquals(
    parseMagnet(fetchedMagnet({ infoHash: HASH, trackers: [] }, PUBLIC_TRACKERS))?.trackers,
    PUBLIC_TRACKERS,
  );
});

Deno.test('parseTorrent: the files, numbered as aria2c numbers them', async () => {
  const torrent = await parseTorrent(
    await torrentFile({
      name: 'Season',
      files: [
        { path: 'notes.txt', bytes: 10 },
        { path: 'Show/Show.S01E01.mkv', bytes: 400 },
        { path: 'Show/Show.S01E02.mkv', bytes: 410 },
      ],
    }),
  );
  assertEquals(torrent.files, [
    { index: 1, path: 'notes.txt', bytes: 10 },
    { index: 2, path: 'Show/Show.S01E01.mkv', bytes: 400 },
    { index: 3, path: 'Show/Show.S01E02.mkv', bytes: 410 },
  ]);
  assertEquals(torrent.isPrivate, false);
  assert(/^[0-9a-f]{40}$/.test(torrent.infoHash));
});

Deno.test("parseTorrent: a torrent of one file is that file, under the torrent's name", async () => {
  const torrent = await parseTorrent(
    await torrentFile({
      name: 'clip.mp4',
      single: { path: 'clip.mp4', bytes: 700 },
      isPrivate: true,
    }),
  );
  assertEquals(torrent.files, [{ index: 1, path: 'clip.mp4', bytes: 700 }]);
  assertEquals(torrent.isPrivate, true);
});

Deno.test('parseTorrent: the hash is of `info` as written, whatever else the file holds', async () => {
  const info = { length: 5, name: 'a.mp4', 'piece length': 16384, pieces: new Uint8Array(20) };
  const expected = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-1', encodeBencode(info).slice())),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');

  const plain = await parseTorrent(encodeBencode({ info }));
  const dressed = await parseTorrent(
    encodeBencode({ announce: 'udp://tracker.example.com:1', comment: 'hello', info, zzz: [1] }),
  );
  assertEquals(plain.infoHash, expected);
  assertEquals(dressed.infoHash, expected);
});

Deno.test('parseTorrent: a name spelled a second time in UTF-8 is the one read', async () => {
  const torrent = await parseTorrent(encodeBencode({
    info: {
      files: [{ length: 1, path: ['?.mkv'], 'path.utf-8': ['Folder', 'Amélie.mkv'] }],
      name: '?',
      'piece length': 16384,
      pieces: new Uint8Array(20),
    },
  }));
  assertEquals(torrent.files, [{ index: 1, path: 'Folder/Amélie.mkv', bytes: 1 }]);
});

Deno.test('parseTorrent: what is not a torrent file is refused in words', async () => {
  const pieces = new Uint8Array(20);
  const refused: readonly [string, Uint8Array, string][] = [
    ['a web page', new TextEncoder().encode('<!DOCTYPE html><html>'), 'not a torrent file'],
    ['nothing', new Uint8Array(), 'not a torrent file'],
    ['bencode with no info', encodeBencode({ announce: 'x' }), 'not a torrent file'],
    ['a list', encodeBencode(['info']), 'not a torrent file'],
    ['info with no files', encodeBencode({ info: { name: 'a', pieces } }), 'not a torrent file'],
    [
      'a file without a path',
      encodeBencode({ info: { files: [{ length: 1 }], name: 'a', pieces } }),
      'not a torrent file',
    ],
    [
      'the newer kind only',
      encodeBencode({ info: { 'file tree': { 'a.mkv': {} }, 'meta version': 2, name: 'a' } }),
      'BitTorrent v2',
    ],
  ];
  for (const [name, bytes, expected] of refused) {
    await assertRejects(() => parseTorrent(bytes), Error, expected, name);
  }
});

Deno.test('videosIn: only the videos, in the order people count them', () => {
  const torrent = torrentOf(
    ['Show/Show.E10.mkv', 5],
    ['Show/show.e2.MKV', 5],
    ['Show/Show.E1.mp4', 5],
    ['Show/Show.E1.srt', 1],
    ['cover.jpg', 1],
    ['readme', 1],
    ['Extras/clip.webm', 1],
  );
  assertEquals(videosIn(torrent).map((video) => video.path), [
    'Extras/clip.webm',
    'Show/Show.E1.mp4',
    'Show/show.e2.MKV',
    'Show/Show.E10.mkv',
  ]);
});

Deno.test('chooseVideo: taken without asking only when one video is plainly the one', () => {
  const chosen = (torrent: Torrent, pick?: string): string => chooseVideo(torrent, pick).path;

  assertEquals(
    chosen(torrentOf(['Sintel/Sintel.mp4', 129 * MB], ['Sintel/poster.jpg', 1])),
    'Sintel/Sintel.mp4',
  );
  // A film beside its sample and its extras.
  assertEquals(
    chosen(
      torrentOf(['Sample/sample.mkv', 40 * MB], ['Film.mkv', 2 * GB], [
        'Extras/making.mkv',
        900 * MB,
      ]),
    ),
    'Film.mkv',
  );
  // A blank pick is no pick.
  assertEquals(chosen(torrentOf(['a.mkv', 9], ['b.txt', 1]), '  '), 'a.mkv');

  assertThrows(() => chooseVideo(torrentOf(['a.iso', GB], ['a.nfo', 1])), Error, 'no video');
});

Deno.test('chooseVideo: several videos alike are listed to pick from, by number or by name', () => {
  const season = torrentOf(
    ['Show.S01E02.mkv', 1_100 * MB],
    ['Show.S01E01.mkv', 1_200 * MB],
    ['Show.S01E10.mkv', 990 * MB],
    ['Show.S01.nfo', 1],
  );

  const error = assertThrows(() => chooseVideo(season), Error);
  assertEquals(
    error.message,
    'This torrent holds 3 videos. Run the command again with the file option to say which, ' +
      'by its number or by part of its name:\n' +
      '1. Show.S01E01.mkv (1.2 GB)\n2. Show.S01E02.mkv (1.1 GB)\n3. Show.S01E10.mkv (990.0 MB)',
  );

  // The number is the one in that list, not the torrent's own order.
  assertEquals(chooseVideo(season, '1').path, 'Show.S01E01.mkv');
  assertEquals(chooseVideo(season, ' 3 ').path, 'Show.S01E10.mkv');
  assertEquals(chooseVideo(season, 'e02').path, 'Show.S01E02.mkv');
  // A number that is no line of the list is part of a name.
  assertEquals(chooseVideo(season, '10').path, 'Show.S01E10.mkv');

  assertStringIncludes(
    assertThrows(() => chooseVideo(season, 'S01E0'), Error).message,
    '2 videos in this torrent match "S01E0". Say more of the name, or give the number:\n' +
      '1. Show.S01E01.mkv (1.2 GB)\n2. Show.S01E02.mkv (1.1 GB)',
  );
  assertStringIncludes(
    assertThrows(() => chooseVideo(season, 'E07'), Error).message,
    'No video in this torrent matches "E07". It holds:\n1. Show.S01E01.mkv',
  );
  // Only videos can be picked.
  assertThrows(() => chooseVideo(season, 'nfo'), Error, 'No video in this torrent matches');
});

Deno.test('chooseVideo: a list too long for one message is cut, and says so', () => {
  const long = `${'A'.repeat(100)}.mkv`;
  const many = torrentOf(
    ...Array.from({ length: 30 }, (_, at): [string, number] => [`${long}.E${at + 1}.mkv`, GB]),
  );
  const { message } = assertThrows(() => chooseVideo(many), Error);
  const lines = message.split('\n');
  assertEquals(lines.length, 22);
  assertEquals(lines.at(-1), 'and 10 more');
  assertEquals(lines[1], `1. ${'A'.repeat(59)}… (1.0 GB)`);
  // With the header Discord puts in front of it, it still fits one message.
  assert(message.length < 1_900, `${message.length}`);
});

Deno.test('checkSize: a video too big to fetch is refused before any of it is', () => {
  const video = (bytes: number): TorrentFile => ({ index: 1, path: 'a.mkv', bytes });
  checkSize(video(MAX_VIDEO_BYTES));
  assertThrows(
    () => checkSize(video(45_200 * MB)),
    Error,
    'This video is 45.2 GB, and the most fetched from a torrent is 20.0 GB.',
  );
});

Deno.test('torrentInfo and videoOf: an id that names the file as well as the torrent', () => {
  const torrent = torrentOf(['Show/Show.S01E01.1080p.mkv', 5], ['Show/Show.S01E02.1080p.mkv', 6]);
  const [, second] = torrent.files;
  assert(second);

  const info = torrentInfo(BARE, torrent, second);
  assertEquals(info, {
    url: BARE,
    extractor: 'torrent',
    id: `${HASH}-2`,
    title: 'Show.S01E02.1080p',
  });
  assertEquals(videoOf(info, torrent), second);

  // The same link later leading to another torrent, or to one with fewer files.
  const changed = 'The torrent behind this link has changed';
  assertThrows(() => videoOf(info, { ...torrent, infoHash: 'f'.repeat(40) }), Error, changed);
  assertThrows(() => videoOf(info, torrentOf(['only.mkv', 5])), Error, changed);
  assertThrows(() => videoOf({ ...info, id: 'dQw4w9WgXcQ' }, torrent), Error, changed);
});

Deno.test("fileName: nothing a torrent's maker typed reaches the disk", () => {
  const hostile: readonly string[] = [
    '../../Windows/System32/evil.MKV',
    'C:\\Users\\Public\\evil.mkv',
    'CON.mkv',
    'a\u0000b<>:"|?*.mkv',
    `${'x'.repeat(500)}.mkv`,
  ];
  for (const path of hostile) {
    const torrent = torrentOf(['first.txt', 1], [path, 5]);
    const [, video] = torrent.files;
    assert(video);
    assertEquals(fileName(torrent, video), 'torrent-08ada5a7a618-2.mkv', path);
  }
});

Deno.test('adapterAddress: the IPv4 address of the adapter named, or nothing at all', () => {
  const addresses = [
    { name: 'Loopback Pseudo-Interface 1', family: 'IPv4', address: '127.0.0.1' },
    { name: 'Ethernet 11', family: 'IPv6', address: 'fe80::1' },
    { name: 'Ethernet 11', family: 'IPv4', address: '192.168.0.69' },
    { name: 'Wi-Fi 4', family: 'IPv4', address: '192.168.0.70' },
    // Up, and without an answer from the router: Windows made this address up.
    { name: 'Ethernet 10', family: 'IPv4', address: '169.254.12.7' },
    { name: 'Tunnel', family: 'IPv6', address: 'fc00::2' },
  ] as const;

  const found: readonly [string, string][] = [
    ['Wi-Fi 4', '192.168.0.70'],
    ['wi-fi 4', '192.168.0.70'],
    // Its IPv4 address, though its IPv6 one is listed first.
    ['Ethernet 11', '192.168.0.69'],
    // An address of this PC stands for itself.
    ['192.168.0.70', '192.168.0.70'],
    ['127.0.0.1', '127.0.0.1'],
  ];
  for (const [adapter, expected] of found) {
    assertEquals(adapterAddress(adapter, addresses), expected, adapter);
  }

  // Unplugged adapters are not listed at all. A torrent must never take another way out.
  const missing = ['Wi-Fi', 'Ethernet 10', '169.254.12.7', 'Tunnel', '10.0.0.5', 'fe80::1'];
  for (const adapter of missing) {
    assertThrows(
      () => adapterAddress(adapter, addresses),
      Error,
      `Torrents are set to go through the network adapter "${adapter}" only, and it is not connected.`,
    );
  }
  assertThrows(() => adapterAddress('Wi-Fi 4', []), Error, 'it is not connected');
});

Deno.test('metadataArgs: the file list and nothing else, quietly and encrypted', () => {
  assertEquals(metadataArgs(BARE, 'C:\\tmp\\x'), [
    '--no-conf',
    '--bt-force-encryption=true',
    '--enable-color=false',
    '--summary-interval=0',
    '--show-console-readout=false',
    '--download-result=hide',
    '--console-log-level=warn',
    '--bt-metadata-only=true',
    '--bt-save-metadata=true',
    '--dir=C:\\tmp\\x',
    BARE,
  ]);
});

Deno.test('metadataArgs and downloadArgs: tied to an address, every socket is, and IPv6 is off', () => {
  const BOUND = ['--interface=192.168.0.70', '--disable-ipv6=true'];
  const job = {
    torrentPath: 'C:\\tmp\\x\\a.torrent',
    dir: 'C:\\tmp\\x',
    index: 1,
    name: 'torrent-08ada5a7a618-1.mp4',
    trackers: [],
  };
  const tied = (args: readonly string[]): string[] =>
    args.filter((arg) => arg.startsWith('--interface') || arg.startsWith('--disable-ipv6'));

  assertEquals(tied(metadataArgs(BARE, 'C:\\tmp\\x', '192.168.0.70')), BOUND);
  assertEquals(tied(downloadArgs({ ...job, address: '192.168.0.70' })), BOUND);
  // What is downloaded stays last, where aria2c looks for it.
  assertEquals(metadataArgs(BARE, 'C:\\tmp\\x', '192.168.0.70').at(-1), BARE);
  assertEquals(downloadArgs({ ...job, address: '192.168.0.70' }).at(-1), job.torrentPath);

  assertEquals(tied(metadataArgs(BARE, 'C:\\tmp\\x')), []);
  assertEquals(tied(downloadArgs(job)), []);
});

Deno.test('downloadArgs: one file, under a name of our own, and gone when it is whole', () => {
  const job = {
    torrentPath: 'C:\\tmp\\x\\source\\a.torrent',
    dir: 'C:\\tmp\\x\\source',
    index: 6,
    name: 'torrent-08ada5a7a618-6.mp4',
    trackers: ['udp://a.example.com:1/announce', 'udp://b.example.com:2/announce'],
  };
  assertEquals(downloadArgs(job), [
    '--no-conf',
    '--bt-force-encryption=true',
    '--enable-color=false',
    '--summary-interval=0',
    '--show-console-readout=false',
    '--download-result=hide',
    '--console-log-level=warn',
    '--dir=C:\\tmp\\x\\source',
    '--select-file=6',
    '--index-out=6=torrent-08ada5a7a618-6.mp4',
    '--seed-time=0',
    '--bt-stop-timeout=180',
    '--file-allocation=none',
    '--max-overall-upload-limit=1M',
    '--bt-tracker=udp://a.example.com:1/announce,udp://b.example.com:2/announce',
    'C:\\tmp\\x\\source\\a.torrent',
  ]);

  // A private torrent is asked about nowhere but its own tracker.
  const alone = downloadArgs({ ...job, trackers: [] });
  assertEquals(alone.filter((arg) => arg.startsWith('--bt-tracker')), []);
  assertEquals(alone.at(-1), job.torrentPath);
});

Deno.test('metadataFailure and downloadFailure: what went wrong, in words where aria2c has a code for it', () => {
  const outcome = (fields: Partial<Outcome>): Outcome => ({
    success: false,
    code: 1,
    timedOut: false,
    stdout: '',
    stderr: '',
    ...fields,
  });

  assertEquals(
    metadataFailure(outcome({ timedOut: true })),
    'Nobody sharing this torrent answered within 2 min. It may have no seeders left.',
  );
  assertEquals(
    downloadFailure(outcome({ timedOut: true })),
    'The torrent was still downloading after 30 min, which is as long as it gets.',
  );
  // What aria2c exits with when `--bt-stop-timeout` runs out: seen with a torrent nobody shared.
  assertEquals(
    downloadFailure(outcome({ code: 7, stdout: '[ERROR] Download aborted.' })),
    'The download stopped: nothing arrived for 3 min. The torrent may have no seeders left.',
  );
  assertEquals(downloadFailure(outcome({ code: 9 })), 'The disk the bot downloads to is full.');

  // Anything else is passed on as aria2c put it, which is on stdout.
  const said = 'a\nb\n[ERROR] Exception caught\nfile is corrupt';
  assertEquals(
    downloadFailure(outcome({ code: 26, stdout: said })),
    `aria2c exited with code 26\n${said}`,
  );
  assertEquals(
    metadataFailure(outcome({ code: 1, stderr: 'on stderr', stdout: 'ignored' })),
    'aria2c exited with code 1\non stderr',
  );
});
