/**
 * The Discord side: one `/dl` slash command, answered by downloading a video and either
 * linking to it (when link sharing is set up) or attaching it.
 *
 * Command definitions, request parsing, per-mode handlers and reply formatting are data and
 * plain functions; `createDiscordBot` only wires discordeno's events to them.
 */

import { retry, RetryError } from '@std/async';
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
import { withTempDir } from './process.ts';
import type { Config, Logger, Media, MediaFile, Share } from './types.ts';

export type BotDeps = Readonly<{ config: Config; media: Media; share?: Share; log: Logger }>;

export type DiscordBot = Readonly<{ start: () => Promise<void> }>;

/** How the result is delivered. */
export type Mode = 'link' | 'file' | 'gif';

/** A validated `/dl` invocation. */
export type DlRequest = Readonly<{ url: string; mode: Mode }>;

export type ParseResult =
  | Readonly<{ ok: true; request: DlRequest }>
  | Readonly<{ ok: false; message: string }>;

/** The parts of discordeno's interaction data that `/dl` reads. */
export type CommandData = Readonly<{
  name: string;
  options?: readonly Readonly<{ name: string; value?: string | number | boolean }>[];
}>;

/** A file to attach, already read into memory. */
export type Attachment = Readonly<{ name: string; bytes: Uint8Array<ArrayBuffer> }>;

/** What to put in the deferred reply, independent of discordeno's payload shape. */
export type Reply = Readonly<{
  content?: string;
  attachment?: Attachment;
  /** Error replies quote URLs; previews of them would only be noise. */
  suppressEmbeds?: boolean;
}>;

export type HandlerContext = Readonly<{
  media: Media;
  share?: Share;
  /** Largest attachment Discord accepts here, in bytes, when it said so. */
  uploadLimit?: number;
}>;

/** Does the work for one mode and describes the reply. Throws on failure. */
export type Handler = (url: string, context: HandlerContext) => Promise<Reply>;

/**
 * The slice of a discordeno interaction that answering `/dl` needs, so the whole flow can
 * run against a fake.
 */
export type Responder = Readonly<{
  /** Acknowledges with a public "thinking…" message, to be replaced by `edit`. */
  defer: () => Promise<unknown>;
  edit: (data: InteractionCallbackData) => Promise<unknown>;
  /** Answers right away, visible only to the user who ran the command. */
  respondPrivately: (data: InteractionCallbackData) => Promise<unknown>;
}>;

export const COMMAND_NAME = 'dl';

/** Discord rejects message content longer than this. */
export const MESSAGE_LIMIT = 2000;

const MODE_LABELS: Readonly<Record<Mode, string>> = {
  link: 'Link that plays inline',
  file: 'Upload the video file',
  gif: 'Upload as a GIF',
};

/** Replies never ping anyone, whatever a video title says. */
const NO_MENTIONS = { parse: [] };

/** The modes on offer: a link needs link sharing. */
export const modesFor = (canShare: boolean): readonly Mode[] =>
  canShare ? ['link', 'file', 'gif'] : ['file', 'gif'];

export const defaultMode = (canShare: boolean): Mode => canShare ? 'link' : 'file';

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
  ],
}];

const isWebUrl = (text: string): boolean => {
  const url = URL.parse(text);
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:');
};

/** Turns `/dl` options into a request, or into a message for the user explaining what is wrong. */
export const parseRequest = (data: CommandData, canShare: boolean): ParseResult => {
  const option = (name: string) =>
    data.options?.find((candidate) => candidate.name === name)?.value;

  const url = option('url');
  if (typeof url !== 'string' || !isWebUrl(url.trim())) {
    return { ok: false, message: 'That is not a web link. Give a URL starting with https://' };
  }

  const mode = option('as') ?? defaultMode(canShare);
  if (!isMode(mode, canShare)) {
    // Discord caches command definitions, so a client may still offer `link` after sharing
    // was turned off.
    return {
      ok: false,
      message: mode === 'link'
        ? 'Link sharing is not set up on this bot. Use `as: Upload the video file` instead.'
        : `Unknown option \`as: ${String(mode)}\`.`,
    };
  }

  return { ok: true, request: { url: url.trim(), mode } };
};

/** `text` cut to at most `max` UTF-16 units, marked with an ellipsis, never splitting a surrogate pair. */
export const truncate = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const end = max - 1;
  const code = text.charCodeAt(end - 1);
  const safeEnd = code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
  return `${text.slice(0, safeEnd)}…`;
};

