/**
 * The Discord side: one `/dl` slash command, answered by downloading a video and attaching
 * it or its animation, or linking to it when it is too big to attach and link sharing is set up.
 * A download that failed is answered with a button that asks for it again.
 * And, when a chat model is set up, messages that mention the bot, answered by it.
 *
 * The command definition, request parsing and reply text are data and plain functions;
 * `createDiscordBot` only wires discordeno's events to them.
 */

import type { RetryOptions } from '@std/async';
import {
  ApplicationCommandOptionTypes,
  ApplicationCommandTypes,
  ApplicationFlags,
  ButtonStyles,
  createBot,
  createDesiredPropertiesObject,
  type CreateSlashApplicationCommand,
  DiscordApplicationIntegrationType,
  DiscordInteractionContextType,
  Intents,
  type InteractionCallbackData,
  InteractionTypes,
  MessageComponentTypes,
  MessageFlags,
} from 'discordeno';
import { uploadBudget } from './budget.ts';
import { MESSAGE_LIMIT, MINUTE, SECOND, seconds, span, truncate, userMessage } from './format.ts';
import { answerMention, HISTORY_MESSAGES, isMention, lineOf } from './mention.ts';
import { isLocalLink, isRecord, parseHttpUrl, positive } from './narrow.ts';
import { attachmentOf, withTempDir } from './process.ts';
import { retrying } from './retry.ts';
import { atSpeed, MAX_SPEED, MIN_SPEED, NORMAL_SPEED, parseSpeed } from './speed.ts';
import { isTorrentLink, parseMagnetLink, shortLink } from './torrent.ts';
import type { Attachment, Chat, Fits, Logger, Media, Share } from './types.ts';

export type BotDeps = Readonly<{
  token: string;
  media: Media;
  share?: Share;
  /** Answers messages that mention the bot. Without it they are not listened for at all. */
  chat?: Chat;
  log: Logger;
}>;

export type DiscordBot = Readonly<{
  /** Connects to Discord, trying again for a while when it cannot be reached. */
  start: () => Promise<void>;
}>;

/**
 * How the result is delivered. `link` is the video at its best: posted as a file when Discord
 * takes one that size here, and as a link to it in the store when not. `file` is always a
 * file, made smaller until Discord takes it. `gif` is the animation, a file or a link as for
 * `link`.
 */
export type Mode = 'link' | 'file' | 'gif';

/**
 * A validated `/dl` invocation. `url` is a web link or a magnet link. `speed` is how fast the
 * result plays: 1 is as it was made. `file` says which video of a torrent that holds several.
 */
export type DlRequest = Readonly<{ url: string; mode: Mode; speed: number; file?: string }>;

export type ParseResult =
  | Readonly<{ ok: true; request: DlRequest }>
  | Readonly<{ ok: false; message: string }>;

/** The parts of discordeno's interaction data that `/dl` reads. */
export type CommandData = Readonly<{
  name: string;
  options?: readonly Readonly<{ name: string; value?: string | number | boolean }>[];
}>;

/**
 * Requests that failed, kept so that the button under the failure can ask for them again. A
 * button carries 100 characters, which is less than many a link is long, so it carries an id
 * and the request waits here. A restart forgets them, and their buttons say so when pressed.
 */
export type Retries = Readonly<{
  /** Keeps `request` and resolves to the id its button carries. */
  keep: (request: DlRequest) => string;
  /** The request `id` stands for, once: the button is spent with the press. */
  take: (id: string) => DlRequest | undefined;
}>;

/** What answering a `/dl`, or a press of the button under a failed one, works with. */
export type DlDeps = Pick<BotDeps, 'media' | 'share' | 'log'> & Readonly<{ retries: Retries }>;

/**
 * The slice of a discordeno interaction that answering `/dl` needs, so the whole flow can
 * run against a fake.
 */
export type Responder = Readonly<{
  /** The most Discord takes as one file in a reply to this interaction, in bytes. */
  uploadLimitBytes: number;
  /**
   * Acknowledges with a public message that says the work has begun, to be replaced by `edit`:
   * Discord's "thinking…" for a command, and for a button the message it is under.
   */
  defer: () => Promise<unknown>;
  edit: (data: InteractionCallbackData) => Promise<unknown>;
  /** Answers right away, visible only to the user who ran the command. */
  respondPrivately: (data: InteractionCallbackData) => Promise<unknown>;
}>;

