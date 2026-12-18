import { assert, assertEquals, assertFalse, assertStringIncludes } from '@std/assert';
import { embedPage, errorPage, processingPage } from './pages.ts';
import type { VideoInfo } from './types.ts';

const info: VideoInfo = {
  url: 'https://www.youtube.com/watch?v=abc',
  extractor: 'youtube',
  id: 'abc',
  title: 'A video',
  thumbnail: 'https://i.ytimg.com/vi/abc/maxresdefault.jpg',
  width: 1920,
  height: 1080,
};

/** Every `og:*` property in document order, with its content attribute as written. */
const ogTags = (html: string): Array<readonly [string, string]> =>
  [...html.matchAll(/<meta property="(og:[^"]*)" content="([^"]*)">/g)].map((
    [, property, content],
  ) => [property ?? '', content ?? ''] as const);

Deno.test('embedPage: exactly the Open Graph tags Discord needs', () => {
  assertEquals(ogTags(embedPage(info, 'https://v.example.com/youtube-abc.mp4')), [
    ['og:type', 'video.other'],
    ['og:title', 'A video'],
    ['og:image', 'https://i.ytimg.com/vi/abc/maxresdefault.jpg'],
    ['og:video', 'https://v.example.com/youtube-abc.mp4'],
    ['og:video:type', 'video/mp4'],
    ['og:video:width', '1920'],
    ['og:video:height', '1080'],
  ]);
});

Deno.test('embedPage: no thumbnail means no og:image; no dimensions means 1280x720', () => {
  const cases: ReadonlyArray<Partial<VideoInfo>> = [
    { thumbnail: undefined, width: undefined, height: undefined },
    { thumbnail: undefined, width: 640, height: undefined },
  ];
  for (const overrides of cases) {
    const tags = new Map(ogTags(embedPage({ ...info, ...overrides }, 'https://v/x.mp4')));
    assertFalse(tags.has('og:image'));
    assertEquals(tags.get('og:video:width'), '1280');
    assertEquals(tags.get('og:video:height'), '720');
  }
});

Deno.test('embedPage: every interpolated value is escaped', () => {
  const hostile: VideoInfo = {
    ...info,
    title: '"><script>alert(1)</script>',
    thumbnail: 'https://x.test/a.jpg?a=1&b="2"',
  };
  const html = embedPage(hostile, 'https://v.example.com/a.mp4?x=<y>');
  assertFalse(html.includes('<script>'));
  assertFalse(html.includes('="2"'));
  const tags = new Map(ogTags(html));
  assertEquals(tags.get('og:title'), '&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
  assertEquals(tags.get('og:image'), 'https://x.test/a.jpg?a=1&amp;b=&quot;2&quot;');
  assertEquals(tags.get('og:video'), 'https://v.example.com/a.mp4?x=&lt;y&gt;');
  assertStringIncludes(html, '<title>&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>');
});

Deno.test('processingPage: refreshes itself and shows the escaped title', () => {
  const html = processingPage({ ...info, title: 'Tom & <Jerry>' }, 3);
  assertStringIncludes(html, '<meta http-equiv="refresh" content="3">');
  assertStringIncludes(html, '<h1>Tom &amp; &lt;Jerry&gt;</h1>');
  assertEquals(ogTags(html), []);
});

Deno.test('errorPage: shows the escaped message and does not refresh', () => {
  const html = errorPage('ERROR: <b>gone</b>');
  assertStringIncludes(html, 'ERROR: &lt;b&gt;gone&lt;/b&gt;');
  assertFalse(html.includes('http-equiv="refresh"'));
});

Deno.test('pages: no scripts and no external assets', () => {
  for (
    const html of [embedPage(info, 'https://v/x.mp4'), processingPage(info, 3), errorPage('x')]
  ) {
    assertFalse(/<script|<link|<img|src=/i.test(html));
    assert(html.startsWith('<!doctype html>'));
  }
});