/** Escapes characters that Discord markdown would format, so a title shows as written. */
export const escapeMarkdown = (text: string): string =>
  text.replace(/[\\*_~`|[\]()<>#@:-]/g, '\\$&');

/**
 * `[title](videoUrl)`: Discord embeds the direct mp4 behind a masked link inline. The
 * title is flattened to one line, escaped and shortened so the message fits.
 */
export const linkReply = (title: string, videoUrl: string): string => {
  const budget = MESSAGE_LIMIT - videoUrl.length - '[]()'.length;
  const escaped = escapeMarkdown(title.replace(/\s+/g, ' ').trim() || 'Video');
  let text = truncate(escaped, budget);
  // A cut between a backslash and the character it escapes would escape the closing `]`.
  const trailing = /\\+(?=…$)/.exec(text)?.[0].length ?? 0;
  if (trailing % 2 === 1) text = `${text.slice(0, -2)}…`;
  return `[${text}](${videoUrl})`;
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

/**
 * A readable message for anything that was thrown. discordeno's REST errors say only
 * "Failed to send request to discord." and keep Discord's answer in `cause`.
 */
export const errorMessage = (error: unknown): string => {
  if (error instanceof RetryError) return errorMessage(error.cause);
  if (!(error instanceof Error)) return String(error);
  const { cause } = error;
  if (cause === undefined) return error.message;
  const detail = cause instanceof Error
    ? cause.message
    : isRecord(cause)
    ? JSON.stringify(cause)
    : String(cause);
  return `${error.message}\n${detail}`;
};

/** What discordeno's REST errors keep in `cause`: Discord's status and response body. */
const restFailure = (error: unknown): Readonly<Record<string, unknown>> | undefined =>
  error instanceof Error && isRecord(error.cause) ? error.cause : undefined;

/** Worth another try: network trouble and Discord-side 5xx, but not a 4xx such as 413. */
export const isTransient = (error: unknown): boolean => {
  const status = restFailure(error)?.status;
  return typeof status !== 'number' || status >= 500;
};

/** Discord refused an upload for its size: HTTP 413, or JSON error code 40005. */
export const isTooLarge = (error: unknown): boolean => {
  const failure = restFailure(error);
  if (failure?.status === 413) return true;
  return typeof failure?.body === 'string' && /"code"\s*:\s*40005\b/.test(failure.body);
};

/** `Failed to download <url>` and the error in a code block, within Discord's length limit. */
export const failureReply = (url: string, error: unknown): string => {
  const header = truncate(`Failed to download ${url}`, MESSAGE_LIMIT / 2);
  const open = '\n```\n';
  const close = '\n```';
  // A literal fence inside the message would end the code block early.
  const body = (errorMessage(error).trim() || 'Unknown error').replaceAll('```', '`\u200b`\u200b`');
  const room = MESSAGE_LIMIT - header.length - open.length - close.length;
  return `${header}${open}${truncate(body, room)}${close}`;
};

const MEGABYTE = 1024 * 1024;

export const formatMegabytes = (bytes: number): string =>
  `${Number((bytes / MEGABYTE).toFixed(1))} MB`;

/** Says a file is too big to upload here; `limit` is Discord's, when it told us. */
export const tooLargeMessage = (
  bytes: number,
  limit: number | undefined,
  canShare: boolean,
): string =>
  `The file is ${formatMegabytes(bytes)}, ` +
  (limit === undefined
    ? 'too big for Discord to accept here.'
    : `over Discord's ${formatMegabytes(limit)} upload limit here.`) +
  (canShare ? ' Try `as: Link that plays inline` instead.' : '');

/**
 * Downloads with `download` into a temp dir and reads the result into memory before the
 * dir goes away. A file over Discord's known limit is refused here instead of uploaded.
 */
const attach = (
  download: (dir: string) => Promise<MediaFile>,
  { share, uploadLimit }: HandlerContext,
): Promise<Reply> =>
  withTempDir(async (dir) => {
    const file = await download(dir);
    if (uploadLimit !== undefined && file.bytes > uploadLimit) {
      throw new Error(tooLargeMessage(file.bytes, uploadLimit, share !== undefined));
    }
    return { attachment: { name: basename(file.path), bytes: await Deno.readFile(file.path) } };
  });

export const handlers: Readonly<Record<Mode, Handler>> = {
  link: async (url, { share }) => {
    if (share === undefined) throw new Error('Link sharing is not set up on this bot.');
    const info = await share.probe(url);
    return { content: linkReply(info.title, await share.publish(info)) };
  },
  file: (url, context) => attach((dir) => context.media.video(url, dir), context),
  gif: (url, context) => attach((dir) => context.media.gif(url, dir), context),
};

