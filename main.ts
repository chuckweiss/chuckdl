/** Composition root: the only module that reads the environment and wires the pieces together. */

import { createDiscordBot } from './src/bot.ts';
import { loadConfig, logFilePath } from './src/config.ts';
import { DAY, HOUR, userMessage } from './src/format.ts';
import { createPageHandler } from './src/http.ts';
import { createLogger } from './src/log.ts';
import { createMedia } from './src/media.ts';
import { sweepTempDirs } from './src/process.ts';
import { createR2Store } from './src/r2.ts';
import { createShare } from './src/share.ts';
import type { Logger, PagesConfig, Share } from './src/types.ts';
import { selfUpdate } from './src/ytdlp.ts';

/** No job lasts this long, so a temp directory this old belongs to a run that is gone. */
const STALE_TEMP_DIR = HOUR;

/** Sites break old yt-dlp releases all the time, so update on boot and daily, without a restart. */
const keepYtDlpFresh = (log: Logger): void => {
  const update = (): Promise<void> =>
    selfUpdate().then(
      (summary) => log.info(`yt-dlp: ${summary}`),
      (error) => log.warn(`yt-dlp self-update failed: ${userMessage(error)}`),
    );

  update();
  setInterval(update, DAY);
};

/** Serves the link pages on loopback only: the Cloudflare Tunnel is the one way in from outside. */
const servePages = (pages: PagesConfig, share: Share, log: Logger): void => {
  Deno.serve({
    hostname: '127.0.0.1',
    port: pages.port,
    onListen: ({ hostname, port }) => log.info(`link pages on http://${hostname}:${port}`),
  }, createPageHandler({ share, key: pages.key, log }));
};

const sweepStaleTempDirs = async (log: Logger): Promise<void> => {
  try {
    const removed = await sweepTempDirs(STALE_TEMP_DIR);
    if (removed.length > 0) log.info(`removed stale temp directories: ${removed.join(', ')}`);
  } catch (error) {
    log.warn(`could not sweep stale temp directories: ${userMessage(error)}`);
  }
};

const env = Deno.env.toObject();
// First of all, so that everything after it, a bad configuration included, has somewhere to be reported.
const log = createLogger(logFilePath(env));

// Deno exits on an unhandled rejection. One stray promise must not take a long-running bot down.
globalThis.addEventListener('unhandledrejection', (event) => {
  event.preventDefault();
  log.error('unhandled rejection', event.reason);
});

// An exception nobody caught does end the process, and without this it would end it silently:
// under the scheduled task there is no console to read the reason from.
globalThis.addEventListener('error', (event) => {
  event.preventDefault();
  log.error('uncaught exception', event.error);
  Deno.exit(1);
});

try {
  const config = loadConfig(env);
  await sweepStaleTempDirs(log);

  const media = createMedia(config.media, log);
  const share = config.share &&
    createShare({ media, codec: config.media.codec, store: createR2Store(config.share), log });
  if (share && config.share?.pages) servePages(config.share.pages, share, log);
  if (!share) log.info('R2 is not configured: videos are uploaded to Discord instead of linked');

  keepYtDlpFresh(log);
  await createDiscordBot({ token: config.discordToken, media, share, log }).start();
} catch (error) {
  // Caught here because the rejection listener above would only log it, and leave a process
  // that looks alive (the page server and the update timer keep it running) but never answers.
  log.error('could not start', error);
  Deno.exit(1);
}
