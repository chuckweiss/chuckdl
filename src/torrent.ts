/**
 * Torrents: a magnet link or a `.torrent` file, and the one video wanted out of what it
 * holds, fetched with aria2c.
 */

import { join } from '@std/path';
import {
  type Bencoded,
  type BencodedDict,
  decodeBencode,
  isDict,
  isList,
  rawEntries,
  textOf,
} from './bencode.ts';
import { gigabytes, HOUR, megabytes, MINUTE, SECOND, span } from './format.ts';
import { createMemo } from './memo.ts';
import { parseHttpUrl } from './narrow.ts';
import { execute, type Outcome, tail, withTempDir } from './process.ts';
import type { Torrents, VideoInfo } from './types.ts';

const ARIA2C = 'aria2c';

/** What a video out of a torrent has for an extractor, where a site's video has the site. */
const EXTRACTOR = 'torrent';

/** A magnet link, down to what finding the torrent takes. */
export type Magnet = Readonly<{
  /** The torrent's SHA-1, as 40 lowercase hex digits. */
  infoHash: string;
  /** The trackers the link names, in its order. */
  trackers: readonly string[];
}>;

/** One file of a torrent. */
export type TorrentFile = Readonly<{
  /** Its place among the torrent's files, counting from 1: what aria2c calls it. */
  index: number;
  /** Its folders and name, joined with `/`. For people to read, and never a path on disk. */
  path: string;
  bytes: number;
}>;

/** What a torrent file says, down to what choosing and fetching a video takes. */
export type Torrent = Readonly<{
  infoHash: string;
  /** Closed to everyone its own tracker did not send (BEP 27), so no other tracker is asked. */
  isPrivate: boolean;
  files: readonly TorrentFile[];
}>;

export type TorrentDeps = Readonly<{
  /** Trackers asked about every torrent that is not private. */
  trackers: readonly string[];
  /**
   * The one network adapter torrents may use, by its name or by its address: the one a VPN
   * is behind. Without it they leave the PC the way everything else does.
   */
  adapter?: string;
}>;

/** One address of one of this PC's network adapters, as `Deno.networkInterfaces` lists them. */
export type AdapterAddress = Readonly<{
  name: string;
  family: 'IPv4' | 'IPv6';
  address: string;
}>;

/**
 * Open trackers that answer for any torrent. A link's own trackers are often long dead, and
 * aria2c asks one tracker at a time, waiting 17 s on each that does not answer: with a live one
 * first, Sintel's file list came in 3 s instead of 43. All answered on 2026-12-19.
 */
export const PUBLIC_TRACKERS: readonly string[] = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
];

/** A link names this many trackers at most: every one that is dead is a wait. */
const MAX_TRACKERS = 20;

/** Nobody sharing a torrent has answered by now, so nobody is going to. */
const METADATA_TIMEOUT = 2 * MINUTE;
/** As long as a download from a site gets. */
const DOWNLOAD_TIMEOUT = 30 * MINUTE;
/** A download that has received nothing for this long has lost its seeders. */
const STALL_TIMEOUT = 3 * MINUTE;
const FETCH_TIMEOUT = 30 * SECOND;

/** A `.torrent` file is a list of names and hashes; 10 MiB of that is a very large torrent. */
const MAX_TORRENT_FILE_BYTES = 10 * 1024 * 1024;

/**
 * The biggest video fetched. A torrent has one rendition, so the whole file comes down before
 * any of it is made smaller, and it all sits on the disk until then. Chosen, not measured:
 * a 1080p film is under it, a 4K disc image is not.
 */
export const MAX_VIDEO_BYTES = 20_000_000_000;

/** What aria2c may send to other peers while it downloads. The line it uses is someone's home. */
const UPLOAD_LIMIT = '1M';

/** File name extensions that mean a video. */
const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  ...['mkv', 'mp4', 'm4v', 'mov', 'webm', 'avi', 'wmv', 'flv'],
  ...['mpg', 'mpeg', 'ts', 'm2ts', 'mts', 'ogv', '3gp', 'vob', 'divx'],
]);

/** How many videos a list of them names, and how much of each name, to fit one Discord message. */
const LISTED = 20;
const LISTED_NAME_LENGTH = 60;

