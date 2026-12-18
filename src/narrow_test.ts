import { assertEquals } from '@std/assert';
import { isRecord, parseHttpUrl, positive, text } from './narrow.ts';

Deno.test('isRecord, text and positive let through only what they name', () => {
  assertEquals([{}, { a: 1 }].map(isRecord), [true, true]);
  assertEquals([null, undefined, [], 'x', 1].map(isRecord), [false, false, false, false, false]);

  assertEquals(text('x'), 'x');
  assertEquals(['', 1, null, undefined, {}].map(text), Array(5).fill(undefined));

  assertEquals([1, 0.5].map(positive), [1, 0.5]);
  assertEquals([0, -1, NaN, Infinity, '1', null].map(positive), Array(6).fill(undefined));
});

Deno.test('parseHttpUrl', async (t) => {
  const cases: ReadonlyArray<readonly [string, string | undefined]> = [
    ['https://www.youtube.com/watch?v=abc', 'https://www.youtube.com/watch?v=abc'],
    ['http://example.com', 'http://example.com/'],
    ['  HTTPS://Example.COM/a b  ', 'https://example.com/a%20b'],
    // Line breaks would forge log lines; the URL parser drops them.
    ['https://example.com/a\nb\r\n', 'https://example.com/ab'],
    // The fragment never reaches a site, and yt-dlp reads instructions out of it.
    ['https://example.com/a?x=1#frag', 'https://example.com/a?x=1'],
    ['https://example.com/a#__youtubedl_smuggle=%7B%7D', 'https://example.com/a'],
    ['https://127.0.0.1:8080/a', 'https://127.0.0.1:8080/a'],
    // Not http(s).
    ['', undefined],
    ['cat videos', undefined],
    ['example.com/a', undefined],
    ['ftp://example.com/a', undefined],
    ['file:///C:/Windows/win.ini', undefined],
    ['javascript:alert(1)', undefined],
    ['--exec=calc.exe', undefined],
    // A name without a dot is a machine on this network.
    ['http://localhost:8787/a', undefined],
    ['http://nas/video.mp4', undefined],
    ['http://[::1]/a', undefined],
  ];
  for (const [given, expected] of cases) {
    await t.step(JSON.stringify(given), () => assertEquals(parseHttpUrl(given), expected));
  }
});
