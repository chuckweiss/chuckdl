import { assert, assertEquals, assertFalse, assertStringIncludes } from '@std/assert';
import { type Preview, previewPage } from './pages.ts';

const preview: Preview = {
  title: 'A video',
  videoUrl: 'https://v.example.com/video/youtube-abc.mp4',
  posterUrl: 'https://v.example.com/video/youtube-abc.jpg',
  width: 1920,
  height: 800,
};

/** Every `<meta property>` in document order, with its content attribute as written. */
const properties = (html: string): Array<readonly [string, string]> =>
  [...html.matchAll(/<meta property="([^"]*)" content="([^"]*)">/g)].map((
    [, property, content],
  ) => [property ?? '', content ?? ''] as const);

Deno.test('previewPage: the whole page, as Discord was seen to embed it', () => {
  assertEquals(
    previewPage(preview).replace(/<style>[^]*<\/style>\n/, ''),
    [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<title>A video</title>',
      '<meta property="og:type" content="video.other">',
      '<meta property="og:image" content="https://v.example.com/video/youtube-abc.jpg">',
      '<meta property="og:video" content="https://v.example.com/video/youtube-abc.mp4">',
      '<meta property="og:video:type" content="video/mp4">',
      '<meta property="og:video:width" content="1920">',
      '<meta property="og:video:height" content="800">',
      '</head>',
      '<body><main>',
      '<video controls playsinline preload="metadata" ' +
      'poster="https://v.example.com/video/youtube-abc.jpg" width="1920" height="800" ' +
      'src="https://v.example.com/video/youtube-abc.mp4"></video>',
      '<h1>A video</h1>',
      '<p><a href="https://v.example.com/video/youtube-abc.mp4" download>Download</a></p>',
      '</main></body>',
      '</html>',
      '',
    ].join('\n'),
  );
});

Deno.test('previewPage: no title and no description for Discord, which would frame the player in a card', () => {
  const names = properties(previewPage(preview)).map(([property]) => property);
  assertEquals(names, [
    'og:type',
    'og:image',
    'og:video',
    'og:video:type',
    'og:video:width',
    'og:video:height',
  ]);
  assertFalse(/og:title|og:description|name="description"|twitter:/.test(previewPage(preview)));
});

Deno.test('previewPage: every interpolated value is escaped', () => {
  const html = previewPage({
    ...preview,
    title: '"><script>alert(1)</script> & co',
    videoUrl: 'https://v.example.com/a.mp4?x=<y>&z="1"',
    posterUrl: 'https://v.example.com/a.jpg?a=1&b="2"',
  });
  const title = '&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; co';
  const video = 'https://v.example.com/a.mp4?x=&lt;y&gt;&amp;z=&quot;1&quot;';
  const poster = 'https://v.example.com/a.jpg?a=1&amp;b=&quot;2&quot;';

  assertFalse(html.includes('<script>'));
  assertFalse(html.includes('="1"') || html.includes('="2"'));
  assertStringIncludes(html, `<title>${title}</title>`);
  assertStringIncludes(html, `<h1>${title}</h1>`);
  const tags = new Map(properties(html));
  assertEquals(tags.get('og:video'), video);
  assertEquals(tags.get('og:image'), poster);
  assertStringIncludes(html, `poster="${poster}"`);
  assertStringIncludes(html, `src="${video}"`);
  assertStringIncludes(html, `<a href="${video}" download>`);
});

Deno.test('previewPage: no scripts and nothing loaded from anywhere but the store', () => {
  const html = previewPage(preview);
  assert(html.startsWith('<!doctype html>'));
  assertFalse(/<script|<link|<img|<iframe|@import|url\(/i.test(html));
  const addresses = [...html.matchAll(/https?:\/\/[^"<\s]+/g)].map(([address]) => address);
  assert(addresses.length > 0);
  for (const address of addresses) assert(address.startsWith('https://v.example.com/'), address);
});
