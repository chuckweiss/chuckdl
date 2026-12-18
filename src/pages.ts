/** Pure HTML for the page a shared link points at: Open Graph for Discord, a player for people. */

import { escape } from '@std/html';

/** What the page of one video shows. Both addresses are public. */
export type Preview = Readonly<{
  title: string;
  videoUrl: string;
  posterUrl: string;
  /** Of the video as displayed. Discord reserves the player's shape from them. */
  width: number;
  height: number;
}>;

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; }
  main { max-width: 64rem; padding: 1rem; text-align: center; }
  video { max-width: 100%; max-height: 80vh; width: auto; height: auto; background: #000; }
  h1 { font-size: 1.25rem; overflow-wrap: anywhere; }
`;

const meta = (property: string, content: string | number): string =>
  `<meta property="${property}" content="${escape(String(content))}">`;

/**
 * Pure. The page stored next to a video, and the link that gets posted.
 *
 * Discord reads the head. A link to the mp4 itself gets no thumbnail above about 40 MB and no
 * player at all at 243 MB; a link to this page gets both. There is no `og:title` and no
 * description on purpose: without them Discord draws a bare player with the poster in it,
 * with them a framed card around it.
 *
 * The body is for a person who opens the link: the video, its title and a way to save it.
 */
export const previewPage = ({ title, videoUrl, posterUrl, width, height }: Preview): string => {
  const video = escape(videoUrl);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escape(title)}</title>`,
    meta('og:type', 'video.other'),
    meta('og:image', posterUrl),
    meta('og:video', videoUrl),
    meta('og:video:type', 'video/mp4'),
    meta('og:video:width', width),
    meta('og:video:height', height),
    `<style>${STYLE}</style>`,
    '</head>',
    '<body><main>',
    `<video controls playsinline preload="metadata" poster="${escape(posterUrl)}" ` +
    `width="${width}" height="${height}" src="${video}"></video>`,
    `<h1>${escape(title)}</h1>`,
    `<p><a href="${video}" download>Download</a></p>`,
    '</main></body>',
    '</html>',
    '',
  ].join('\n');
};
