import { assert, assertAlmostEquals, assertEquals, assertThrows } from '@std/assert';
import type { FrameRate, MediaProbe, Size } from './ffmpeg.ts';
import {
  avifArgs,
  type AvifPlan,
  type AvifSource,
  avifSource,
  checkAvifLength,
  conversionSeconds,
  costPerFrame,
  describeAvifPlan,
  planAvif,
  type SourceColour,
  sourceColour,
} from './avif.ts';

const fps = (numerator: number, denominator = 1): FrameRate => ({ numerator, denominator });

/** A tagged BT.709 1080p60 clip; each case changes what it is about. */
const source = (overrides: Partial<AvifSource> = {}): AvifSource => ({
  index: 0,
  width: 1920,
  height: 1080,
  frameRate: fps(60),
  durationSeconds: 5,
  speed: 1,
  pixelFormat: 'yuv420p',
  colour: { matrix: 'bt709', range: 'tv', primaries: 'bt709', transfer: 'bt709' },
  ...overrides,
});

const BT709: SourceColour = { matrix: 'bt709', range: 'tv', primaries: 'bt709', transfer: 'bt709' };

Deno.test('costPerFrame follows the measured viewer costs and runs straight between them', () => {
  const cases: ReadonlyArray<readonly [number, number]> = [
    [100 * 100, 0.008],
    [640 * 360, 0.008],
    // Halfway between 360p and 720p by pixel count.
    [576_000, 0.016],
    [1280 * 720, 0.024],
    [1920 * 1080, 0.041],
    // Past 1080p the 720p-to-1080p slope carries on.
    [2560 * 1080, 0.0512],
  ];
  for (const [pixels, expected] of cases) assertAlmostEquals(costPerFrame(pixels), expected, 1e-9);
});

Deno.test('conversionSeconds reproduces the measured conversions it was built from', () => {
  // 1080p60, 10 s: the viewer took 26.2 s; 720p30, 30 s: 21-24 s.
  assertAlmostEquals(conversionSeconds({ width: 1920, height: 1080 }, 600), 26.1, 1e-9);
  assertAlmostEquals(conversionSeconds({ width: 1280, height: 720 }, 900), 23.1, 1e-9);
});

