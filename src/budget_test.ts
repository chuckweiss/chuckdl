import { assertEquals, assertThrows } from '@std/assert';
import {
  checkFits,
  type DownloadLimits,
  downloadLimits,
  type Fit,
  fitEncode,
  HARD_LIMIT_BYTES,
  LINK_BUDGET,
  PROMPT_BYTES,
  uploadBudget,
} from './budget.ts';
import type { Budget } from './types.ts';

const HOUR = 3600;
const MIB = 1024 * 1024;

/** A file where Discord takes 10 MiB. */
const UPLOAD = uploadBudget(10 * MIB);

/** Each budget, with the longest video it has room for, in seconds. */
const BUDGETS: ReadonlyArray<readonly [string, Budget, number]> = [
  ['a link', LINK_BUDGET, 8 * HOUR],
  ['a 10 MiB upload', UPLOAD, 585],
  ['a 100 MiB upload', uploadBudget(100 * MIB), 5859],
];

Deno.test('a link has the two sizes measured in Discord', () => {
  assertEquals(PROMPT_BYTES, 250_000_000);
  assertEquals(HARD_LIMIT_BYTES, 524_288_000);
  assertEquals(LINK_BUDGET, {
    aimBytes: 250_000_000,
    maxBytes: 524_288_000,
    rule: 'plays nothing over 524.3 MB from a link',
  });
});

Deno.test('uploadBudget: aims a little under the limit, and nothing may pass the limit itself', () => {
  assertEquals(UPLOAD, {
    aimBytes: 10_276_044,
    maxBytes: 10_485_760,
    rule: 'takes no file over 10.5 MB here',
  });
  assertEquals(uploadBudget(100 * MIB).rule, 'takes no file over 104.9 MB here');
});

Deno.test('uploadBudget: however much Discord takes, an upload aims no higher than a link', () => {
  const cases: ReadonlyArray<readonly [string, number, number]> = [
    ['100 MiB', 100 * MIB, 102_760_448],
    ['the last limit under it', 255_102_040, 249_999_999],
    ['500 MiB', 500 * MIB, 250_000_000],
    ['1 GiB, as Discord stated for one person asking', 1024 * MIB, 250_000_000],
  ];
  for (const [name, limit, aim] of cases) {
    const budget = uploadBudget(limit);
    assertEquals([budget.aimBytes, budget.maxBytes], [aim, limit], name);
  }
  // So a long video is sized exactly as it would be for a link.
  assertEquals(
    fitEncode(2 * HOUR, 128_000, uploadBudget(1024 * MIB)),
    fitEncode(2 * HOUR, 128_000, LINK_BUDGET),
  );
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
    assertEquals(fitEncode(seconds, audio, LINK_BUDGET), expected, name);
  }
});

Deno.test('fitEncode: an upload is sized the same way, by the limit it has to fit', () => {
  const cases: ReadonlyArray<readonly [string, number, number, Fit]> = [
    ['30 seconds', 30, 128_000, { shortSide: 720, videoBitrate: 2_467_264, audioBitrate: 128_000 }],
    ['1 minute', 60, 128_000, { shortSide: 720, videoBitrate: 1_165_632, audioBitrate: 128_000 }],
    ['1 minute, silent', 60, 0, { shortSide: 720, videoBitrate: 1_293_632, audioBitrate: 0 }],
    ['3.5 minutes', 213, 128_000, { shortSide: 360, videoBitrate: 310_656, audioBitrate: 48_000 }],
    ['7.7 minutes', 464, 128_000, { shortSide: 240, videoBitrate: 112_314, audioBitrate: 48_000 }],
    // Past what the aim leaves room for, inside the limit itself: the smallest settings.
    ['9.7 minutes', 580, 128_000, { shortSide: 240, videoBitrate: 80_000, audioBitrate: 48_000 }],
  ];
  for (const [name, seconds, audio, expected] of cases) {
    assertEquals(fitEncode(seconds, audio, UPLOAD), expected, name);
  }
  // Ten times the room is ten times the length at each size.
  assertEquals(fitEncode(600, 128_000, uploadBudget(100 * MIB)).shortSide, 720);
});

Deno.test('fitEncode: the picture never grows as the video gets longer', () => {
  for (const [name, budget, longest] of BUDGETS) {
    for (const audio of [0, 64_000, 128_000, 384_000]) {
      let last = fitEncode(5, audio, budget);
      for (let seconds = 6; seconds <= longest; seconds += 13) {
        const fit = fitEncode(seconds, audio, budget);
        const what = `${name}: ${seconds} s with ${audio} of sound`;
        assertEquals(fit.shortSide <= last.shortSide, true, what);
        assertEquals(fit.audioBitrate <= last.audioBitrate, true, `${what}: sound`);
        last = fit;
      }
    }
  }
});

Deno.test('fitEncode: what it allows always fits, with room for the encoder and the container', () => {
  const container = 8_000;
  for (const [name, budget, longest] of BUDGETS) {
    for (let seconds = 5; seconds <= longest; seconds += 7) {
      for (const audio of [0, 64_000, 128_000, 384_000]) {
        const { videoBitrate, audioBitrate } = fitEncode(seconds, audio, budget);
        const bytes = (videoBitrate + audioBitrate + container) * seconds / 8;
        const smallest = videoBitrate + audioBitrate === 128_000;
        const limit = smallest ? budget.maxBytes : budget.aimBytes;
        const what = `${name}: ${seconds} s with ${audio} of sound`;
        assertEquals(bytes <= limit * 0.95, true, what);
      }
    }
  }
});

