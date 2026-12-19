/**
 * The Discord side: one `/dl` slash command, answered by downloading a video and either
 * linking to it or to its animation (when link sharing is set up) or attaching it.
 *
 * The command definition, request parsing and reply text are data and plain functions;
 * `createDiscordBot` only wires discordeno's events to them.
 */

import { retry, RetryError, type RetryOptions } from '@std/async';
import { basename } from '@std/path';
import {
  ApplicationCommandOptionTypes,
  ApplicationCommandTypes,
  createBot,
  createDesiredPropertiesObject,
  type CreateSlashApplicationCommand,
  DiscordApplicationIntegrationType,
  DiscordInteractionContextType,
  type InteractionCallbackData,
  InteractionTypes,
  MessageFlags,
} from 'discordeno';
import { uploadBudget } from './budget.ts';
import { MINUTE, SECOND, seconds, userMessage } from './format.ts';
import { isRecord, parseHttpUrl, positive } from './narrow.ts';
import { withTempDir } from './process.ts';
import { atSpeed, MAX_SPEED, MIN_SPEED, NORMAL_SPEED, parseSpeed } from './speed.ts';
import type { Logger, Media, Share } from './types.ts';

export type BotDeps = Readonly<{ token: string; media: Media; share?: Share; log: Logger }>;

export type DiscordBot = Readonly<{
  /** Connects to Discord, trying again for a while when it cannot be reached. */
  start: () => Promise<void>;
}>;

/** How the result is delivered. */
export type Mode = 'link' | 'file' | 'gif';

/** A validated `/dl` invocation. `speed` is how fast the result plays: 1 is as it was made. */
export type DlRequest = Readonly<{ url: string; mode: Mode; speed: number }>;

export type ParseResult =
  | Readonly<{ ok: true; request: DlRequest }>
  | Readonly<{ ok: false; message: string }>;

/** The parts of discordeno's interaction data that `/dl` reads. */
export type CommandData = Readonly<{
  name: string;
  options?: readonly Readonly<{ name: string; value?: string | number | boolean }>[];
}>;

/**
 * The slice of a discordeno interaction that answering `/dl` needs, so the whole flow can
 * run against a fake.
 */
export type Responder = Readonly<{
  /** The most Discord takes as one file in a reply to this interaction, in bytes. */
  uploadLimitBytes: number;
  /** Acknowledges with a public "thinking…" message, to be replaced by `edit`. */
  defer: () => Promise<unknown>;
  edit: (data: InteractionCallbackData) => Promise<unknown>;
  /** Answers right away, visible only to the user who ran the command. */
  respondPrivately: (data: InteractionCallbackData) => Promise<unknown>;
}>;

const COMMAND_NAME = 'dl';

/** Discord rejects message content longer than this. */
export const MESSAGE_LIMIT = 2000;

const MODE_LABELS: Readonly<Record<Mode, string>> = {
  link: 'Link that plays inline',
  file: 'Upload the video file',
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
      description: 'Link to the video',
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
  ],
}];