const BTIH = 'urn:btih:';
const HEX_HASH = /^[0-9a-f]{40}$/;
const BASE32_HASH = /^[a-z2-7]{32}$/;
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

const NOT_A_TORRENT = 'That is not a torrent file.';

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** A hash in base32, which some magnet links use, as the hex everything else spells it in. */
const base32ToHex = (text: string): string => {
  const bits = Array.from(
    text,
    (char) => BASE32_ALPHABET.indexOf(char).toString(2).padStart(5, '0'),
  )
    .join('');
  return (bits.match(/.{4}/g) ?? []).map((nibble) => parseInt(nibble, 2).toString(16)).join('');
};

/** The SHA-1 an `xt` parameter names, or nothing: a v2-only link (`urn:btmh:`) has none. */
const infoHashOf = (xt: string): string | undefined => {
  const topic = xt.toLowerCase();
  if (!topic.startsWith(BTIH)) return undefined;
  const hash = topic.slice(BTIH.length);
  if (HEX_HASH.test(hash)) return hash;
  return BASE32_HASH.test(hash) ? base32ToHex(hash) : undefined;
};

/**
 * A tracker's address as aria2c is given it, or nothing. Like a video's link it comes from
 * whoever typed the command, so it has to be a tracker on the internet: http(s) or udp, and
 * never a machine on this network.
 */
const parseTracker = (value: string): string | undefined => {
  const url = URL.parse(value);
  if (url === null || !['http:', 'https:', 'udp:'].includes(url.protocol)) return undefined;
  return url.hostname.includes('.') ? url.href : undefined;
};

/** Pure. What a magnet link says, or nothing when `value` is not one this can fetch. */
export const parseMagnet = (value: string): Magnet | undefined => {
  const url = URL.parse(value.trim());
  if (url === null || url.protocol !== 'magnet:') return undefined;
  const infoHash = url.searchParams.getAll('xt').map(infoHashOf).find((hash) => hash !== undefined);
  if (infoHash === undefined) return undefined;
  const trackers = url.searchParams.getAll('tr')
    .map(parseTracker)
    .filter((tracker) => tracker !== undefined);
  return { infoHash, trackers: [...new Set(trackers)].slice(0, MAX_TRACKERS) };
};

const magnetLink = ({ infoHash, trackers }: Magnet): string =>
  `magnet:?xt=${BTIH}${infoHash}` +
  trackers.map((tracker) => `&tr=${encodeURIComponent(tracker)}`).join('');

/**
 * Pure. `value` as a normalised magnet link, or nothing when it is not one: the hash and the
 * trackers, in one spelling, and nothing else a link can carry (names, web seeds, peers).
 */
export const parseMagnetLink = (value: string): string | undefined => {
  const magnet = parseMagnet(value);
  return magnet && magnetLink(magnet);
};

const isMagnet = (url: string): boolean => url.startsWith('magnet:');

/** Pure. Whether `url` leads to a torrent: a magnet link, or a web link to a `.torrent` file. */
export const isTorrentLink = (url: string): boolean =>
  isMagnet(url) || (URL.parse(url)?.pathname.toLowerCase().endsWith('.torrent') ?? false);

/** Pure. A link as it is logged and shown: a magnet link without the trackers that make it long. */
export const shortLink = (url: string): string => isMagnet(url) ? url.split('&', 1)[0] ?? url : url;

/**
 * Pure. The magnet link aria2c is given: the known trackers first, then the link's own. It
 * asks them in order and stops at the first that answers, so the link's are only a fallback;
 * the DHT finds whatever the known ones have not heard of.
 */
export const fetchedMagnet = (magnet: Magnet, known: readonly string[]): string =>
  magnetLink({ ...magnet, trackers: [...new Set([...known, ...magnet.trackers])] });

const sizeOf = (value: Bencoded | undefined): number | undefined =>
  typeof value === 'number' && value >= 0 ? value : undefined;

/** A file's folders and name. Some torrents carry a second spelling in UTF-8, which is then the one to read. */
const pathOf = (file: BencodedDict): string | undefined => {
  const parts = file.get('path.utf-8') ?? file.get('path');
  if (!isList(parts) || parts.length === 0) return undefined;
  const names = parts.map(textOf);
  return names.every((name) => name !== undefined) ? names.join('/') : undefined;
};

