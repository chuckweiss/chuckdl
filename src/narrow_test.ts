import { assertEquals } from '@std/assert';
import { isLocalHost, isLocalLink, isRecord, parseHttpUrl, positive, text } from './narrow.ts';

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

Deno.test('isLocalHost: this machine and its own network, as the URL parser spells a host', async (t) => {
  const cases: ReadonlyArray<readonly [string, boolean]> = [
    // The internet.
    ['www.youtube.com', false],
    ['example.com.', false],
    ['1.1.1.1', false],
    ['8.8.8.8', false],
    ['100.63.255.255', false],
    ['100.128.0.1', false],
    ['172.15.0.1', false],
    ['172.32.0.1', false],
    ['192.167.1.1', false],
    ['169.253.1.1', false],
    ['223.255.255.255', false],
    // A name that only looks like one of the endings.
    ['mylocal.com', false],
    ['lan.example.org', false],
    ['home.example', false],
    // This machine.
    ['127.0.0.1', true],
    ['127.255.255.254', true],
    ['0.0.0.0', true],
    ['localhost', true],
    ['LOCALHOST.', true],
    ['app.localhost', true],
    // Its network.
    ['10.0.0.1', true],
    ['172.16.0.1', true],
    ['172.31.255.255', true],
    ['192.168.1.1', true],
    ['192.168.1.1.', true],
    ['169.254.169.254', true],
    ['100.64.0.1', true],
    ['100.127.255.255', true],
    ['224.0.0.1', true],
    ['255.255.255.255', true],
    ['nas', true],
    ['printer.local', true],
    ['router.lan', true],
    ['pc.home', true],
    ['wiki.corp', true],
    ['build.internal', true],
    ['gw.home.arpa', true],
    ['home.arpa', true],
    // Every IPv6 address, private or not.
    ['[::1]', true],
    ['[fe80::1]', true],
    ['[2606:4700:4700::1111]', true],
  ];
  for (const [host, expected] of cases) {
    await t.step(host, () => assertEquals(isLocalHost(host), expected));
  }
});

Deno.test('isLocalLink: an http(s) link into this network, however its address is written', async (t) => {
  const cases: ReadonlyArray<readonly [string, boolean]> = [
    ['https://www.youtube.com/watch?v=abc', false],
    ['https://example.com/clip.mp4', false],
    ['http://93.184.216.34/clip.mp4', false],
    // Not a web link at all, so it is refused for that and not for this.
    ['', false],
    ['cat videos', false],
    ['ftp://192.168.1.1/a', false],
    ['magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10', false],
    ['http://192.168.1.1/', true],
    ['http://192.168.1.1:8080/cam.mp4', true],
    ['https://user:pw@10.0.0.5/a', true],
    ['http://localhost:8787/a', true],
    ['http://nas/video.mp4', true],
    ['http://printer.local/', true],
    ['http://[::1]/a', true],
    // The URL parser reads all of these as 127.0.0.1.
    ['http://2130706433/', true],
    ['http://0x7f000001/', true],
    ['http://0x7f.1/', true],
    ['http://127.1/', true],
    ['http://0177.0.0.1/', true],
    ['  HTTP://127.0.0.1/a  ', true],
  ];
  for (const [given, expected] of cases) {
    await t.step(JSON.stringify(given), () => assertEquals(isLocalLink(given), expected));
  }
});