Deno.test('planAvif keeps the rate when it can, lowers it to fit 2,000 frames, and sizes to fit 18 s', () => {
  type Expected = Readonly<{ size: Size; frameRate: FrameRate; frames: number }>;
  const cases: ReadonlyArray<readonly [string, Partial<AvifSource>, Expected]> = [
    [
      'a short 1080p60 clip keeps everything',
      {},
      { size: { width: 1920, height: 1080 }, frameRate: fps(60), frames: 300 },
    ],
    [
      '10 s of 1080p60 keeps 60 fps and gives up resolution instead',
      { durationSeconds: 10 },
      { size: { width: 1432, height: 806 }, frameRate: fps(60), frames: 600 },
    ],
    [
      '30 s of 720p30',
      { width: 1280, height: 720, frameRate: fps(30), durationSeconds: 30 },
      { size: { width: 1094, height: 616 }, frameRate: fps(30), frames: 900 },
    ],
    [
      'NTSC rates are kept exactly',
      { width: 1280, height: 720, frameRate: fps(30000, 1001), durationSeconds: 30 },
      { size: { width: 1094, height: 616 }, frameRate: fps(30000, 1001), frames: 900 },
    ],
    [
      '40 s of 60 fps is 2,400 frames, so every second frame, which also buys resolution',
      { durationSeconds: 40 },
      { size: { width: 920, height: 518 }, frameRate: fps(30), frames: 1200 },
    ],
    [
      '90 s of 30 fps keeps every second frame',
      { frameRate: fps(30), durationSeconds: 90 },
      { size: { width: 856, height: 482 }, frameRate: fps(15), frames: 1350 },
    ],
    [
      '100 s of 24 fps keeps every second frame',
      { frameRate: fps(24), durationSeconds: 100 },
      { size: { width: 920, height: 518 }, frameRate: fps(12), frames: 1200 },
    ],
    [
      '180 s of 4K60 keeps every sixth frame',
      { width: 3840, height: 2160, durationSeconds: 180 },
      { size: { width: 704, height: 396 }, frameRate: fps(10), frames: 1800 },
    ],
    [
      '200 s is the longest clip: exactly 10 fps',
      { frameRate: fps(30), durationSeconds: 200 },
      { size: { width: 654, height: 368 }, frameRate: fps(10), frames: 2000 },
    ],
    [
      'a third of 29.97 counts as 10 fps',
      { frameRate: fps(30000, 1001), durationSeconds: 200.1 },
      { size: { width: 654, height: 368 }, frameRate: fps(10000, 1001), frames: 2000 },
    ],
    [
      'a short 4K clip is held to 1080 on the short side',
      { width: 3840, height: 2160, durationSeconds: 2 },
      { size: { width: 1920, height: 1080 }, frameRate: fps(60), frames: 120 },
    ],
    [
      'faster than 60 fps comes down to 60',
      { frameRate: fps(120), durationSeconds: 10 },
      { size: { width: 1432, height: 806 }, frameRate: fps(60), frames: 600 },
    ],
    [
      '144 fps has no whole step to 60, so every third frame',
      { frameRate: fps(144), durationSeconds: 10 },
      { size: { width: 1696, height: 954 }, frameRate: fps(48), frames: 480 },
    ],
    [
      'a slow source is never given frames it does not have',
      { frameRate: fps(5), durationSeconds: 250 },
      { size: { width: 896, height: 504 }, frameRate: fps(5), frames: 1250 },
    ],
    [
      'portrait is costed by pixels, the same as landscape',
      { width: 1080, height: 1920, frameRate: fps(30), durationSeconds: 10 },
      { size: { width: 1080, height: 1920 }, frameRate: fps(30), frames: 300 },
    ],
    [
      'portrait that has to shrink keeps its shape',
      { width: 1080, height: 1920, durationSeconds: 15 },
      { size: { width: 616, height: 1094 }, frameRate: fps(60), frames: 900 },
    ],
    [
      'a small source is never upscaled',
      { width: 480, height: 270, frameRate: fps(30), durationSeconds: 60 },
      { size: { width: 480, height: 270 }, frameRate: fps(30), frames: 1800 },
    ],
    [
      'odd dimensions come out even',
      { width: 853, height: 479, frameRate: fps(30) },
      { size: { width: 850, height: 478 }, frameRate: fps(30), frames: 150 },
    ],
    [
      'square',
      { width: 1080, height: 1080, frameRate: fps(30), durationSeconds: 10 },
      { size: { width: 1080, height: 1080 }, frameRate: fps(30), frames: 300 },
    ],
    [
      'ultrawide keeps 1080 lines when it fits',
      { width: 2560, height: 1080, frameRate: fps(30) },
      { size: { width: 2560, height: 1080 }, frameRate: fps(30), frames: 150 },
    ],
  ];

  for (const [name, overrides, expected] of cases) {
    const plan = planAvif(source(overrides));
    assertEquals(
      { size: plan.size, frameRate: plan.frameRate, frames: plan.frames },
      expected,
      name,
    );
    assert(plan.frames <= 2000, name);
    assert(plan.predictedSeconds <= 18, `${name}: ${plan.predictedSeconds}`);
    // The largest size that fits: two lines more on the short side would not.
    const short = Math.min(plan.size.width, plan.size.height);
    const sourceShort = Math.min(plan.source.width, plan.source.height, 1080);
    if (short + 2 <= sourceShort) {
      const ratio = (short + 2) / short;
      const bigger = { width: plan.size.width * ratio, height: plan.size.height * ratio };
      assert(conversionSeconds(bigger, plan.frames) > 18, `${name}: could be bigger`);
    }
  }
});

Deno.test('planAvif refuses what cannot work, with a reason a person can act on', () => {
  const cases: ReadonlyArray<readonly [Partial<AvifSource>, string]> = [
    [{ frameRate: fps(30), durationSeconds: 201 }, 'The clip is 3:21 long'],
    [{ durationSeconds: 3600 }, 'at 10 fps is 3:20'],
    // Half of 24 fps is the slowest it goes: a third would be 8.
    [{ frameRate: fps(24000, 1001), durationSeconds: 170 }, 'at 12 fps is 2:46'],
    [{ frameRate: fps(5), durationSeconds: 500 }, 'at 5 fps is 6:40'],
    [{ durationSeconds: 0 }, 'no known duration'],
    [{ width: 0 }, 'Cannot make an animated AVIF'],
    [{ frameRate: fps(0) }, 'Cannot make an animated AVIF'],
  ];
  for (const [overrides, message] of cases) {
    assertThrows(() => planAvif(source(overrides)), Error, message);
  }
});

