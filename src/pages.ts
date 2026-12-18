/** Pure HTML for the link server: Open Graph for Discord's crawler, small pages for people. */

import { escape } from '@std/html';
import type { VideoInfo } from './types.ts';

/** Declared when the probe has no dimensions; Discord needs some to reserve the player. */
const FALLBACK_WIDTH = 1280;
const FALLBACK_HEIGHT = 720;

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; }
  main { max-width: 32rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; overflow-wrap: anywhere; }
  p { opacity: 0.7; }
`;

const meta = (property: string, content: string | number): string =>
  `<meta property="${property}" content="${escape(String(content))}">`;

const page = (title: string, head: readonly string[], body: string): string =>
  [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escape(title)}</title>`,
    ...head,
    `<style>${STYLE}</style>`,
    '</head>',
    `<body><main>${body}</main></body>`,
    '</html>',
    '',
  ].join('\n');

/** What Discord's crawler reads to embed the video inline. */
export const embedPage = (info: VideoInfo, videoUrl: string): string => {
  const [width, height] = info.width && info.height
    ? [info.width, info.height]
    : [FALLBACK_WIDTH, FALLBACK_HEIGHT];
  const tags = [
    meta('og:type', 'video.other'),
    meta('og:title', info.title),
    ...(info.thumbnail ? [meta('og:image', info.thumbnail)] : []),
    meta('og:video', videoUrl),
    meta('og:video:type', 'video/mp4'),
    meta('og:video:width', width),
    meta('og:video:height', height),
  ];
  return page(
    info.title,
    tags,
    `<h1>${escape(info.title)}</h1><p><a href="${escape(videoUrl)}">Watch the video</a></p>`,
  );
};

/** Shown to people while the video is downloaded; reloads itself until it redirects. */
export const processingPage = (info: Pick<VideoInfo, 'title'>, refreshSeconds: number): string =>
  page(
    info.title,
    [`<meta http-equiv="refresh" content="${Math.max(1, Math.round(refreshSeconds))}">`],
    `<h1>${escape(info.title)}</h1><p>Preparing the video. This page reloads by itself.</p>`,
  );

export const errorPage = (message: string): string =>
  page(
    'Video unavailable',
    [],
    `<h1>Video unavailable</h1><p>${escape(message)}</p>`,
  );