const filesOf = (info: BencodedDict, name: string): readonly TorrentFile[] => {
  const listed = info.get('files');
  if (isList(listed)) {
    return listed.map((file, at) => {
      const bytes = isDict(file) ? sizeOf(file.get('length')) : undefined;
      const path = isDict(file) ? pathOf(file) : undefined;
      if (bytes === undefined || path === undefined) throw new Error(NOT_A_TORRENT);
      return { index: at + 1, path, bytes };
    });
  }

  const bytes = sizeOf(info.get('length'));
  if (bytes !== undefined) return [{ index: 1, path: name, bytes }];
  throw new Error(
    info.has('file tree')
      ? 'This torrent is of the newer kind only (BitTorrent v2), which aria2c cannot download.'
      : NOT_A_TORRENT,
  );
};

/** What `bytes` decode to and the spelling of its `info`, or a refusal anyone can read. */
const readInfo = (bytes: Uint8Array): Readonly<{ info: BencodedDict; raw: Uint8Array }> => {
  try {
    const whole = decodeBencode(bytes);
    const info = isDict(whole) ? whole.get('info') : undefined;
    const raw = rawEntries(bytes).get('info');
    if (isDict(info) && raw !== undefined) return { info, raw };
  } catch (cause) {
    throw new Error(NOT_A_TORRENT, { cause });
  }
  throw new Error(NOT_A_TORRENT);
};

/** Pure. What the torrent file `bytes` says. Throws when they are not one. */
export const parseTorrent = async (bytes: Uint8Array): Promise<Torrent> => {
  const { info, raw } = readInfo(bytes);
  // A torrent is named by the SHA-1 of its `info` exactly as it was written.
  const infoHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-1', raw.slice())));
  const name = textOf(info.get('name.utf-8')) ?? textOf(info.get('name')) ?? infoHash;
  return { infoHash, isPrivate: info.get('private') === 1, files: filesOf(info, name) };
};

const extensionOf = (path: string): string =>
  /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';

/** Names in the order people expect: episode 2 before episode 10. */
const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** A video, and the number it goes by in a list of the torrent's videos. */
type Numbered = Readonly<{ number: number; video: TorrentFile }>;

/** Pure. The videos in `torrent`, in the order they are listed and numbered for people. */
export const videosIn = (torrent: Torrent): readonly TorrentFile[] =>
  torrent.files
    .filter((file) => VIDEO_EXTENSIONS.has(extensionOf(file.path)))
    .toSorted((a, b) => byName.compare(a.path, b.path));

const sizeText = (bytes: number): string =>
  bytes < 1_000_000_000 ? megabytes(bytes) : gigabytes(bytes);

const shortened = (path: string): string =>
  path.length <= LISTED_NAME_LENGTH ? path : `${path.slice(0, LISTED_NAME_LENGTH - 1)}…`;

const listing = (videos: readonly Numbered[]): string => {
  const lines = videos.slice(0, LISTED).map(({ number, video }) =>
    `${number}. ${shortened(video.path)} (${sizeText(video.bytes)})`
  );
  const more = videos.length - lines.length;
  return [...lines, ...(more > 0 ? [`and ${more} more`] : [])].join('\n');
};

/** What `pick` picks: the video with that number, else every video with `pick` in its name. */
const matching = (videos: readonly Numbered[], pick: string): readonly Numbered[] => {
  const wanted = pick.toLowerCase();
  const numbered = /^\d+$/.test(wanted)
    ? videos.find(({ number }) => number === Number(wanted))
    : undefined;
  return numbered
    ? [numbered]
    : videos.filter(({ video }) => video.path.toLowerCase().includes(wanted));
};

/**
 * Pure. The video to fetch out of `torrent`. `pick` says which, by its number in the list or
 * by part of its name. Without it the choice has to be obvious: the only video, or one that
 * every other is under half the size of, which is a film beside its sample and extras. A
 * season is not, so it throws with the list to pick from.
 */