Deno.test('sourceColour reads the tags it can and guesses by size for the rest', () => {
  const cases: ReadonlyArray<readonly [string, Partial<AvifSource>, SourceColour]> = [
    ['tagged BT.709', {}, BT709],
    ['untagged HD is BT.709', { colour: {} }, BT709],
    [
      'untagged SD is BT.601',
      { width: 720, height: 480, colour: undefined },
      { matrix: 'smpte170m', range: 'tv', primaries: 'smpte170m', transfer: 'bt709' },
    ],
    [
      'tagged PAL',
      {
        width: 720,
        height: 576,
        colour: { matrix: 'bt470bg', range: 'tv', primaries: 'bt470bg', transfer: 'smpte170m' },
      },
      { matrix: 'bt470bg', range: 'tv', primaries: 'bt470bg', transfer: 'smpte170m' },
    ],
    [
      'HDR10 is read as it is, so swscale converts it',
      {
        pixelFormat: 'yuv420p10le',
        colour: { matrix: 'bt2020nc', range: 'tv', primaries: 'bt2020', transfer: 'smpte2084' },
      },
      { matrix: 'bt2020nc', range: 'tv', primaries: 'bt2020', transfer: 'smpte2084' },
    ],
    [
      'constant-luminance BT.2020 is read as the usual kind',
      { colour: { matrix: 'bt2020c', primaries: 'bt2020', transfer: 'arib-std-b67' } },
      { matrix: 'bt2020nc', range: 'tv', primaries: 'bt2020', transfer: 'arib-std-b67' },
    ],
    [
      'JPEG pixel formats are full range unless tagged otherwise',
      { pixelFormat: 'yuvj420p', colour: {} },
      { ...BT709, range: 'pc' },
    ],
    [
      'a range tag wins over the pixel format',
      { pixelFormat: 'yuvj420p', colour: { range: 'tv' } },
      BT709,
    ],
    ['full range', { colour: { range: 'pc' } }, { ...BT709, range: 'pc' }],
    [
      'names swscale does not know are guessed',
      { colour: { matrix: 'unknown', primaries: 'reserved', transfer: 'log100' } },
      BT709,
    ],
    [
      'a phone-sized portrait is HD, not SD',
      { width: 480, height: 854, colour: {} },
      BT709,
    ],
  ];
  for (const [name, overrides, expected] of cases) {
    assertEquals(sourceColour(source(overrides)), expected, name);
  }
});

Deno.test('avifSource takes what a plan needs from a probed download', () => {
  const probe: MediaProbe = {
    durationSeconds: 12.5,
    bytes: 1,
    video: {
      index: 1,
      codec: 'vp9',
      width: 1080,
      height: 1920,
      pixelFormat: 'yuv420p',
      frameRate: fps(30000, 1001),
      colour: { matrix: 'bt709' },
    },
    audio: { codec: 'opus' },
  };
  assertEquals(avifSource(probe), {
    index: 1,
    width: 1080,
    height: 1920,
    frameRate: fps(30000, 1001),
    durationSeconds: 12.5,
    speed: 1,
    pixelFormat: 'yuv420p',
    colour: { matrix: 'bt709' },
  });

  // What the file does not say is left out, never set to `undefined`.
  const bare = { index: 0, codec: 'h264', width: 640, height: 360 };
  assertEquals(
    avifSource({ durationSeconds: 3, bytes: 1, video: { ...bare, frameRate: fps(25) } }),
    { index: 0, width: 640, height: 360, frameRate: fps(25), durationSeconds: 3, speed: 1 },
  );
  assertThrows(() => avifSource({ durationSeconds: 3, bytes: 1 }), Error, 'no video stream');
  assertThrows(
    () => avifSource({ durationSeconds: 3, bytes: 1, video: bare }),
    Error,
    'does not say how fast its frames go by',
  );
});

Deno.test('checkAvifLength refuses, before any download, only what no frame rate could save', () => {
  // 2,000 frames at the slowest rate allowed is 3:22. A length nobody stated is not a reason.
  for (const length of [undefined, 0, 5, 200, 202]) checkAvifLength(length);
  assertThrows(
    () => checkAvifLength(203),
    Error,
    'The clip is 3:23 long, too long for an animated AVIF: Discord shows at most 2000 frames, ' +
      'which at 10 fps is 3:20. Share it as a video instead.',
  );
  assertThrows(() => checkAvifLength(2 * 3600 + 61), Error, 'The clip is 2:01:01 long');
});