const COMMAND_NAME = 'dl';

const MODE_LABELS: Readonly<Record<Mode, string>> = {
  link: 'File, or a link when it is too big for one',
  file: 'File, made smaller when it is too big',
  gif: 'Silent looping GIF',
};

/**
 * What a file may weigh when an interaction does not say, which Discord's documentation
 * says it always does: 10 MiB.
 */
export const ASSUMED_UPLOAD_LIMIT = 10 * 1024 * 1024;

/**
 * Pure. The most Discord takes as one file in a reply to `interaction`, in bytes, read from
 * the payload as Discord sent it. It goes by the server's boosts and the user's Nitro, so
 * each interaction states its own.
 */
export const uploadLimitOf = (interaction: unknown): number =>
  (isRecord(interaction) ? positive(interaction.attachment_size_limit) : undefined) ??
    ASSUMED_UPLOAD_LIMIT;

/** Replies never ping anyone, whatever a video title says. */
const NO_MENTIONS = { parse: [] };

/** An answer pings the one it answers, and nobody a chat model happens to name. */
const ONLY_THE_ASKER = { parse: [], repliedUser: true };

/**
 * Pure. Whether Discord hands this application the text of messages that do not mention it,
 * going by the flags of the application: the "Message Content Intent" switch of the Developer
 * Portal sets one of two, by whether the bot is verified.
 */
export const readsEveryMessage = (flags: number | undefined): boolean =>
  ((flags ?? 0) &
    (ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited)) !== 0;

/** The modes on offer: a link needs link sharing. */
const modesFor = (canShare: boolean): readonly Mode[] =>
  canShare ? ['link', 'file', 'gif'] : ['file', 'gif'];

const defaultMode = (canShare: boolean): Mode => canShare ? 'link' : 'file';

const isMode = (value: unknown, canShare: boolean): value is Mode =>
  modesFor(canShare).some((mode) => mode === value);

/** Global commands, installable to guilds and users, usable everywhere. */
export const commandsFor = (canShare: boolean): CreateSlashApplicationCommand[] => [{
  name: COMMAND_NAME,
  description: 'Download a video',
  type: ApplicationCommandTypes.ChatInput,
  integrationTypes: [
    DiscordApplicationIntegrationType.GuildInstall,
    DiscordApplicationIntegrationType.UserInstall,
  ],
  contexts: [
    DiscordInteractionContextType.Guild,
    DiscordInteractionContextType.BotDm,
    DiscordInteractionContextType.PrivateChannel,
  ],
  options: [
    {
      name: 'url',
      description: 'Link to the video, or a magnet link',
      type: ApplicationCommandOptionTypes.String,
      required: true,
    },
    {
      name: 'as',
      description: `How to send it (default: ${MODE_LABELS[defaultMode(canShare)].toLowerCase()})`,
      type: ApplicationCommandOptionTypes.String,
      required: false,
      choices: modesFor(canShare).map((mode) => ({ name: MODE_LABELS[mode], value: mode })),
    },
    {
      name: 'speed',
      description:
        `How fast it plays, from ${MIN_SPEED} to ${MAX_SPEED} (default: ${NORMAL_SPEED})`,
      type: ApplicationCommandOptionTypes.Number,
      required: false,
      // Discord's own check, so a number out of range is refused before it is sent.
      minValue: MIN_SPEED,
      maxValue: MAX_SPEED,
    },
    {
      name: 'file',
      description: 'Which video of a torrent with several: its number, or part of its name',
      type: ApplicationCommandOptionTypes.String,
      required: false,
    },
  ],
}];