/** Turns `/dl` options into a request, or into a message for the user explaining what is wrong. */
export const parseRequest = (data: CommandData, canShare: boolean): ParseResult => {
  const option = (name: string) =>
    data.options?.find((candidate) => candidate.name === name)?.value;

  const given = option('url');
  const url = typeof given === 'string' ? parseHttpUrl(given) : undefined;
  if (url === undefined) {
    return { ok: false, message: 'That is not a web link. Give a URL starting with https://' };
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

  return { ok: true, request: { url, mode, speed } };
};

/** `text` cut to at most `max` UTF-16 units, marked with an ellipsis, never splitting a surrogate pair. */
export const truncate = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const end = max - 1;
  const code = text.charCodeAt(end - 1);
  const safeEnd = code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
  return `${text.slice(0, safeEnd)}…`;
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
  const header = truncate(`Failed to download ${url}`, MESSAGE_LIMIT / 2);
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

const textMessage = (content: string, suppressEmbeds = false): InteractionCallbackData => ({
  content,
  flags: suppressEmbeds ? MessageFlags.SuppressEmbeds : undefined,
  allowedMentions: NO_MENTIONS,
});

/** Does the work for one request and resolves to the message that replaces "thinking…". */
const fulfil = async (
  { url, mode, speed }: DlRequest,
  { media, share }: Pick<BotDeps, 'media' | 'share'>,
  uploadLimitBytes: number,
): Promise<InteractionCallbackData> => {
  // `parseRequest` lets `link` through only when sharing is set up.
  if (mode === 'link' && share !== undefined) {
    const published = await share.video(url, speed);
    return textMessage(linkReply(published.title, published.url));
  }
  // The link alone: Discord shows the animation in its place, and hides a link that is the
  // whole message.
  if (mode === 'gif' && share !== undefined) return textMessage((await share.gif(url, speed)).url);

  return await withTempDir(async (dir) => {
    const info = await media.probe(url);
    const file = await (mode === 'gif'
      ? media.gif(info, dir, speed)
      // Made to fit what Discord takes here, or the upload would be refused for its size.
      : media.video(info, dir, uploadBudget(uploadLimitBytes), speed));
    // Read into memory here, because the directory is gone by the time the reply is sent.
    const blob = new Blob([await Deno.readFile(file.path)]);
    return { files: [{ name: basename(file.path), blob }], allowedMentions: NO_MENTIONS };
  });
};

/** `retry`, rejecting with the last attempt's own error instead of the wrapper around it. */
const retrying = <T>(attempt: () => Promise<T>, options: RetryOptions): Promise<T> =>
  retry(attempt, options).catch((error) => {
    throw error instanceof RetryError ? error.cause : error;
  });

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
 * Answers one `/dl`. Never rejects: discordeno does not await event handlers, so nobody
 * would be there to catch it.
 */
export const answerDl = async (
  deps: Pick<BotDeps, 'media' | 'share' | 'log'>,
  responder: Responder,
  data: CommandData,
): Promise<void> => {
  const { log } = deps;
  const canShare = deps.share !== undefined;
  const parsed = parseRequest(data, canShare);
  if (!parsed.ok) {
    log.info(`/dl rejected: ${parsed.message}`);
    await responder.respondPrivately(textMessage(parsed.message))
      .catch((error) => log.error('Could not answer a rejected /dl', error));
    return;
  }

  const { url, mode, speed } = parsed.request;
  const asked = `/dl ${mode}${atSpeed(speed)} ${url}`;
  const started = performance.now();
  const elapsed = (): string => seconds((performance.now() - started) / SECOND);
  try {
    await responder.defer();
    await send(responder, await fulfil(parsed.request, deps, responder.uploadLimitBytes));
    log.info(`${asked}: ok in ${elapsed()}`);
  } catch (error) {
    log.error(`${asked}: failed after ${elapsed()}`, error);
    const content = isTooLarge(error) ? tooLargeReply(canShare) : failureReply(url, error);
    // Embeds suppressed: the reply quotes the URL, and a preview of it would only be noise.
    await responder.edit(textMessage(content, true))
      .catch((error) => log.error(`Could not report the failure of /dl ${url}`, error));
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
  const { token, share, log } = deps;
  const canShare = share !== undefined;

  const bot = createBot({
    token,
    // Slash commands arrive without any intents.
    desiredProperties: createDesiredPropertiesObject({
      interaction: { id: true, type: true, token: true, data: true },
      user: { username: true },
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
  };

  // discordeno 21 does not know `attachment_size_limit`, so it is read from the payload each
  // interaction is made from, and kept beside the interaction until its handler asks.
  const uploadLimits = new WeakMap<object, number>();
  bot.transformers.customizers.interaction = (_bot, payload, interaction) => {
    uploadLimits.set(interaction, uploadLimitOf(payload.interaction));
    return interaction;
  };

  bot.events.interactionCreate = async (interaction) => {
    const { data } = interaction;
    if (interaction.type !== InteractionTypes.ApplicationCommand) return;
    if (data?.name !== COMMAND_NAME) return;
    await answerDl(deps, {
      uploadLimitBytes: uploadLimits.get(interaction) ?? ASSUMED_UPLOAD_LIMIT,
      defer: () => interaction.defer(),
      edit: (reply) => interaction.edit(reply),
      respondPrivately: (reply) => interaction.respond(reply, { isPrivate: true }),
    }, data);
  };

  return { start: () => startRetrying(() => bot.start(), log) };
};