export const toCallbackData = (reply: Reply): InteractionCallbackData => ({
  content: reply.content,
  files: reply.attachment && [{
    name: reply.attachment.name,
    blob: new Blob([reply.attachment.bytes]),
  }],
  flags: reply.suppressEmbeds ? MessageFlags.SuppressEmbeds : undefined,
  allowedMentions: NO_MENTIONS,
});

/**
 * Big uploads occasionally fail midway, so an attachment gets a few tries with backoff.
 * Never after a 4xx: a refusal for size would only re-send the whole file to be refused again.
 */
const UPLOAD_RETRY = { maxAttempts: 4, minTimeout: 2_000, multiplier: 2, isRetriable: isTransient };

const send = async (responder: Responder, reply: Reply, canShare: boolean): Promise<void> => {
  const data = toCallbackData(reply);
  if (reply.attachment === undefined) {
    await responder.edit(data);
    return;
  }
  const { bytes } = reply.attachment;
  try {
    await retry(() => responder.edit(data), UPLOAD_RETRY);
  } catch (error) {
    const last = error instanceof RetryError ? error.cause : error;
    if (isTooLarge(last)) throw new Error(tooLargeMessage(bytes.length, undefined, canShare));
    throw error;
  }
};

const seconds = (since: number): string => `${((performance.now() - since) / 1000).toFixed(1)}s`;

/**
 * Answers one `/dl`. Never rejects: discordeno does not await event handlers, and an
 * unhandled rejection would end the process.
 */
export const answerDl = async (
  deps: BotDeps,
  responder: Responder,
  data: CommandData,
  uploadLimit?: number,
): Promise<void> => {
  const { media, share, log } = deps;
  const canShare = share !== undefined;
  const parsed = parseRequest(data, canShare);
  if (!parsed.ok) {
    log.info(`/dl rejected: ${parsed.message}`);
    await responder.respondPrivately({ content: parsed.message, allowedMentions: NO_MENTIONS })
      .catch((error) => log.error('Could not answer a rejected /dl', error));
    return;
  }

  const { url, mode } = parsed.request;
  const started = performance.now();
  try {
    await responder.defer();
    await send(responder, await handlers[mode](url, { media, share, uploadLimit }), canShare);
    log.info(`/dl ${mode} ${url}: ok in ${seconds(started)}`);
  } catch (error) {
    log.error(`/dl ${mode} ${url}: failed after ${seconds(started)}`, error);
    await send(responder, { content: failureReply(url, error), suppressEmbeds: true }, canShare)
      .catch((error) => log.error(`Could not report the failure of /dl ${url}`, error));
  }
};

/**
 * Discord sends the real attachment limit of the interaction's context (it grows with
 * server boosts), but discordeno's types do not know the field yet.
 */
export const attachmentSizeLimit = (payload: object): number | undefined => {
  const limit = 'attachment_size_limit' in payload ? payload.attachment_size_limit : undefined;
  return typeof limit === 'number' && limit > 0 ? limit : undefined;
};

/** discordeno logs its arguments console-style. */
const formatArgs = (args: readonly unknown[]): string =>
  args.map((arg) => typeof arg === 'string' ? arg : Deno.inspect(arg, { depth: 3 })).join(' ');

export const createDiscordBot = (deps: BotDeps): DiscordBot => {
  const { config, share, log } = deps;
  const commands = commandsFor(share !== undefined);
  /** Filled by the interaction customizer, read by the event handler for the same object. */
  const uploadLimits = new WeakMap<object, number>();

  const bot = createBot({
    token: config.discordToken,
    // Slash commands arrive without any intents.
    desiredProperties: createDesiredPropertiesObject({
      interaction: { id: true, type: true, token: true, data: true },
      user: { username: true },
    }),
    transformers: {
      customizers: {
        interaction: (_bot, payload, interaction) => {
          const limit = attachmentSizeLimit(payload.interaction);
          if (limit !== undefined) uploadLimits.set(interaction, limit);
          return interaction;
        },
      },
    },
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
      await bot.helpers.upsertGlobalApplicationCommands(commands);
      log.info(`Ready as ${user.username}; /dl offers ${modesFor(share !== undefined).join(', ')}`);
    } catch (error) {
      log.error('Could not register slash commands', error);
    }
  };

  bot.events.interactionCreate = async (interaction) => {
    const { data } = interaction;
    if (interaction.type !== InteractionTypes.ApplicationCommand) return;
    if (data?.name !== COMMAND_NAME) return;
    const responder: Responder = {
      defer: () => interaction.defer(),
      edit: (reply) => interaction.edit(reply),
      respondPrivately: (reply) => interaction.respond(reply, { isPrivate: true }),
    };
    await answerDl(deps, responder, data, uploadLimits.get(interaction));
  };

  return { start: () => bot.start() };
};
