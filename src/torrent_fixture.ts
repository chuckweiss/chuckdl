/**
 * Test support: writing torrent files. The bot only ever reads them, so nothing outside the
 * tests imports this.
 */

/** What can be written as bencode. Text is written as its UTF-8. */
export type Encodable =
  | number
  | string
  | Uint8Array
  | readonly Encodable[]
  | { readonly [key: string]: Encodable };

const utf8 = new TextEncoder();

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const whole = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.byteLength;
  }
  return whole;
};

/** Pure. `value` as bencode, with dictionary keys in the sorted order the format asks for. */
export const encodeBencode = (value: Encodable): Uint8Array => {
  if (typeof value === 'number') return utf8.encode(`i${value}e`);
  if (typeof value === 'string') return encodeBencode(utf8.encode(value));
  if (value instanceof Uint8Array) return concat([utf8.encode(`${value.byteLength}:`), value]);
  if (Array.isArray(value)) {
    return concat([utf8.encode('l'), ...value.map(encodeBencode), utf8.encode('e')]);
  }
  const entries = Object.entries(value).toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return concat([
    utf8.encode('d'),
    ...entries.flatMap(([key, item]) => [encodeBencode(key), encodeBencode(item)]),
    utf8.encode('e'),
  ]);
};

/** One file to put in a torrent. Its `data` is what is shared; `bytes` alone only claims a size. */
export type FixtureFile =
  & Readonly<{ path: string }>
  & (Readonly<{ data: Uint8Array }> | Readonly<{ bytes: number }>);

export type FixtureTorrent = Readonly<{
  /** The folder's name, or the file's own when `files` is left out. */
  name: string;
  /** Leave out for a torrent of one file, which is then `single`. */
  files?: readonly FixtureFile[];
  single?: FixtureFile;
  announce?: string;
  isPrivate?: boolean;
  pieceLength?: number;
}>;

const sizeOf = (file: FixtureFile): number => 'data' in file ? file.data.byteLength : file.bytes;

/**
 * The SHA-1 of each `pieceLength` bytes of the files laid end to end, which is what a client
 * checks a download against. Files that only claim a size count as zeros.
 */
const piecesOf = async (
  files: readonly FixtureFile[],
  pieceLength: number,
): Promise<Uint8Array> => {
  const whole = concat(
    files.map((file) => 'data' in file ? file.data : new Uint8Array(file.bytes)),
  );
  const hashes: Uint8Array[] = [];
  for (let at = 0; at < whole.byteLength; at += pieceLength) {
    const piece = whole.slice(at, at + pieceLength);
    hashes.push(new Uint8Array(await crypto.subtle.digest('SHA-1', piece)));
  }
  return concat(hashes);
};

/** A torrent file for `torrent`, real enough for aria2c to share and to download. */
export const torrentFile = async (torrent: FixtureTorrent): Promise<Uint8Array> => {
  const pieceLength = torrent.pieceLength ?? 16 * 1024;
  const files = torrent.files ?? (torrent.single ? [torrent.single] : []);
  const layout: { readonly [key: string]: Encodable } = torrent.files
    ? {
      files: torrent.files.map((file) => ({ length: sizeOf(file), path: file.path.split('/') })),
    }
    : { length: files.reduce((total, file) => total + sizeOf(file), 0) };

  return encodeBencode({
    ...(torrent.announce === undefined ? {} : { announce: torrent.announce }),
    info: {
      ...layout,
      name: torrent.name,
      'piece length': pieceLength,
      pieces: await piecesOf(files, pieceLength),
      ...(torrent.isPrivate ? { private: 1 } : {}),
    },
  });
};
