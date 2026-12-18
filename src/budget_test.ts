import { assertEquals, assertThrows } from '@std/assert';
import {
  type DownloadLimits,
  downloadLimits,
  type Fit,
  fitEncode,
  HARD_LIMIT_BYTES,
  PROMPT_BYTES,
} from './budget.ts';

const HOUR = 3600;

Deno.test('the two sizes are the ones measured in Discord', () => {
  assertEquals(PROMPT_BYTES, 250_000_000);
  assertEquals(HARD_LIMIT_BYTES, 524_288_000);
});

Deno.test('fitEncode: a longer video gets a smaller picture, then smaller sound', () => {
  const cases: ReadonlyArray<readonly [string, number, number, Fit]> = [
    ['10 minutes', 600, 128_000, {
      shortSide: 720,
      videoBitrate: 3_030_666,
      audioBitrate: 128_000,
    }],
    ['10 minutes, silent', 600, 0, { shortSide: 720, videoBitrate: 3_158_666, audioBitrate: 0 }],
    ['26 minutes', 1541, 129_475, {
      shortSide: 720,
      videoBitrate: 1_095_490,
      audioBitrate: 129_475,
    }],
    ['1 hour', HOUR, 128_000, { shortSide: 480, videoBitrate: 391_777, audioBitrate: 128_000 }],
    // 5.1 sound would take most of the budget, so it is encoded smaller.
    ['1 hour of 5.1', HOUR, 384_000, {
      shortSide: 480,
      videoBitrate: 423_777,
      audioBitrate: 96_000,
    }],
    ['2 hours', 2 * HOUR, 128_000, { shortSide: 360, videoBitrate: 207_888, audioBitrate: 48_000 }],
    ['3 hours', 3 * HOUR, 128_000, { shortSide: 240, videoBitrate: 119_925, audioBitrate: 48_000 }],
    // Sound that is already small is not made bigger.
    ['3 hours of 32k', 3 * HOUR, 32_000, {
      shortSide: 240,
      videoBitrate: 135_925,
      audioBitrate: 32_000,
    }],
    // Past what shows promptly: the smallest settings, as long as the hard limit holds.
    ['5 hours', 5 * HOUR, 128_000, { shortSide: 240, videoBitrate: 80_000, audioBitrate: 48_000 }],
    ['5 hours, silent', 5 * HOUR, 0, { shortSide: 240, videoBitrate: 128_000, audioBitrate: 0 }],
    ['8 hours', 8 * HOUR, 128_000, { shortSide: 240, videoBitrate: 80_000, audioBitrate: 48_000 }],
    // A length nobody knows limits nothing: the encoder's own ceiling applies.
    ['unknown length', 0, 128_000, {
      shortSide: 720,
      videoBitrate: Infinity,
      audioBitrate: 128_000,
    }],
  ];
  for (const [name, seconds, audio, expected] of cases) {
    assertEquals(fitEncode(seconds, audio), expected, name);
  }
});

Deno.test('fitEncode: the picture never grows as the video gets longer', () => {
  for (const audio of [0, 64_000, 128_000, 384_000]) {
    let last = fitEncode(60, audio);
    for (let seconds = 61; seconds <= 8 * HOUR; seconds += 13) {
      const fit = fitEncode(seconds, audio);
      assertEquals(fit.shortSide <= last.shortSide, true, `${seconds} s with ${audio} of sound`);
      assertEquals(fit.audioBitrate <= last.audioBitrate, true, `${seconds} s: sound`);
      last = fit;
    }
  }
});

Deno.test('fitEncode: what it allows always fits, with room for the encoder and the container', () => {
  const container = 8_000;
  for (let seconds = 60; seconds <= 8 * HOUR; seconds += 97) {
    for (const audio of [0, 64_000, 128_000, 384_000]) {
      const { videoBitrate, audioBitrate } = fitEncode(seconds, audio);
      const bytes = (videoBitrate + audioBitrate + container) * seconds / 8;
      const smallest = videoBitrate + audioBitrate === 128_000;
      const limit = smallest ? HARD_LIMIT_BYTES : PROMPT_BYTES;
      assertEquals(bytes <= limit * 0.95, true, `${seconds} s with ${audio} of sound`);
    }
  }
});

Deno.test('fitEncode: a video too long for the hard limit is refused in words a person can act on', () => {
  for (const audio of [128_000, 0]) {
    assertThrows(
      () => fitEncode(9 * HOUR, audio),
      Error,
      'This video is 9.0 hours long. Discord plays nothing over 524.3 MB from a link, which at ' +
        'the smallest size worth watching is about 8.1 hours. A shorter video, or a part of this ' +
        'one, will work.',
    );
  }
});

Deno.test('downloadLimits: what may be kept, by size and by the bitrate that reaches it', () => {
  const cases: ReadonlyArray<readonly [string, number | undefined, DownloadLimits]> = [
    ['unknown length', undefined, {
      video: { bytes: 245_000_000 },
      total: { bytes: 245_000_000 },
      shortSide: 720,
    }],
    ['26 minutes', 1541, {
      video: { bytes: 214_180_000, bitrate: 1_111_901 },
      total: { bytes: 245_000_000, bitrate: 1_271_901 },
      shortSide: 720,
    }],
    ['2 hours', 2 * HOUR, {
      video: { bytes: 101_000_000, bitrate: 112_222 },
      total: { bytes: 245_000_000, bitrate: 272_222 },
      shortSide: 360,
    }],
    // The sound alone would fill the budget: no separate video stream can be kept.
    ['5.5 hours', 20_000, {
      video: { bytes: 0, bitrate: 0 },
      total: { bytes: 245_000_000, bitrate: 98_000 },
      shortSide: 240,
    }],
  ];
  for (const [name, seconds, expected] of cases) {
    assertEquals(downloadLimits(seconds), expected, name);
  }
});

Deno.test('downloadLimits: a video too long to post fails before it is downloaded', () => {
  assertThrows(() => downloadLimits(11 * HOUR), Error, 'This video is 11.0 hours long');
});