export const chooseVideo = (torrent: Torrent, pick?: string): TorrentFile => {
  const videos = videosIn(torrent).map((video, at) => ({ number: at + 1, video }));
  if (videos.length === 0) throw new Error('There is no video in this torrent.');

  const asked = pick?.trim() ?? '';
  if (asked !== '') {
    const [match, ...others] = matching(videos, asked);
    if (match === undefined) {
      throw new Error(`No video in this torrent matches "${asked}". It holds:\n${listing(videos)}`);
    }
    if (others.length === 0) return match.video;
    throw new Error(
      `${others.length + 1} videos in this torrent match "${asked}". Say more of the name, or ` +
        `give the number:\n${listing([match, ...others])}`,
    );
  }

  const [biggest, next] = videos.map(({ video }) => video).toSorted((a, b) => b.bytes - a.bytes);
  if (biggest !== undefined && (next === undefined || next.bytes * 2 < biggest.bytes)) {
    return biggest;
  }
  throw new Error(
    `This torrent holds ${videos.length} videos. Run the command again with the file option ` +
      `to say which, by its number or by part of its name:\n${listing(videos)}`,
  );
};

/** Pure. Throws for a video too big to fetch, which is known before any of it is. */
export const checkSize = (video: TorrentFile): void => {
  if (video.bytes <= MAX_VIDEO_BYTES) return;
  throw new Error(
    `This video is ${sizeText(video.bytes)}, and the most fetched from a torrent is ` +
      `${sizeText(MAX_VIDEO_BYTES)}.`,
  );
};

/** A file's name without its folders and extension. */
const titleOf = (path: string): string =>
  (path.split('/').at(-1) ?? '').replace(/\.[A-Za-z0-9]+$/, '') || 'Video';

/**
 * Pure. `video` out of `torrent` as the pipeline knows a video. The id names the file as well
 * as the torrent, so each video of a season is published as its own. Nothing says how long it
 * plays until it has been downloaded.
 */
export const torrentInfo = (url: string, torrent: Torrent, video: TorrentFile): VideoInfo => ({
  url,
  extractor: EXTRACTOR,
  id: `${torrent.infoHash}-${video.index}`,
  title: titleOf(video.path),
});

/** Pure. The file of `torrent` that `info` was made for. Throws when the torrent is another. */
export const videoOf = (info: VideoInfo, torrent: Torrent): TorrentFile => {
  const [, infoHash, index] = /^([0-9a-f]{40})-(\d+)$/.exec(info.id) ?? [];
  const video = infoHash === torrent.infoHash
    ? torrent.files.find((file) => file.index === Number(index))
    : undefined;
  if (video === undefined) {
    throw new Error('The torrent behind this link has changed. Run the command again.');
  }
  return video;
};

/**
 * Pure. What the downloaded video is called on disk. Made of the hash, the index and an
 * extension from a fixed list: a torrent's own names are whatever its maker typed, so none of
 * them is ever used as a path.
 */
export const fileName = (torrent: Torrent, video: TorrentFile): string =>
  `${EXTRACTOR}-${torrent.infoHash.slice(0, 12)}-${video.index}.${extensionOf(video.path)}`;

/** What Windows gives an adapter that asked for an address and got no answer. It leads nowhere. */
const SELF_ASSIGNED = '169.254.';

/**
 * Pure. The address torrents are tied to: the IPv4 address of the adapter named, or the
 * address itself when this PC has it. Throws when that adapter is not connected: the point
 * of naming one is that a torrent never goes out by another.
 */
export const adapterAddress = (adapter: string, addresses: readonly AdapterAddress[]): string => {
  const wanted = adapter.toLowerCase();
  const found = addresses.find(({ name, family, address }) =>
    family === 'IPv4' && !address.startsWith(SELF_ASSIGNED) &&
    (name.toLowerCase() === wanted || address === wanted)
  );
  if (found) return found.address;
  throw new Error(
    `Torrents are set to go through the network adapter "${adapter}" only, and it is not connected.`,
  );
};

/**
 * Shared by every invocation.
 *
 * `--no-conf`: the arguments built here are the whole story, whatever is in the user's aria2.conf.
 * `--bt-force-encryption`: peers are talked to through the protocol's encrypted handshake or
 * not at all, so whoever carries the traffic cannot read what is exchanged. A peer that only
 * speaks in the clear is passed over. It hides nothing from the peers themselves.
 * The rest keep it quiet: on success it prints nothing, and what it prints otherwise is why,
 * in plain text that can be passed on.
 */
