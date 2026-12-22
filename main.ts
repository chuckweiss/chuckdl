/** Composition root: the only module that reads the environment and wires the pieces together. */

import { adapterAddress, type Tied } from './src/adapter.ts';
import { createDiscordBot } from './src/bot.ts';
import { createChat } from './src/chat.ts';
import { loadConfig, logFilePath } from './src/config.ts';
import { DAY, HOUR, userMessage } from './src/format.ts';
import { createLogger } from './src/log.ts';
import { createMedia } from './src/media.ts';
import { sweepTempDirs } from './src/process.ts';
import { createR2Store } from './src/r2.ts';
import { createShare } from './src/share.ts';
import { createTorrents, PUBLIC_TRACKERS } from './src/torrent.ts';
import type { Logger } from './src/types.ts';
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

const sweepStaleTempDirs = async (log: Logger): Promise<void> => {
  try {
    const removed = await sweepTempDirs(STALE_TEMP_DIR);
    if (removed.length > 0) log.info(`removed stale temp directories: ${removed.join(', ')}`);
  } catch (error) {
    log.warn(`could not sweep stale temp directories: ${userMessage(error)}`);
  }
};

/** Said at start-up, so that a misspelled adapter shows in the log before the first use of it does. */
const reportAdapter = (what: Tied, adapter: string | undefined, log: Logger): void => {
  if (adapter === undefined) return;
  try {
    const address = adapterAddress(adapter, Deno.networkInterfaces(), what);
    log.info(
      `${what.toLowerCase()} go through the network adapter "${adapter}" only, now at ${address}`,
    );
  } catch (error) {
    log.warn(`${userMessage(error)} ${what} are refused until it is.`);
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

  reportAdapter('Downloads', config.media.adapter, log);
  reportAdapter('Torrents', config.torrentAdapter, log);
  const torrents = createTorrents({ trackers: PUBLIC_TRACKERS, adapter: config.torrentAdapter });
  const media = createMedia(config.media, torrents, log);
  const share = config.share && createShare({
    media,
    store: createR2Store(config.share),
    limitBytes: config.share.limitBytes,
    log,
  });
  if (!share) log.info('R2 is not configured: videos are uploaded to Discord instead of linked');

  const chat = config.chat && createChat(config.chat, log);
  log.info(
    config.chat
      ? `mentions are answered by ${config.chat.model}`
      : 'ANTHROPIC_API_KEY is not set: mentions are not answered',
  );

  keepYtDlpFresh(log);
  await createDiscordBot({ token: config.discordToken, media, share, chat, log }).start();
} catch (error) {
  // Caught here because the rejection listener above would only log it, and leave a process
  // that looks alive (the update timer keeps it running) but never answers.
  log.error('could not start', error);
  Deno.exit(1);
}