Deno.test('avifArgs encodes a silent, looping, 8-bit BT.709 AVIF on the GPU', () => {
  assertEquals(avifArgs('in.mp4', 'out.avif', planAvif(source({ index: 1 }))), [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostats',
    '-y',
    '-hwaccel',
    'cuda',
    '-i',
    'in.mp4',
    '-map',
    '0:1',
    '-an',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-vf',
    'fps=60/1,scale=1920:1080:flags=lanczos+accurate_rnd:in_color_matrix=bt709:out_color_matrix=bt709' +
    ':in_range=tv:out_range=tv:in_primaries=bt709:out_primaries=bt709:in_transfer=bt709' +
    ':out_transfer=bt709,format=yuv420p',
    '-frames:v',
    '2000',
    '-c:v',
    'av1_nvenc',
    '-preset',
    'p7',
    '-tune',
    'uhq',
    '-multipass',
    'fullres',
    '-rc',
    'vbr',
    '-cq',
    '20',
    '-b:v',
    '0',
    '-rc-lookahead',
    '32',
    '-spatial-aq',
    '1',
    '-temporal-aq',
    '1',
    '-g',
    '300',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-colorspace',
    'bt709',
    '-color_range',
    'tv',
    '-movie_timescale',
    '60000',
    '-loop',
    '0',
    '-f',
    'avif',
    'out.avif',
  ]);
});

const valueAfter = (args: readonly string[], flag: string): string | undefined =>
  args[args.indexOf(flag) + 1];

Deno.test('avifArgs follows the plan: rate, size, colour, keyframes and timescale', () => {
  const cases: ReadonlyArray<
    readonly [string, Partial<AvifSource>, Readonly<Record<string, string>>, readonly string[]]
  > = [
    [
      'a long SD clip',
      { width: 720, height: 480, frameRate: fps(30000, 1001), durationSeconds: 90, colour: {} },
      { '-g': '75', '-movie_timescale': '60000' },
      ['fps=15000/1001', 'scale=720:480', 'in_color_matrix=smpte170m', 'in_primaries=smpte170m'],
    ],
    [
      'NTSC, kept',
      { width: 1280, height: 720, frameRate: fps(30000, 1001), durationSeconds: 3 },
      { '-g': '150', '-movie_timescale': '60000' },
      ['fps=30000/1001', 'scale=1280:720'],
    ],
    [
      '24000/1001 gets a timescale it divides',
      { frameRate: fps(24000, 1001), durationSeconds: 3 },
      { '-g': '120', '-movie_timescale': '72000' },
      ['fps=24000/1001'],
    ],
    [
      'HDR10',
      {
        width: 3840,
        height: 2160,
        durationSeconds: 2,
        pixelFormat: 'yuv420p10le',
        colour: { matrix: 'bt2020nc', range: 'tv', primaries: 'bt2020', transfer: 'smpte2084' },
      },
      { '-colorspace': 'bt709', '-color_trc': 'bt709' },
      [
        'scale=1920:1080',
        'in_color_matrix=bt2020nc',
        'in_primaries=bt2020',
        'in_transfer=smpte2084',
        'out_transfer=bt709',
        'format=yuv420p',
      ],
    ],
  ];
  for (const [name, overrides, values, filterParts] of cases) {
    const args = avifArgs('in', 'out.avif', planAvif(source(overrides)));
    for (const [flag, value] of Object.entries(values)) {
      assertEquals(valueAfter(args, flag), value, `${name}: ${flag}`);
    }
    const filter = valueAfter(args, '-vf') ?? '';
    for (const part of filterParts) assert(filter.includes(part), `${name}: ${part} in ${filter}`);
    assert(!args.includes('copy'), `${name}: never a stream copy`);
  }
});

Deno.test('describeAvifPlan says what changed', () => {
  const cases: ReadonlyArray<readonly [Partial<AvifSource>, string]> = [
    [{}, 'av1_nvenc cq 20, 1920x1080, 60 fps, 300 frames, Discord ~13.8 s'],
    [
      { width: 720, height: 480, frameRate: fps(30000, 1001), durationSeconds: 90, colour: {} },
      'av1_nvenc cq 20, 720x480, 30000/1001 to 15000/1001 fps, 1349 frames, Discord ~15.9 s, ' +
      'colour smpte170m/smpte170m/bt709 tv to bt709 tv',
    ],
  ];
  for (const [overrides, expected] of cases) {
    assertEquals(describeAvifPlan(planAvif(source(overrides))), expected);
  }
});