const BASE_ARGS: readonly string[] = [
  '--no-conf',
  '--bt-force-encryption=true',
  '--enable-color=false',
  '--summary-interval=0',
  '--show-console-readout=false',
  '--download-result=hide',
  '--console-log-level=warn',
];

/**
 * Pure. Arguments that tie every socket aria2c opens to one address of this PC. Windows sends
 * what is bound to an adapter's address out of that adapter and no other, so a torrent tied to
 * the adapter a VPN is behind cannot leave by the ordinary one. Seen on 2026-12-21: tied to an
 * address that leads nowhere it reached no tracker, DHT node, peer or web seed, and tied to
 * one this PC does not have it would not start. IPv6 goes with it, since an IPv4 address says
 * nothing about where IPv6 would leave.
 */
const boundArgs = (address: string | undefined): string[] =>
  address === undefined ? [] : [`--interface=${address}`, '--disable-ipv6=true'];

/**
 * Pure. Arguments that fetch a torrent's file list from the peers sharing it, save it in
 * `dir` as `<info hash>.torrent`, and download nothing else. `magnet` is built here from a
 * parsed link, so it always starts `magnet:` and can never be read as an option. `address` is
 * the one of this PC that every connection is made from, when torrents are tied to an adapter.
 */
export const metadataArgs = (magnet: string, dir: string, address?: string): string[] => [
  ...BASE_ARGS,
  ...boundArgs(address),
  '--bt-metadata-only=true',
  '--bt-save-metadata=true',
  `--dir=${dir}`,
  magnet,
];

/** What one download is told. */
export type DownloadJob = Readonly<{
  /** The `.torrent` file to work from. */
  torrentPath: string;
  dir: string;
  /** The file wanted, by aria2c's number for it. */
  index: number;
  /** What it is saved as in `dir`. */
  name: string;
  /** Trackers to ask besides the torrent's own. */
  trackers: readonly string[];
  /** The address of this PC every connection is made from, when torrents are tied to an adapter. */
  address?: string;
}>;

/**
 * Pure. Arguments that download one file of a torrent into `dir` under `name`.
 *
 * `--seed-time=0`: it stops when the file is whole, where a torrent client would stay to share it.
 * `--bt-stop-timeout`: a torrent nobody is sharing ends, with an exit code that says so.
 * `--file-allocation=none`: nothing is written ahead of the download, which on Windows takes
 * as long as writing the file.
 */
export const downloadArgs = (job: DownloadJob): string[] => [
  ...BASE_ARGS,
  ...boundArgs(job.address),
  `--dir=${job.dir}`,
  `--select-file=${job.index}`,
  `--index-out=${job.index}=${job.name}`,
  '--seed-time=0',
  `--bt-stop-timeout=${STALL_TIMEOUT / SECOND}`,
  '--file-allocation=none',
  `--max-overall-upload-limit=${UPLOAD_LIMIT}`,
  ...(job.trackers.length > 0 ? [`--bt-tracker=${job.trackers.join(',')}`] : []),
  job.torrentPath,
];

/** aria2c's exit codes that say something a person can act on. */
const EXIT_UNFINISHED = 7;
const EXIT_DISK_FULL = 9;

/** What aria2c said on its way out. It writes its errors to stdout. */
const crashed = ({ code, stdout, stderr }: Outcome): string =>
  `${ARIA2C} exited with code ${code}\n${tail(stderr || stdout, 12)}`;

/** Pure. Why fetching a torrent's file list failed, for whoever asked. */
export const metadataFailure = (outcome: Outcome): string =>
  outcome.timedOut
    ? `Nobody sharing this torrent answered within ${span(METADATA_TIMEOUT)}. ` +
      'It may have no seeders left.'
    : crashed(outcome);

/** Pure. Why a download failed, for whoever asked. */
export const downloadFailure = (outcome: Outcome): string => {
  if (outcome.timedOut) {
    return `The torrent was still downloading after ${span(DOWNLOAD_TIMEOUT)}, ` +
      'which is as long as it gets.';
  }
  if (outcome.code === EXIT_UNFINISHED) {
    return `The download stopped: nothing arrived for ${span(STALL_TIMEOUT)}. ` +
      'The torrent may have no seeders left.';
  }
  if (outcome.code === EXIT_DISK_FULL) return 'The disk the bot downloads to is full.';
  return crashed(outcome);
};

