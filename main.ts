/** Composition root: the only module that reads the environment and wires the pieces together. */

import { createDiscordBot } from './src/bot.ts';
import { loadConfig } from './src/config.ts';
import { createHandler } from './src/http.ts';
import { createLogger } from './src/log.ts';
import { createMedia } from './src/media.ts';
import { createR2Storage } from './src/r2.ts';
import { createShare } from './src/share.ts';
import type { Logger, Media, PagesConfig, Share, ShareConfig } from './src/types.ts';
import { selfUpdate } from './src/ytdlp.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Sites break old yt-dlp releases all the time, so update on boot and daily, without a restart. */
const keepYtDlpFresh = (log: Logger): void => {
  const update = (): Promise<void> =>
    selfUpdate().then(
      (summary) => log.info(`yt-dlp: ${summary}`),
      (error) => log.warn(`yt-dlp self-update failed: ${error}`),
    );

  update();
  setInterval(update, DAY_MS);
};

/** Serves the link pages on loopback only: the Cloudflare Tunnel is the one way in from outside. */
const servePages = (pages: PagesConfig, share: Share, log: Logger): void => {
  Deno.serve({
    hostname: '127.0.0.1',
    port: pages.port,
    onListen: ({ hostname, port }) => log.info(`link pages on http://${hostname}:${port}`),
  }, createHandler({ share, key: pages.key, log }));
};

const startSharing = (config: ShareConfig, media: Media, log: Logger): Share => {
  const share = createShare({ media, storage: createR2Storage(config), log });
  if (config.pages) servePages(config.pages, share, log);
  return share;
};

const config = loadConfig(Deno.env.toObject());
const log = createLogger(config.logFile);

// Deno exits on an unhandled rejection. One stray promise must not take a long-running bot down.
globalThis.addEventListener('unhandledrejection', (event) => {
  event.preventDefault();
  log.error('unhandled rejection', event.reason);
});

const media = createMedia(config.media, log);
const share = config.share ? startSharing(config.share, media, log) : undefined;
if (!share) log.info('R2 is not configured: videos are uploaded to Discord instead of linked');

keepYtDlpFresh(log);
await createDiscordBot({ config, media, share, log }).start();
