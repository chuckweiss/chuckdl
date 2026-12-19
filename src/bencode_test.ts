import { assert, assertEquals, assertThrows } from '@std/assert';
import { type Bencoded, decodeBencode, isDict, isList, rawEntries, textOf } from './bencode.ts';
import { encodeBencode } from './torrent_fixture.ts';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A decoded value as plain JSON-like data, with strings as text, so it can be compared. */
const plain = (value: Bencoded): unknown => {
  if (isDict(value)) return Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]));
  if (isList(value)) return value.map(plain);
  return typeof value === 'number' ? value : textOf(value);
};

Deno.test('decodeBencode: integers, strings, lists and dictionaries', () => {
  const cases: readonly [string, unknown][] = [
    ['i42e', 42],
    ['i0e', 0],
    ['i-7e', -7],
    ['4:spam', 'spam'],
    ['0:', ''],
    // A string is counted in bytes, so a colon or an `e` inside it ends nothing.
    ['5:a:b e', 'a:b e'],
    ['le', []],
    ['l4:spami42ee', ['spam', 42]],
    ['de', {}],
    ['d3:bar4:spam3:fooi42ee', { bar: 'spam', foo: 42 }],
    ['d4:infod5:filesld6:lengthi5e4:pathl1:a1:beeeee', {
      info: { files: [{ length: 5, path: ['a', 'b'] }] },
    }],
    // What follows a complete value is ignored, as torrent clients do with a stray line break.
    ['i1e\n', 1],
  ];
  for (const [encoded, expected] of cases) {
    assertEquals(plain(decodeBencode(bytes(encoded))), expected, encoded);
  }
});

Deno.test('decodeBencode: a string is the bytes it is, whatever they are', () => {
  const hash = new Uint8Array([0, 255, 0x65, 0x3a, 128]);
  const decoded = decodeBencode(encodeBencode({ pieces: hash }));
  assert(isDict(decoded));
  assertEquals(decoded.get('pieces'), hash);
});

Deno.test('decodeBencode: a length too exact for a number is refused, not rounded', () => {
  assertEquals(decodeBencode(bytes('i9007199254740991e')), Number.MAX_SAFE_INTEGER);
  assertThrows(() => decodeBencode(bytes('i9007199254740993e')), Error, 'Not bencode');
});

Deno.test('decodeBencode: anything else is refused where it goes wrong', () => {
  const broken: readonly string[] = [
    '',
    'x',
    'i42',
    'ie',
    'i-e',
    '5:spam',
    '4spam',
    'l4:spam',
    'd3:foo',
    'di1e3:fooe',
    // A html page served where a torrent file was expected.
    '<!DOCTYPE html>',
  ];
  for (const encoded of broken) {
    assertThrows(() => decodeBencode(bytes(encoded)), Error, 'Not bencode', encoded);
  }
});

Deno.test('decodeBencode: nesting deep enough to overflow the stack is refused instead', () => {
  const deep = bytes(`${'l'.repeat(100_000)}${'e'.repeat(100_000)}`);
  assertThrows(() => decodeBencode(deep), Error, 'Not bencode');
  assertEquals(
    plain(decodeBencode(bytes(`${'l'.repeat(60)}${'e'.repeat(60)}`))) !== undefined,
    true,
  );
});

Deno.test('rawEntries: each value of the top dictionary, exactly as it was written', () => {
  // Keys out of order and an integer with a leading zero: decoding and encoding again would
  // tidy both, and the hash of a torrent's `info` is over what was written.
  const written = 'd4:infod4:name1:b1:ai007ee8:announce3:urle';
  const raw = rawEntries(bytes(written));
  assertEquals([...raw.keys()], ['info', 'announce']);
  assertEquals(new TextDecoder().decode(raw.get('info')), 'd4:name1:b1:ai007ee');
  assertEquals(new TextDecoder().decode(raw.get('announce')), '3:url');

  assertThrows(() => rawEntries(bytes('l4:spame')), Error, 'Not bencode');
  assertThrows(() => rawEntries(bytes('')), Error, 'Not bencode');
});

Deno.test('encodeBencode, the fixture: what it writes reads back the same', () => {
  const value = { b: [1, 'two', { c: -3 }], a: 'first' };
  // Keys are written sorted, which the format asks for.
  assertEquals(
    new TextDecoder().decode(encodeBencode(value)),
    'd1:a5:first1:bli1e3:twod1:ci-3eeee',
  );
  assertEquals(plain(decodeBencode(encodeBencode(value))), value);
});