/** The whole body of a response, refused past the size any real torrent file has. */
const torrentBody = async (response: Response): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength;
    if (total > MAX_TORRENT_FILE_BYTES) throw new Error(NOT_A_TORRENT);
    chunks.push(chunk);
  }

  const whole = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.byteLength;
  }
  return whole;
};

/**
 * A `.torrent` file from the web. Fetched from `address` when torrents are tied to an adapter:
 * the site a torrent file sits on learns who took it, as much as any peer does.
 */
const fetchTorrentFile = async (url: string, address?: string): Promise<Uint8Array> => {
  const href = parseHttpUrl(url);
  if (href === undefined) throw new Error(`Not an http(s) URL: ${url}`);

  const client = address === undefined
    ? undefined
    : Deno.createHttpClient({ localAddress: address });
  try {
    const response = await fetch(href, { client, signal: AbortSignal.timeout(FETCH_TIMEOUT) })
      .catch((cause) => {
        throw new Error('The torrent file could not be fetched.', { cause });
      });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `The torrent file could not be fetched: the site answered ${response.status}.`,
      );
    }
    return await torrentBody(response);
  } finally {
    client?.close();
  }
};

export const createTorrents = ({ trackers, adapter }: TorrentDeps): Torrents => {
  // A torrent file by the link it came from. Probing and downloading both need it, and from a
  // magnet link it takes seconds to minutes to arrive, so it is fetched once for the two.
  const torrentFiles = createMemo<Uint8Array>({ ttlMs: HOUR, errorTtlMs: MINUTE, maxEntries: 50 });

  // Looked up before every use and never kept: an adapter's address changes, and one that has
  // dropped must stop the next torrent rather than be remembered as it was.
  const address = (): string | undefined =>
    adapter === undefined ? undefined : adapterAddress(adapter, Deno.networkInterfaces());

  const aria2c = (args: readonly string[], timeoutMs: number): Promise<Outcome> =>
    execute(ARIA2C, args, { timeoutMs }).catch((cause) => {
      if (!(cause instanceof Deno.errors.NotFound)) throw cause;
      throw new Error(`Torrents need ${ARIA2C}, which is not installed where the bot runs.`, {
        cause,
      });
    });

  const fetchMetadata = (magnet: Magnet, from: string | undefined): Promise<Uint8Array> =>
    withTempDir(async (dir) => {
      const outcome = await aria2c(
        metadataArgs(fetchedMagnet(magnet, trackers), dir, from),
        METADATA_TIMEOUT,
      );
      if (!outcome.success) throw new Error(metadataFailure(outcome));
      return await Deno.readFile(join(dir, `${magnet.infoHash}.torrent`));
    });

  const torrentFile = async (url: string): Promise<Uint8Array> => {
    // Outside the memo, which would go on answering "not connected" for a minute after it is.
    const from = address();
    return await torrentFiles(url, () => {
      const magnet = parseMagnet(url);
      return magnet ? fetchMetadata(magnet, from) : fetchTorrentFile(url, from);
    });
  };

  return {
    probe: async (url, file) => {
      const torrent = await parseTorrent(await torrentFile(url));
      const video = chooseVideo(torrent, file);
      checkSize(video);
      return torrentInfo(url, torrent, video);
    },

    download: async (info, dir) => {
      const bytes = await torrentFile(info.url);
      const torrent = await parseTorrent(bytes);
      const video = videoOf(info, torrent);
      const name = fileName(torrent, video);

      await Deno.mkdir(dir, { recursive: true });
      const torrentPath = join(dir, `${torrent.infoHash}.torrent`);
      await Deno.writeFile(torrentPath, bytes);

      const outcome = await aria2c(
        downloadArgs({
          torrentPath,
          dir,
          index: video.index,
          name,
          trackers: torrent.isPrivate ? [] : trackers,
          address: address(),
        }),
        DOWNLOAD_TIMEOUT,
      );
      if (!outcome.success) throw new Error(downloadFailure(outcome));
      return join(dir, name);
    },
  };
};