Deno.test('every plan up to the longest clip stays within both limits', () => {
  const sizes: readonly Size[] = [
    { width: 3840, height: 2160 },
    { width: 1920, height: 1080 },
    { width: 1080, height: 1920 },
    { width: 1280, height: 720 },
    { width: 640, height: 360 },
  ];
  // Each rate with the longest clip, in seconds, that 2,000 of its frames at 10 fps or more cover.
  const rates: ReadonlyArray<readonly [FrameRate, number]> = [
    [fps(24000, 1001), 166],
    [fps(30000, 1001), 200],
    [fps(30), 200],
    [fps(60), 200],
    [fps(144), 194],
  ];
  for (const size of sizes) {
    for (const [rate, longest] of rates) {
      for (let durationSeconds = 0.5; durationSeconds <= longest; durationSeconds += 0.5) {
        const plan = planAvif(source({ ...size, frameRate: rate, durationSeconds }));
        assert(plan.frames <= 2000);
        assert(plan.predictedSeconds <= 18);
        assert(plan.size.width % 2 === 0 && plan.size.height % 2 === 0);
        assert(plan.size.width <= size.width && plan.size.height <= size.height);
        const planned = plan.frameRate.numerator / plan.frameRate.denominator;
        assert(planned >= 9.9 && planned <= 60);
        // Every nth frame of the source, never a rate in between.
        const every = rate.numerator / rate.denominator / planned;
        assertAlmostEquals(every, Math.round(every), 1e-9);
      }
    }
  }
});

/** A 1080p30 download of `durationSeconds`, as ffprobe describes it. */
const download = (durationSeconds: number): MediaProbe => ({
  durationSeconds,
  bytes: 1,
  video: {
    index: 0,
    codec: 'h264',
    width: 1920,
    height: 1080,
    pixelFormat: 'yuv420p',
    frameRate: fps(30),
    colour: BT709,
  },
});

Deno.test('avifSource at another speed: the frames go by that much faster for that much less time', () => {
  const cases: ReadonlyArray<readonly [number, FrameRate, number]> = [
    [1, fps(30), 10],
    [2, fps(60), 5],
    [4, fps(120), 2.5],
    [0.5, fps(15), 20],
    [0.25, fps(15, 2), 40],
  ];
  for (const [speed, frameRate, durationSeconds] of cases) {
    const { index, width, height, ...timing } = avifSource(download(10), speed);
    assertEquals([index, width, height], [0, 1920, 1080]);
    assertEquals(timing, {
      frameRate,
      durationSeconds,
      speed,
      pixelFormat: 'yuv420p',
      colour: BT709,
    });
  }
});

Deno.test('planAvif at another speed keeps the frames it can show and drops the rest', () => {
  type Expected = Readonly<{ frameRate: FrameRate; frames: number }>;
  const cases: ReadonlyArray<readonly [string, number, number, Expected]> = [
    ['as it was made', 10, 1, { frameRate: fps(30), frames: 300 }],
    // 30 fps at twice the speed is 60, which Discord still shows: nothing is lost.
    ['twice as fast, every frame kept', 10, 2, { frameRate: fps(60), frames: 300 }],
    // At four times it would be 120 fps, so every other frame goes.
    ['four times as fast, half the frames', 10, 4, { frameRate: fps(60), frames: 150 }],
    // Slowed down there is nothing to add: the same frames, each shown for longer.
    ['half as fast', 10, 0.5, { frameRate: fps(15), frames: 300 }],
    ['a quarter as fast, under the usual floor', 10, 0.25, { frameRate: fps(15, 2), frames: 300 }],
    // 250 s is too long to animate at any rate, and 125 s is not.
    ['too long until it is sped up', 250, 2, { frameRate: fps(15), frames: 1875 }],
    // 70 s is 2,100 frames, so every other one goes, as it would at the clip's own speed.
    ['slowed, and thinned no more than it would be anyway', 70, 0.5, {
      frameRate: fps(15, 2),
      frames: 1050,
    }],
    ['a long clip at a quarter of the speed', 200, 0.25, { frameRate: fps(5, 2), frames: 2000 }],
  ];
  for (const [name, seconds, speed, expected] of cases) {
    const plan = planAvif(avifSource(download(seconds), speed));
    assertEquals({ frameRate: plan.frameRate, frames: plan.frames }, expected, name);
    assertEquals(plan.speed, speed, name);
    assert(plan.frames <= 2000, name);
    assert(plan.predictedSeconds <= 18, name);
  }

  assertThrows(() => planAvif(avifSource(download(250))), Error, 'The clip is 4:10 long, too long');
  // What is too long at its own speed is too long slowed down: it has the same frames.
  assertThrows(
    () => planAvif(avifSource(download(250), 0.5)),
    Error,
    'The clip is 8:20 long at 0.5x, too long for an animated AVIF: Discord shows at most ' +
      '2000 frames, which at 5 fps is 6:40. Share it as a video instead.',
  );
});

