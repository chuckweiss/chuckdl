/**
 * Sizing: what Discord will play from a link, and what a video may spend to stay inside it.
 * Pure arithmetic. There is no quality setting; this is the one built-in behaviour.
 */

import { megabytes } from './format.ts';

/**
 * The size up to which Discord shows a player promptly. Discord does not play a link itself:
 * its media proxy fetches the whole file first. Posted once each, fresh files of 50, 100, 200
 * and 282 MB got a player in 10 to 30 s; files of 300, 400, 430, 480 and 500 MB got none
 * within 3 minutes. 250 MB leaves a margin under the largest that worked.
 */
export const PROMPT_BYTES = 250_000_000;

/**
 * The size above which Discord's media proxy refuses a file: 500 MiB. A 523.5 MB file plays
 * and seeks to its end; a 525.9 MB file is refused at once. Length does not matter (a 4-hour,
 * 122 MB file plays). Nothing bigger is ever stored.
 */
export const HARD_LIMIT_BYTES = 500 * 1024 * 1024;

/**
 * The part of a budget an encode leaves unspent. NVENC landed up to 2.3% over its ceiling
 * (307 kbit/s asked for 300).
 */
const ENCODE_HEADROOM = 0.05;

/**
 * What the mp4 itself takes: its index holds about 8 bytes for every frame of picture and
 * of sound, which a long video at a low bitrate feels. Measured at 4.6 kbit/s on 3.4 hours of
 * 24 fps (7 MB of a 246 MB file); at 60 fps it comes to 7.
 */
const CONTAINER_BITRATE = 8_000;

/**
 * The part left unspent when choosing what to download. A site states the size of the streams,
 * and the file made of them is a little bigger (0.2% on a 230 MB download).
 */
const DOWNLOAD_HEADROOM = 0.02;

/** What sound is assumed to take when nothing states it: stereo on the web tops out here. */
export const ASSUMED_AUDIO_BITRATE = 160_000;

/** The sound may take this much of a tight budget. More than that and it is encoded smaller. */
const AUDIO_SHARE = 0.25;

/** What sound is encoded at when its own bitrate is too much, best first. The last is the floor. */
const AUDIO_STEPS: readonly number[] = [96_000, 48_000];

/**
 * Resolutions an encode may use, by the smaller dimension, each with the least bitrate, picture
 * and sound together, it is worth using at: under it the next one down looks better. Chosen,
 * not measured. The last is as small as a video is ever made.
 */
const LADDER: ReadonlyArray<Readonly<{ shortSide: number; floor: number }>> = [
  { shortSide: 720, floor: 730_000 },
  { shortSide: 480, floor: 400_000 },
  { shortSide: 360, floor: 200_000 },
  { shortSide: 240, floor: 128_000 },
];

/** What an encode may spend so that its result plays. Bitrates are in bits per second. */
export type Fit = Readonly<{
  /** Cap on the smaller dimension. */
  shortSide: number;
  videoBitrate: number;
  /** What the sound gets: what it asked for, or less when that was too much. Zero without sound. */
  audioBitrate: number;
}>;

/** A size, and the bitrate that reaches it over the video's length when that length is known. */
export type SizeLimit = Readonly<{ bytes: number; bitrate?: number }>;

/** What a download may weigh so that it can be kept as it is. */
export type DownloadLimits = Readonly<{
  /** For a video stream that sound is still to be added to. */
  video: SizeLimit;
  /** For a single file holding both. */
  total: SizeLimit;
  /** The resolution an encode would use, so nothing bigger is fetched for one. */
  shortSide: number;
}>;

/** Bits per second that fill `bytes` in `seconds`. A length that is not known limits nothing. */
const bitrateFor = (bytes: number, seconds: number): number =>
  seconds > 0 ? bytes * 8 / seconds : Infinity;

const audioWithin = (wanted: number, total: number): number => {
  const share = total * AUDIO_SHARE;
  if (wanted <= share) return wanted;
  const step = AUDIO_STEPS.find((bitrate) => bitrate <= share) ?? AUDIO_STEPS.at(-1) ?? wanted;
  return Math.min(wanted, step);
};

/** `total` bits per second split between picture and sound at `shortSide`. */
const split = (shortSide: number, total: number, audio: number): Fit => {
  const audioBitrate = audioWithin(audio, total);
  return { shortSide, videoBitrate: Math.floor(total - audioBitrate), audioBitrate };
};

const hours = (seconds: number): string => `${(seconds / 3600).toFixed(1)} hours`;

/**
 * Pure. What an encode of `seconds` of video may spend, where `audio` is the bitrate its
 * sound would take if left alone (zero without sound).
 *
 * It aims for a file Discord shows promptly. A longer video gets a smaller picture rather
 * than a starved 720p, then smaller sound. One too long even for the smallest of both is
 * made that small anyway, as long as it stays under the hard limit: it plays, after a wait.
 * Past that there is nothing to post, so it throws.
 */
export const fitEncode = (seconds: number, audio: number): Fit => {
  const total = bitrateFor(PROMPT_BYTES * (1 - ENCODE_HEADROOM), seconds) - CONTAINER_BITRATE;
  const rung = LADDER.find(({ floor }) => total >= floor);
  if (rung) return split(rung.shortSide, total, audio);

  const smallest = LADDER.at(-1) ?? { shortSide: 240, floor: 128_000 };
  const longest = HARD_LIMIT_BYTES * (1 - ENCODE_HEADROOM) * 8 /
    (smallest.floor + CONTAINER_BITRATE);
  if (seconds <= longest) return split(smallest.shortSide, smallest.floor, audio);
  throw new Error(
    `This video is ${hours(seconds)} long. Discord plays nothing over ` +
      `${megabytes(HARD_LIMIT_BYTES)} from a link, which at the smallest size worth watching ` +
      `is about ${hours(longest)}. A shorter video, or a part of this one, will work.`,
  );
};

/**
 * Pure. What a download of `seconds` of video may weigh and still be kept as it is, and the
 * resolution to fetch when it will be encoded anyway. Throws like `fitEncode` when the video
 * is too long to post at all, which is then known before anything is downloaded.
 */
export const downloadLimits = (seconds: number | undefined): DownloadLimits => {
  const length = seconds ?? 0;
  const totalBytes = Math.floor(PROMPT_BYTES * (1 - DOWNLOAD_HEADROOM));
  const audioBytes = Math.ceil(ASSUMED_AUDIO_BITRATE * length / 8);
  const limit = (bytes: number): SizeLimit =>
    length > 0 ? { bytes, bitrate: Math.floor(bitrateFor(bytes, length)) } : { bytes };
  return {
    video: limit(Math.max(0, totalBytes - audioBytes)),
    total: limit(totalBytes),
    shortSide: fitEncode(length, ASSUMED_AUDIO_BITRATE).shortSide,
  };
};
