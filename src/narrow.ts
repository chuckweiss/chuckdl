/** Narrowing values we do not control: JSON from yt-dlp and ffprobe, URLs from users. */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A non-empty string, or nothing. */
export const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** A finite number above zero, or nothing. */
export const positive = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

/** Endings that routers and home or office networks give the machines inside them. */
const LOCAL_NAMES: readonly string[] = [
  'localhost',
  'local',
  'lan',
  'home',
  'corp',
  'internal',
  'intranet',
  'localdomain',
  'home.arpa',
];

/**
 * Pure. Whether an IPv4 address that starts `a.b` is this machine or a network of its own
 * and not the internet: loopback, the private blocks, the block carriers and VPNs share
 * (100.64/10), link-local, and everything from multicast up.
 */
const isLocalIpv4 = (a: number, b: number): boolean =>
  a === 0 || a === 10 || a === 127 ||
  (a === 100 && b >= 64 && b <= 127) ||
  (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) ||
  a >= 224;

/**
 * Pure. Whether `hostname`, as the URL parser spells it, is this machine or one on its own
 * network: a private or loopback address, a name without a dot, or a name with an ending
 * that only exists inside a network.
 *
 * The bot fetches whatever address it is given, for whoever may run its command, from inside
 * a home network. This keeps a link from pointing it at the router or a NAS. It reads the
 * link and nothing else: a public address that redirects inwards, or a public name that
 * resolves to a private address, gets past it.
 *
 * An IPv6 address is refused whatever it is. The URL parser writes one without a dot, telling
 * the private ones apart is more than it is worth, and nobody shares a video by one.
 */
export const isLocalHost = (hostname: string): boolean => {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  const [, a, b] = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(name) ?? [];
  if (a !== undefined && b !== undefined) return isLocalIpv4(Number(a), Number(b));
  if (!name.includes('.')) return true;
  return LOCAL_NAMES.some((ending) => name === ending || name.endsWith(`.${ending}`));
};

const parseWeb = (value: string): URL | undefined => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') ? url : undefined;
};

/**
 * Pure. Whether `value` is an http(s) link that leads into this network and not out to the
 * internet. Asked where a link comes in from outside, the command and yt-dlp's arguments,
 * and not by `parseHttpUrl`: the tests fetch from servers of their own on this machine.
 */
export const isLocalLink = (value: string): boolean => {
  const url = parseWeb(value);
  return url !== undefined && isLocalHost(url.hostname);
};

/**
 * `value` as a normalised http(s) URL, or nothing when it is not one.
 *
 * Everything downstream (yt-dlp, the log, replies, cache keys) gets this one spelling: the
 * URL parser has already dropped stray whitespace and line breaks, and the fragment goes too,
 * because a site never sees it and yt-dlp reads instructions of its own out of it.
 */
export const parseHttpUrl = (value: string): string | undefined => {
  const url = parseWeb(value);
  // A name without a dot is a machine on this network, never a video site.
  if (url === undefined || !url.hostname.includes('.')) return undefined;
  url.hash = '';
  return url.href;
};