/** Turns `/dl` options into a request, or into a message for the user explaining what is wrong. */
export const parseRequest = (data: CommandData, canShare: boolean): ParseResult => {
  const option = (name: string) =>
    data.options?.find((candidate) => candidate.name === name)?.value;

  const given = option('url');
  if (typeof given === 'string' && isLocalLink(given)) {
    // With no list of sites, this is the one thing a link may not be: a way into the network
    // the bot runs in, for whoever can run its command.
    return {
      ok: false,
      message: 'That address is on a private network, and the bot only fetches from the internet.',
    };
  }
  const url = typeof given === 'string' ? parseHttpUrl(given) ?? parseMagnetLink(given) : undefined;
  if (url === undefined) {
    return {
      ok: false,
      message: 'That is not a link. Give a URL starting with https://, or a magnet link.',
    };
  }

  const mode = option('as') ?? defaultMode(canShare);
  if (!isMode(mode, canShare)) {
    // Discord caches command definitions, so a client may still offer `link` after sharing
    // was turned off.
    return {
      ok: false,
      message: mode === 'link'
        ? `Link sharing is not set up on this bot. Use \`as: ${MODE_LABELS.file}\` instead.`
        : `Unknown option \`as: ${String(mode)}\`.`,
    };
  }

  const asked = option('speed');
  const speed = asked === undefined ? NORMAL_SPEED : parseSpeed(asked);
  if (speed === undefined) {
    return {
      ok: false,
      message: `The speed has to be a number from ${MIN_SPEED} to ${MAX_SPEED}.`,
    };
  }

  const named = option('file');
  const file = typeof named === 'string' && named.trim() !== '' ? named.trim() : undefined;
  if (file !== undefined && !isTorrentLink(url)) {
    // Said now, because anywhere else it would be ignored without a word.
    return {
      ok: false,
      message: 'The file option picks a video out of a torrent, and that link is not one.',
    };
  }

  return { ok: true, request: { url, mode, speed, ...(file === undefined ? {} : { file }) } };
};

/**
 * What Discord acts on inside the text of a masked link, and what stands in for it. Nothing
 * can be escaped there: Discord prints a backslash in link text instead of obeying it. So
 * each of these becomes a character that looks the same and means nothing. A lone `|` or
 * `~` formats nothing and stays. Each was checked in the client on 2026-12-18.
 */
const LOOKALIKES: Readonly<Record<string, string>> = {
  '*': '∗',
  '_': 'ˍ',
  '`': 'ˋ',
  '||': 'ǀǀ',
  '~~': '∼∼',
  // An unmatched `[` starts the link over from there.
  '[': '(',
  ']': ')',
  // `<@id>`, `<#id>` and `<:name:id>` are mentions and custom emoji: see `linkText`.
  '<': '‹',
  '>': '›',
};

/**
 * Every code point that only an emoji has: the pictures, and what turns other text into one
 * (flag letters, skin tones, the emoji-style selector, the keycap, flag tags), each with the
 * joiner in front of it that combines emoji. A joiner between letters stays, since Indic
 * scripts shape letters with it, and so do the digits of a keycap.
 */
const EMOJI =
  /\u200D?[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u{FE0F}\u{20E3}\u{E0020}-\u{E007F}]/gu;

/**
 * A title as it can stand in `[…](url)`, on one line. Discord shows the whole link as raw
 * text when its text holds an emoji, a mention or a web address, so emoji are dropped,
 * `@everyone` loses its `@`, and an address loses the `http://` that makes it one. The
 * video plays either way; this keeps the message tidy.
 */
