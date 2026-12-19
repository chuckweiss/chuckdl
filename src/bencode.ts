/** Bencode, the encoding a torrent file is written in: reading it, which is all a download needs. */

/**
 * A decoded value. A string stays the bytes it is, because a torrent keeps hashes in strings
 * as well as names. A dictionary's keys are read as text, which is what they always are.
 */
export type Bencoded = number | Uint8Array | readonly Bencoded[] | BencodedDict;

export type BencodedDict = ReadonlyMap<string, Bencoded>;

/** A value, and the offset just past the bytes it was spelled with. */
type Read<T> = Readonly<{ value: T; end: number }>;

/** One entry of a dictionary, and the bytes its value was spelled with: `[start, end)`. */
type Entry = Readonly<{ key: string; value: Bencoded; start: number; end: number }>;

/** Nobody's torrent nests this deep, and input that does would overflow the stack if followed. */
const MAX_DEPTH = 64;

const COLON = 0x3a;
const MINUS = 0x2d;
const INTEGER = 0x69;
const LIST = 0x6c;
const DICTIONARY = 0x64;
const END = 0x65;

const utf8 = new TextDecoder();

const fail = (at: number): never => {
  throw new Error(`Not bencode: unexpected data at byte ${at}`);
};

const isDigit = (byte: number | undefined): byte is number =>
  byte !== undefined && byte >= 0x30 && byte <= 0x39;

/** The digits at `at` as a number. More of them than a number holds exactly is refused. */
const readDigits = (bytes: Uint8Array, at: number): Read<number> => {
  let value = 0;
  let end = at;
  // The digit is taken out of its character code first: added whole, the sum can pass what a
  // number holds exactly before the subtraction brings it back.
  for (let byte = bytes[end]; isDigit(byte); byte = bytes[++end]) {
    value = value * 10 + (byte - 0x30);
  }
  if (end === at || !Number.isSafeInteger(value)) fail(at);
  return { value, end };
};

/** `i-42e`. */
const readInteger = (bytes: Uint8Array, at: number): Read<number> => {
  const negative = bytes[at + 1] === MINUS;
  const { value, end } = readDigits(bytes, at + (negative ? 2 : 1));
  if (bytes[end] !== END) fail(end);
  return { value: negative ? -value : value, end: end + 1 };
};

/** `4:spam`: a length, then that many bytes. A view of `bytes`, not a copy. */
const readString = (bytes: Uint8Array, at: number): Read<Uint8Array> => {
  const { value: length, end: colon } = readDigits(bytes, at);
  const start = colon + 1;
  const end = start + length;
  if (bytes[colon] !== COLON || end > bytes.length) fail(colon);
  return { value: bytes.subarray(start, end), end };
};

const readList = (bytes: Uint8Array, at: number, depth: number): Read<readonly Bencoded[]> => {
  const items: Bencoded[] = [];
  let next = at + 1;
  while (bytes[next] !== END) {
    const item = readValue(bytes, next, depth + 1);
    items.push(item.value);
    next = item.end;
  }
  return { value: items, end: next + 1 };
};

const readEntries = (bytes: Uint8Array, at: number, depth: number): Read<readonly Entry[]> => {
  const entries: Entry[] = [];
  let next = at + 1;
  while (bytes[next] !== END) {
    const key = readString(bytes, next);
    const { value, end } = readValue(bytes, key.end, depth + 1);
    entries.push({ key: utf8.decode(key.value), value, start: key.end, end });
    next = end;
  }
  return { value: entries, end: next + 1 };
};

const readValue = (bytes: Uint8Array, at: number, depth: number): Read<Bencoded> => {
  if (depth > MAX_DEPTH) fail(at);
  const byte = bytes[at];
  if (byte === INTEGER) return readInteger(bytes, at);
  if (byte === LIST) return readList(bytes, at, depth);
  if (byte === DICTIONARY) {
    const { value: entries, end } = readEntries(bytes, at, depth);
    return { value: new Map(entries.map(({ key, value }) => [key, value])), end };
  }
  // Past the end `byte` is undefined, and so no digit: a value cut short fails here.
  return isDigit(byte) ? readString(bytes, at) : fail(at);
};

/** Pure. The value `bytes` spell. Anything after it is ignored, as torrent clients do. */
export const decodeBencode = (bytes: Uint8Array): Bencoded => readValue(bytes, 0, 0).value;

/**
 * Pure. The bytes each value of the dictionary `bytes` spell was written with, by key. A
 * torrent is named by the hash of its `info` exactly as written, which decoding and encoding
 * again would not be sure to give back.
 */
export const rawEntries = (bytes: Uint8Array): ReadonlyMap<string, Uint8Array> => {
  if (bytes[0] !== DICTIONARY) fail(0);
  const { value: entries } = readEntries(bytes, 0, 0);
  return new Map(entries.map(({ key, start, end }) => [key, bytes.subarray(start, end)]));
};

export const isDict = (value: Bencoded | undefined): value is BencodedDict => value instanceof Map;

export const isList = (value: Bencoded | undefined): value is readonly Bencoded[] =>
  Array.isArray(value);

/** A string read as text, or nothing when `value` is not a string. */
export const textOf = (value: Bencoded | undefined): string | undefined =>
  value instanceof Uint8Array ? utf8.decode(value) : undefined;