Deno.test('fitEncode: a video too long to fit is refused in words a person can act on', () => {
  for (const audio of [128_000, 0]) {
    assertThrows(
      () => fitEncode(9 * HOUR, audio, LINK_BUDGET),
      Error,
      'This video is 9.0 hours long. Discord plays nothing over 524.3 MB from a link, which at ' +
        'the smallest size worth watching is about 8.1 hours. A shorter video, or a part of this ' +
        'one, will work.',
    );
    assertThrows(
      () => fitEncode(586, audio, UPLOAD),
      Error,
      'This video is 9.8 minutes long. Discord takes no file over 10.5 MB here, which at ' +
        'the smallest size worth watching is about 9.8 minutes. A shorter video, or a part of ' +
        'this one, will work.',
    );
  }
  assertThrows(() => fitEncode(HOUR, 128_000, UPLOAD), Error, 'This video is 1.0 hours long.');
});

Deno.test('checkFits: nothing past the limit gets through, and the refusal says whose limit it is', () => {
  checkFits(HARD_LIMIT_BYTES, LINK_BUDGET);
  assertThrows(
    () => checkFits(HARD_LIMIT_BYTES + 1, LINK_BUDGET),
    Error,
    'The video came out at 524.3 MB, and Discord plays nothing over 524.3 MB from a link.',
  );

  // Between what an upload aims for and its limit is still inside it.
  checkFits(UPLOAD.aimBytes + 1, UPLOAD);
  checkFits(10 * MIB, UPLOAD);
  assertThrows(
    () => checkFits(11_000_000, UPLOAD),
    Error,
    'The video came out at 11.0 MB, and Discord takes no file over 10.5 MB here.',
  );
});

Deno.test('downloadLimits: what may be kept, by size and by the bitrate that reaches it', () => {
  const cases: ReadonlyArray<readonly [string, number | undefined, Budget, DownloadLimits]> = [
    ['unknown length', undefined, LINK_BUDGET, {
      video: { bytes: 245_000_000 },
      total: { bytes: 245_000_000 },
      shortSide: 720,
    }],
    ['26 minutes', 1541, LINK_BUDGET, {
      video: { bytes: 214_180_000, bitrate: 1_111_901 },
      total: { bytes: 245_000_000, bitrate: 1_271_901 },
      shortSide: 720,
    }],
    ['2 hours', 2 * HOUR, LINK_BUDGET, {
      video: { bytes: 101_000_000, bitrate: 112_222 },
      total: { bytes: 245_000_000, bitrate: 272_222 },
      shortSide: 360,
    }],
    // The sound alone would fill the budget: no separate video stream can be kept.
    ['5.5 hours', 20_000, LINK_BUDGET, {
      video: { bytes: 0, bitrate: 0 },
      total: { bytes: 245_000_000, bitrate: 98_000 },
      shortSide: 240,
    }],
    // An upload: the same sums from a smaller number.
    ['3.5 minutes as a file', 213, UPLOAD, {
      video: { bytes: 5_810_523, bitrate: 218_235 },
      total: { bytes: 10_070_523, bitrate: 378_235 },
      shortSide: 360,
    }],
    ['unknown length as a file', undefined, UPLOAD, {
      video: { bytes: 10_070_523 },
      total: { bytes: 10_070_523 },
      shortSide: 720,
    }],
  ];
  for (const [name, seconds, budget, expected] of cases) {
    assertEquals(downloadLimits(seconds, budget), expected, name);
  }
});

Deno.test('downloadLimits: a video too long to post fails before it is downloaded', () => {
  assertThrows(
    () => downloadLimits(11 * HOUR, LINK_BUDGET),
    Error,
    'This video is 11.0 hours long',
  );
  assertThrows(() => downloadLimits(11 * 60, UPLOAD), Error, 'This video is 11.0 minutes long');
});

Deno.test('fitEncode and downloadLimits go by the length a video plays for at its speed', () => {
  const tenMebibytes = uploadBudget(10 * 1024 * 1024);
  for (const budget of [LINK_BUDGET, tenMebibytes]) {
    for (const speed of [0.25, 0.5, 1.25, 2, 4]) {
      for (const played of [30, 180, 400]) {
        // The same video, arriving at whatever length plays for `played` seconds at `speed`.
        const came = played * speed;
        assertEquals(
          fitEncode(came, 128_000, budget, speed),
          fitEncode(played, 128_000, budget),
          `${came} s at ${speed}`,
        );
        assertEquals(
          downloadLimits(came, budget, speed).shortSide,
          downloadLimits(played, budget).shortSide,
          `${came} s at ${speed}`,
        );
      }
    }
  }
  // A length nobody stated limits nothing, at any speed.
  assertEquals(downloadLimits(undefined, tenMebibytes, 2).shortSide, 720);

  // Six minutes at half speed are twelve, and the refusal says which of the two it means.
  assertThrows(
    () => fitEncode(360, 128_000, tenMebibytes, 0.5),
    Error,
    'This video is 12.0 minutes long at 0.5x. Discord takes no file over 10.5 MB here, which ' +
      'at the smallest size worth watching is about 9.8 minutes.',
  );
  assertThrows(
    () => downloadLimits(360, tenMebibytes, 0.5),
    Error,
    'This video is 12.0 minutes long at 0.5x.',
  );
  // And twelve at double speed are six, which fit.
  assertEquals(fitEncode(720, 128_000, tenMebibytes, 2).shortSide, 360);
});