export const linkText = (title: string): string =>
  title
    .replace(EMOJI, '')
    .replace(/https?:\/\//gi, '')
    .replace(/@(?=everyone|here)/g, '')
    .replace(/[*_`[\]<>]|\|\||~~/g, (match) => LOOKALIKES[match] ?? match)
    .replace(/\s+/g, ' ')
    .trim();

/** `[title](url)`: a masked link, which Discord follows to the player it shows inline. */
export const linkReply = (title: string, url: string): string => {
  const budget = MESSAGE_LIMIT - url.length - '[]()'.length;
  return `[${truncate(linkText(title) || 'Video', budget)}](${url})`;
};

/** What discordeno's REST errors keep in `cause`: Discord's status and response body. */
const restFailure = (error: unknown): Record<string, unknown> | undefined =>
  error instanceof Error && isRecord(error.cause) ? error.cause : undefined;

/**
 * Worth another try: a 5xx from Discord, or no answer at all, which discordeno reports as
 * status 999. Never a 4xx such as 413, and never an error that did not come from a request.
 */
export const isTransient = (error: unknown): boolean => {
  const status = restFailure(error)?.status;
  return typeof status === 'number' && status >= 500;
};

/** Discord refused an upload for its size: HTTP 413, or JSON error code 40005. */
export const isTooLarge = (error: unknown): boolean => {
  const failure = restFailure(error);
  if (failure?.status === 413) return true;
  return typeof failure?.body === 'string' && /"code"\s*:\s*40005\b/.test(failure.body);
};

/** `Failed to download <url>` and the error's own message in a code block, within Discord's length limit. */
export const failureReply = (url: string, error: unknown): string => {
  const header = truncate(`Failed to download ${shortLink(url)}`, MESSAGE_LIMIT / 2);
  const open = '\n```\n';
  const close = '\n```';
  // A literal fence inside the message would end the code block early.
  const body = userMessage(error).replaceAll('```', '`\u200b`\u200b`');
  const room = MESSAGE_LIMIT - header.length - open.length - close.length;
  return `${header}${open}${truncate(body, room)}${close}`;
};

/** A plain sentence: the download worked, and only Discord's size limit stands in the way. */
export const tooLargeReply = (canShare: boolean): string =>
  'That video is too big for Discord to accept as a file here.' +
  (canShare ? ` Try \`as: ${MODE_LABELS.link}\` instead.` : '');

/** Most failures kept for their buttons. The oldest go first, and few are ever pressed. */
const RETRIES_KEPT = 500;

export const createRetries = (
  most: number = RETRIES_KEPT,
  newId: () => string = () => crypto.randomUUID(),
): Retries => {
  // A Map iterates in insertion order, so its first key is the oldest.
  const kept = new Map<string, DlRequest>();
  return {
    keep: (request) => {
      const id = newId();
      kept.set(id, request);
      for (const oldest of kept.keys()) {
        if (kept.size <= most) break;
        kept.delete(oldest);
      }
      return id;
    },
    take: (id) => {
      const request = kept.get(id);
      kept.delete(id);
      return request;
    },
  };
};

/** What marks a button as the one under a failure, in front of the id of what failed. */
const RETRY_PREFIX = 'retry:';

/** Pure. The id of the failed request a pressed button stands for, if it is such a button. */
export const retryIdOf = (customId: string | undefined): string | undefined =>
  customId?.startsWith(RETRY_PREFIX) ? customId.slice(RETRY_PREFIX.length) : undefined;

/** Pure. One grey button, "Try again", that carries `id`. */
export const retryButton = (id: string): NonNullable<InteractionCallbackData['components']> => [{
  type: MessageComponentTypes.ActionRow,
  components: [{
    type: MessageComponentTypes.Button,
    style: ButtonStyles.Secondary,
    label: 'Try again',
    customId: `${RETRY_PREFIX}${id}`,
  }],
}];

/** What the message under a pressed button says while the work is done again. */
export const TRYING_AGAIN = 'Trying again…';

/**
 * Pure. `reply` as it replaces a whole message. An edit changes only what it names, so what
 * the message under a button held would stay beside the video: its text, the button, the
 * switch that keeps a link from showing its player. Each is named here, if only as empty.
 */
export const replacing = (reply: InteractionCallbackData): InteractionCallbackData => ({
  ...reply,
  content: reply.content ?? '',
  components: reply.components ?? [],
  flags: reply.flags ?? 0,
});

const textMessage = (content: string, suppressEmbeds = false): InteractionCallbackData => ({
  content,
  flags: suppressEmbeds ? MessageFlags.SuppressEmbeds : undefined,
  allowedMentions: NO_MENTIONS,
});

const fileMessage = (file: Attachment): InteractionCallbackData => ({
  files: [file],
  allowedMentions: NO_MENTIONS,
});

/**
 * Does the work for one request and resolves to the message that replaces "thinking…".
 * Where there is a store, `fits` says of the finished file whether it is posted as one, and
 * without it the file is stored and linked.
 */
const fulfil = async (
  { url, mode, speed, file }: DlRequest,
  { media, share }: Pick<BotDeps, 'media' | 'share'>,
  uploadLimitBytes: number,
  fits?: Fits,
): Promise<InteractionCallbackData> => {
  // Without a store `parseRequest` lets only `file` and `gif` through, and both are attached.
  if (mode !== 'file' && share !== undefined) {
    const shared = mode === 'gif'
      ? await share.gif(url, speed, file, fits)
      : await share.video(url, speed, file, fits);
    if ('file' in shared) return fileMessage(shared.file);
    // For a GIF the link alone: Discord shows the animation in its place, and hides a link
    // that is the whole message.
    return textMessage(mode === 'gif' ? shared.url : linkReply(shared.title, shared.url));
  }

  return await withTempDir(async (dir) => {
    const info = await media.probe(url, file);
    const made = await (mode === 'gif'
      ? media.gif(info, dir, speed)
      // Made to fit what Discord takes here, or the upload would be refused for its size.
      : media.video(info, dir, uploadBudget(uploadLimitBytes), speed));
    return fileMessage(await attachmentOf(made.path));
  });
};

/**
 * Big uploads occasionally fail midway, so an attachment gets a few tries with backoff.
 * Never after a 4xx: a refusal for size would only re-send the whole file to be refused again.
 */
const UPLOAD_RETRY: RetryOptions = {
  maxAttempts: 4,
  minTimeout: 2 * SECOND,
  multiplier: 2,
  isRetriable: isTransient,
};

const send = async (responder: Responder, data: InteractionCallbackData): Promise<void> => {
  if (data.files === undefined) await responder.edit(data);
  else await retrying(() => responder.edit(data), UPLOAD_RETRY);
};

/**
 * How long a command can be answered for. Discord takes the answer to a command for 15
 * minutes and refuses it after, and a minute of that is kept back to say so while it still can
 * be said. A big torrent is what takes this long: it comes down whole before it is made small.
 */
export const ANSWER_WINDOW = 14 * MINUTE;

/**
 * What replaces "thinking…" when the work will outlast the time Discord gives an answer.
 * Where there is a store, what is finished too late to post is stored whatever its size, and
 * a second command for it joins the first, so asking again gets it. What was asked for as a
 * file is made for one reply and lost with it.
 */
export const lateReply = ({ url, mode }: DlRequest, canShare: boolean): string => {
  const late = `${
    shortLink(url)
  } is taking longer than the 15 minutes Discord allows for an answer`;
  if (!canShare) return `${late}, so the file cannot be posted.`;
  return mode === 'file'
    ? `${late}, so the file cannot be posted. Use \`as: ${MODE_LABELS.link}\` for something ` +
      'this big: what is finished late is kept as a link.'
    : `${late}, so it cannot be posted here. It is still being made: run the same command ` +
      'again in a few minutes, and it answers as soon as it is ready.';
};

/** A request as the log names it. */
const askedFor = ({ url, mode, speed, file }: DlRequest): string =>
  `/dl ${mode}${atSpeed(speed)} ${shortLink(url)}` + (file === undefined ? '' : ` file "${file}"`);

/**
 * Answers one `/dl`. Never rejects: discordeno does not await event handlers, so nobody
 * would be there to catch it.
 */
export const answerDl = async (
  deps: DlDeps,
  responder: Responder,
  data: CommandData,
  windowMs: number = ANSWER_WINDOW,
): Promise<void> => {
  const { log } = deps;
  const parsed = parseRequest(data, deps.share !== undefined);
  if (!parsed.ok) {
    log.info(`/dl rejected: ${parsed.message}`);
    await responder.respondPrivately(textMessage(parsed.message))
      .catch((error) => log.error('Could not answer a rejected /dl', error));
    return;
  }
  await deliver(deps, responder, parsed.request, windowMs);
};

/** What a button says, to the one who pressed it, when what it stood for is no longer kept. */
export const SPENT_BUTTON =
  'That button no longer works: someone pressed it already, or the bot was restarted since. ' +
  'Run `/dl` again.';

/**
 * Answers a press of the button under a failed `/dl` by doing the same request again, in the
 * message the button is under. Never rejects, for the reason `answerDl` does not.
 */
export const answerRetry = async (
  deps: DlDeps,
  responder: Responder,
  id: string,
  windowMs: number = ANSWER_WINDOW,
): Promise<void> => {
  const { log } = deps;
  const request = deps.retries.take(id);
  if (request === undefined) {
    log.info('a button under a failed /dl was pressed that is no longer kept');
    await responder.respondPrivately(textMessage(SPENT_BUTTON))
      .catch((error) => log.error('Could not answer a spent button', error));
    return;
  }
  log.info(`${askedFor(request)}: asked for again by its button`);
  await deliver(deps, responder, request, windowMs);
};

/** Does one request and answers with what came of it. Never rejects. */
const deliver = async (
  deps: DlDeps,
  responder: Responder,
  request: DlRequest,
  windowMs: number,
): Promise<void> => {
  const { log, retries } = deps;
  const canShare = deps.share !== undefined;
  const { url, mode } = request;
  const asked = askedFor(request);
  const started = performance.now();
  const elapsed = (): string => seconds((performance.now() - started) / SECOND);

  // Set once the window has passed. Nothing is sent after that: Discord would refuse it.
  let late = false;
  const window = setTimeout(() => {
    late = true;
    log.warn(`${asked}: not done after ${span(windowMs)}, which is too late to answer`);
    responder.edit(textMessage(lateReply(request, canShare), true))
      .catch((error) => log.error(`Could not say that /dl ${shortLink(url)} is late`, error));
  }, windowMs);

  // Asked when the file is finished. Past the window nothing fits, because nothing can be
  // posted: it goes to the store, where asking again finds it.
  const limit = responder.uploadLimitBytes;
  const fits: Fits = (bytes) => !late && bytes <= limit;

  try {
    await responder.defer();
    const reply = await fulfil(request, deps, limit, fits);
    // Stopped before the upload, or the two would both be editing the one message.
    clearTimeout(window);
    if (late) {
      log.info(`${asked}: done in ${elapsed()}, too late to post`);
      return;
    }
    await send(responder, reply).catch(async (error) => {
      // Discord has the last word on what it takes, whatever limit it stated. What it refuses
      // as a file is made again for the store, where a link will do and there is one to give.
      if (!isTooLarge(error) || !canShare || mode === 'file') throw error;
      log.warn(`${asked}: refused as a file for its size, so it is made again and stored`);
      await send(responder, await fulfil(request, deps, limit));
    });
    log.info(`${asked}: ok in ${elapsed()}`);
  } catch (error) {
    log.error(`${asked}: failed after ${elapsed()}`, error);
    if (late) return;
    // Embeds suppressed: the reply quotes the URL, and a preview of it would only be noise.
    // No button where Discord refused the file for its size: it would refuse it again.
    const reply = isTooLarge(error) ? textMessage(tooLargeReply(canShare), true) : {
      ...textMessage(failureReply(url, error), true),
      components: retryButton(retries.keep(request)),
    };
    await responder.edit(reply)
      .catch((error) => log.error(`Could not report the failure of /dl ${shortLink(url)}`, error));
  } finally {
    clearTimeout(window);
  }
};

/**
 * The bot usually boots before the network is up, and nothing restarts it if it gives up,
 * so it keeps trying for about half an hour. A refusal (a bad token is a 401) is final at once.
 */
const START_RETRY: RetryOptions = {
  maxAttempts: 30,
  minTimeout: 5 * SECOND,
  maxTimeout: MINUTE,
  multiplier: 2,
  jitter: 0,
  isRetriable: isTransient,
};

/** Runs `start` until it succeeds, saying so in the log each time Discord could not be reached. */
export const startRetrying = (
  start: () => Promise<void>,
  log: Logger,
  options: RetryOptions = START_RETRY,
): Promise<void> =>
  retrying(async () => {
    try {
      await start();
    } catch (error) {
      if (isTransient(error)) log.warn(`Could not reach Discord: ${userMessage(error)}`);
      throw error;
    }
  }, options);

/** discordeno logs its arguments console-style. */
const formatArgs = (args: readonly unknown[]): string =>
  args.map((arg) => typeof arg === 'string' ? arg : Deno.inspect(arg, { depth: 3 })).join(' ');

export const createDiscordBot = (deps: BotDeps): DiscordBot => {
  const { token, share, chat, log } = deps;
  const canShare = share !== undefined;

  const bot = createBot({
    token,
    // Slash commands arrive without any intents. Mentions need the messages of servers, and
    // no more: Discord sends the text of a message to a bot it mentions. The privileged
    // message-content intent is never asked for here, because asking for it while it is off
    // in the Developer Portal gets the connection refused, and `/dl` with it.
    ...(chat ? { intents: Intents.GuildMessages } : {}),
    desiredProperties: createDesiredPropertiesObject({
      interaction: { id: true, type: true, token: true, data: true },
      user: { id: true, username: true, globalName: true, toggles: true },
      message: {
        id: true,
        content: true,
        author: true,
        channelId: true,
        guildId: true,
        mentions: true,
        attachments: true,
      },
      attachment: { filename: true },
    }),
    loggerFactory: (name) => ({
      debug: () => {},
      info: (...args: unknown[]) => log.info(`[discordeno ${name}] ${formatArgs(args)}`),
      warn: (...args: unknown[]) => log.warn(`[discordeno ${name}] ${formatArgs(args)}`),
      error: (...args: unknown[]) => log.error(`[discordeno ${name}] ${formatArgs(args)}`),
      fatal: (...args: unknown[]) => log.error(`[discordeno ${name}] ${formatArgs(args)}`),
    }),
  });

  bot.events.ready = async ({ user }) => {
    try {
      // Upserting replaces the whole global set, which also retires old commands.
      await bot.helpers.upsertGlobalApplicationCommands(commandsFor(canShare));
      log.info(`Ready as ${user.username}; /dl offers ${modesFor(canShare).join(', ')}`);
    } catch (error) {
      log.error('Could not register slash commands', error);
    }
    if (chat) await reportHistoryAccess();
  };

  /** Said at start-up, because the answers themselves do not show what they were not given. */
  const reportHistoryAccess = async (): Promise<void> => {
    try {
      const { flags } = await bot.rest.getApplicationInfo();
      if (readsEveryMessage(flags)) {
        log.info(`mentions are answered from the last ${HISTORY_MESSAGES} messages of the channel`);
      } else {
        log.warn(
          'the Message Content Intent is off in the Developer Portal: Discord keeps back the ' +
            'text of earlier messages, so mentions are answered without the channel before them',
        );
      }
    } catch (error) {
      log.warn(`could not check whether earlier messages can be read: ${userMessage(error)}`);
    }
  };

  // discordeno 21 does not know `attachment_size_limit`, so it is read from the payload each
  // interaction is made from, and kept beside the interaction until its handler asks.
  const uploadLimits = new WeakMap<object, number>();
  bot.transformers.customizers.interaction = (_bot, payload, interaction) => {
    uploadLimits.set(interaction, uploadLimitOf(payload.interaction));
    return interaction;
  };

  const dl: DlDeps = { ...deps, retries: createRetries() };

  bot.events.interactionCreate = async (interaction) => {
    const { data, type } = interaction;
    const uploadLimitBytes = uploadLimits.get(interaction) ?? ASSUMED_UPLOAD_LIMIT;
    const respondPrivately = (reply: InteractionCallbackData) =>
      interaction.respond(reply, { isPrivate: true });

    if (type === InteractionTypes.ApplicationCommand && data?.name === COMMAND_NAME) {
      await answerDl(dl, {
        uploadLimitBytes,
        defer: () => interaction.defer(),
        edit: (reply) => interaction.edit(reply),
        respondPrivately,
      }, data);
      return;
    }

    const id = type === InteractionTypes.MessageComponent ? retryIdOf(data?.customId) : undefined;
    if (id === undefined) return;
    await answerRetry(dl, {
      uploadLimitBytes,
      // discordeno answers a press with its first edit, which changes the message the button
      // is under, and sends the edits after that to the same message.
      defer: () => interaction.edit(replacing(textMessage(TRYING_AGAIN))),
      edit: (reply) => interaction.edit(replacing(reply)),
      respondPrivately,
    }, id);
  };

  if (chat) {
    bot.events.messageCreate = async (message) => {
      if (message.guildId === undefined || !isMention(message, bot.id)) return;
      const mention = lineOf(message, bot.id);
      if (mention === undefined) return;

      const { channelId, id } = message;
      await answerMention({ chat, log }, {
        // Discord lists the newest first.
        history: async () =>
          (await bot.helpers.getMessages(channelId, { before: id, limit: HISTORY_MESSAGES }))
            .toReversed().flatMap((earlier) => lineOf(earlier, bot.id) ?? []),
        typing: () => bot.helpers.triggerTypingIndicator(channelId),
        send: (content, first) =>
          bot.helpers.sendMessage(channelId, {
            content,
            allowedMentions: ONLY_THE_ASKER,
            ...(first ? { messageReference: { messageId: id, failIfNotExists: false } } : {}),
          }),
      }, mention);
    };
  }

  return { start: () => startRetrying(() => bot.start(), log) };
};