Deno.test('planAvif: a slowed clip shows the frames it would at its own speed, for longer', () => {
  const rates = [fps(24), fps(25), fps(30000, 1001), fps(30), fps(50), fps(60)];
  const attempt = (source: () => AvifSource): AvifPlan | undefined => {
    try {
      return planAvif(source());
    } catch {
      return undefined;
    }
  };
  let planned = 0;
  let refused = 0;
  for (const frameRate of rates) {
    for (const seconds of [3, 40, 90, 150, 200]) {
      const probe = download(seconds);
      const clip: MediaProbe = { ...probe, video: probe.video && { ...probe.video, frameRate } };
      const own = attempt(() => avifSource(clip));
      for (const speed of [0.25, 0.5, 0.75]) {
        const name = `${seconds} s of ${frameRate.numerator}/${frameRate.denominator} at ${speed}`;
        const slowed = attempt(() => avifSource(clip, speed));
        // What cannot be animated at its own speed cannot be slowed down either, and the reverse.
        assertEquals(slowed === undefined, own === undefined, name);
        if (!own || !slowed) {
          refused++;
          continue;
        }
        planned++;
        // One frame of slack: the same product, rounded after a different division.
        assertAlmostEquals(slowed.frames, own.frames, 1, name);
        assertAlmostEquals(
          slowed.frameRate.numerator / slowed.frameRate.denominator,
          own.frameRate.numerator / own.frameRate.denominator * speed,
          1e-9,
          name,
        );
        assertEquals(slowed.size, own.size, name);
      }
    }
  }
  // Both kinds were met, or the loop above proved nothing about one of them.
  assert(planned > 0 && refused > 0, `${planned} planned, ${refused} refused`);
});

Deno.test('avifArgs at another speed give every frame its new time before choosing among them', () => {
  const filterOf = (speed: number): string =>
    valueAfter(avifArgs('in', 'out.avif', planAvif(avifSource(download(10), speed))), '-vf') ?? '';
  assert(filterOf(1).startsWith('fps=30/1,'), filterOf(1));
  assert(filterOf(2).startsWith('setpts=PTS/2,fps=60/1,'), filterOf(2));
  assert(filterOf(4).startsWith('setpts=PTS/4,fps=60/1,'), filterOf(4));
  assert(filterOf(0.25).startsWith('setpts=PTS/0.25,fps=15/2,'), filterOf(0.25));

  // 1.5 s to start and 0.041 s for each of 150 frames of 1080p.
  assertEquals(
    describeAvifPlan(planAvif(avifSource(download(10), 4))),
    'av1_nvenc cq 20, 1920x1080, 120 to 60 fps, at 4x, 150 frames, Discord ~7.7 s',
  );
});

Deno.test('checkAvifLength at another speed: faster sheds frames, slower adds none', () => {
  // 203 s is too long as it is, and 101.5 s is not.
  checkAvifLength(203, 2);
  checkAvifLength(404, 2);
  assertThrows(
    () => checkAvifLength(406, 2),
    Error,
    'The clip is 3:23 long at 2x, too long for an animated AVIF',
  );
  // Slowed down, a clip has the frames it came with: its own length is what counts.
  for (const speed of [0.25, 0.5, 0.75]) {
    checkAvifLength(202, speed);
    assertThrows(
      () => checkAvifLength(203, speed),
      Error,
      'The clip is 3:23 long, too long for an animated AVIF',
    );
  }
  checkAvifLength(undefined, 4);
});
