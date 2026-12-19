/**
 * Animated AVIF for Discord: how big and how fast it can be, and the ffmpeg arguments that make it.
 *
 * Discord shows an AVIF, attached or linked, through its media proxy, which converts it to an
 * animated WebP on first view. That conversion keeps only the first 2,000 frames, and when it
 * takes longer than about 30 s it answers 504 and the image stays broken. Both limits were
 * measured with test files, as attachments and as links; the numbers below come from those
 * measurements.
 */

import {
  type Colour,
  type FrameRate,
  GPU_DECODE_ARGS,
  lowestTerms,
  type MediaProbe,
  QUIET_ARGS,
  rateText,
  retimed,
  type Size,
} from './ffmpeg.ts';
import { positive } from './narrow.ts';
import { atSpeed, NORMAL_SPEED } from './speed.ts';

/**
 * What the plan is made from: ffprobe's view of the downloaded file's video stream, with its
 * frame rate and its length as they are at the speed it is to play at. Both limits are about
 * what is shown, and a clip at twice the speed shows twice the frames a second for half as long.
 */
export type AvifSource = Readonly<{
  /** The stream's index in the file. */
  index: number;
  /** As displayed, i.e. after any rotation the container asks for. */
  width: number;
  height: number;
  /** The average rate, so variable-rate phone video is counted by the frames it really has. */
  frameRate: FrameRate;
  durationSeconds: number;
  /** How fast it is to play: 1 is as it was made. */
  speed: number;
  pixelFormat?: string;
  colour?: Colour;
}>;

/** How ffmpeg is to read the source's colour, in names its `scale` filter accepts. */
export type SourceColour = Readonly<{
  matrix: string;
  range: 'tv' | 'pc';
  primaries: string;
  transfer: string;
}>;

export type AvifPlan = Readonly<{
  index: number;
  source: Size;
  speed: number;
  /** The source's rate at that speed. */
  sourceFrameRate: FrameRate;
  size: Size;
  frameRate: FrameRate;
  /** Frames the output is expected to have; never over the proxy's cap. */
  frames: number;
  /** Seconds Discord's proxy is predicted to take converting it for the full-size viewer. */
  predictedSeconds: number;
  colour: SourceColour;
}>;

/** Discord's proxy keeps this many frames and silently drops the rest. */
const FRAME_CAP = 2000;

/**
 * Seconds a conversion may be predicted to take. The proxy gives up at about 30 s; the
 * measurements suggest 22.5 s as safe, and server load was never measured, so this keeps a
 * further 20% in hand.
 */
const TIME_BUDGET = 18;

/** Fixed part of every conversion, in seconds. */
const CONVERSION_OVERHEAD = 1.5;

/**
 * Seconds per frame for the full-size viewer, by the AVIF's pixel count: 640x360, 1280x720 and
 * 1920x1080 sources, measured. The viewer costs more than the chat preview at every size, so a
 * file the viewer can open always previews in chat too.
 */
type Measured = Readonly<{ pixels: number; seconds: number }>;
const COST_360P: Measured = { pixels: 640 * 360, seconds: 0.008 };
const COST_720P: Measured = { pixels: 1280 * 720, seconds: 0.024 };
const COST_1080P: Measured = { pixels: 1920 * 1080, seconds: 0.041 };

/** Discord keeps 60 fps; a faster source is brought down to it or under. */
const MAX_FPS = 60;

/**
 * Below about 10 fps a clip stops reading as motion, so a clip that would need less is refused
 * instead. A hair under 10, so that a third of 29.97 counts as the 10 it is meant to be.
 */
const MIN_FPS = 9.9;

/**
 * Larger gains nothing in Discord's viewer, which is about 1536x864 on an ordinary screen.
 * Nothing bigger is worth downloading for one either.
 */
export const AVIF_SHORT_SIDE = 1080;

/**
 * NVENC's constant-quality target. On 1080p60 animation, cq 20 scored VMAF 97.7 at 5.0 MB for
 * 5 s against 97.6 at 3.3 MB for cq 24; Discord re-encodes to WebP at about quality 90, so
 * going lower mostly buys size.
 */
const CQ = 20;

/** Seconds between keyframes. Discord plays the file straight through, so seeking does not matter. */
const KEYFRAME_SECONDS = 5;

/** Ticks per second near this, and a whole multiple of the frame rate, so every frame lasts exactly. */
const TIMESCALE = 60000;

/** What every AVIF is: Discord's WebP is 8-bit 4:2:0 BT.709, so anything more is decode time wasted. */
const OUTPUT_COLOUR_ARGS: readonly string[] = [
  '-color_primaries',
  'bt709',
  '-color_trc',
  'bt709',
  '-colorspace',
  'bt709',
  '-color_range',
  'tv',
];

/** ffprobe matrix names, mapped to what `scale` accepts. Constant-luminance BT.2020 is treated as the usual kind. */
const MATRICES: Readonly<Record<string, string>> = {
  bt709: 'bt709',
  smpte170m: 'smpte170m',
  bt470bg: 'bt470bg',
  bt2020nc: 'bt2020nc',
  bt2020c: 'bt2020nc',
  fcc: 'fcc',
  smpte240m: 'smpte240m',
};

const PRIMARIES: readonly string[] = [
  'bt709',
  'bt470m',
  'bt470bg',
  'smpte170m',
  'smpte240m',
  'film',
  'bt2020',
  'smpte428',
  'smpte431',
  'smpte432',
  'jedec-p22',
  'ebu3213',
];

const TRANSFERS: readonly string[] = [
  'bt709',
  'gamma22',
  'gamma28',
  'smpte170m',
  'smpte240m',
  'linear',
  'iec61966-2-1',
  'iec61966-2-4',
  'bt1361e',
  'bt2020-10',
  'bt2020-12',
  'smpte2084',
  'smpte428',
  'arib-std-b67',
];

const fps = (frameRate: FrameRate): number => frameRate.numerator / frameRate.denominator;

/** The epsilon keeps 5 s at 60 fps at 300 frames when floating point makes it 300.00000001. */
const framesAt = (durationSeconds: number, frameRate: FrameRate): number =>
  Math.max(1, Math.ceil(durationSeconds * fps(frameRate) - 1e-6));

const even = (value: number): number => Math.max(2, Math.floor(value / 2) * 2);

/** `m:ss`, or `h:mm:ss` from an hour up: the way people read lengths. */
const clock = (seconds: number): string => {
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return minutes < 60
    ? `${minutes}:${pad(whole % 60)}`
    : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(whole % 60)}`;
};

/**
 * Pure. Seconds per frame for an AVIF of `pixels` pixels, linear in pixel count between the
 * measured sizes. Smaller than 640x360 is costed as 640x360, since nothing smaller was
 * measured; larger than 1080p continues the 720p-to-1080p slope.
 */
export const costPerFrame = (pixels: number): number => {
  const along = (from: Measured, to: Measured): number =>
    from.seconds + (pixels - from.pixels) * (to.seconds - from.seconds) / (to.pixels - from.pixels);
  if (pixels <= COST_360P.pixels) return COST_360P.seconds;
  if (pixels <= COST_720P.pixels) return along(COST_360P, COST_720P);
  return along(COST_720P, COST_1080P);
};

/** Pure. Seconds Discord's proxy is predicted to take converting `frames` frames of `size`. */
export const conversionSeconds = (size: Size, frames: number): number =>
  CONVERSION_OVERHEAD + frames * costPerFrame(size.width * size.height);

/** Pure. The part of a probed download that a plan is made from, as it is when played at `speed`. */
export const avifSource = (probe: MediaProbe, speed: number = NORMAL_SPEED): AvifSource => {
  const { video, durationSeconds } = probe;
  if (!video) throw new Error('The download has no video stream');
  if (!video.frameRate) throw new Error('The download does not say how fast its frames go by');
  return {
    index: video.index,
    width: video.width,
    height: video.height,
    frameRate: retimed(video.frameRate, speed),
    durationSeconds: durationSeconds / speed,
    speed,
    ...(video.pixelFormat === undefined ? {} : { pixelFormat: video.pixelFormat }),
    ...(video.colour === undefined ? {} : { colour: video.colour }),
  };
};

const tooLong = (durationSeconds: number, slowestFps: number, speed: number): Error =>
  new Error(
    `The clip is ${clock(durationSeconds)} long${atSpeed(speed)}, too long for an animated AVIF: ` +
      `Discord shows at most ${FRAME_CAP} frames, which at ${
        Number(slowestFps.toFixed(1))
      } fps is ` +
      `${clock(FRAME_CAP / slowestFps)}. Share it as a video instead.`,
  );

/**
 * Pure. Throws for a clip too long at any frame rate, which a site's own word for the length
 * settles before anything is downloaded. A length that is not known is found out afterwards.
 *
 * Sped up, a clip sheds frames, so what counts is the length it plays for. Slowed down, it has
 * the frames it came with and no more, each shown for longer, so its own length still does.
 */
export const checkAvifLength = (
  durationSeconds: number | undefined,
  speed: number = NORMAL_SPEED,
): void => {
  if (durationSeconds === undefined) return;
  const faster = Math.max(speed, NORMAL_SPEED);
  const seconds = durationSeconds / faster;
  if (seconds * MIN_FPS > FRAME_CAP) throw tooLong(seconds, Math.ceil(MIN_FPS), faster);
};

/**
 * The source's rate divided by the smallest whole number that brings it to 60 or under and the
 * whole clip under the frame cap. Keeping every nth frame keeps motion even, where a rate in
 * between would drop one frame in six to make 50 of 60, and stutter. Fewer frames also leave
 * more of the time budget for each, which is resolution.
 */
const chooseFrameRate = (source: AvifSource): FrameRate => {
  const { numerator, denominator } = source.frameRate;
  const sourceFps = fps(source.frameRate);
  const first = Math.max(1, Math.ceil(sourceFps / MAX_FPS - 1e-9));
  // Slow motion is as smooth as the frames the clip came with, so the floor slows down with
  // it: what is kept is never less than 10 of them for each second of the clip itself, and
  // a clip that can be animated at its own speed can be animated at any slower one.
  const floor = MIN_FPS * Math.min(source.speed, NORMAL_SPEED);
  // A source already slower than the floor is kept as it is: it has no frames to spare.
  const last = Math.max(first, Math.floor(sourceFps / floor + 1e-9));
  for (let every = first; every <= last; every++) {
    const candidate = lowestTerms(numerator, denominator * every);
    if (framesAt(source.durationSeconds, candidate) <= FRAME_CAP) return candidate;
  }

  throw tooLong(
    source.durationSeconds,
    fps(lowestTerms(numerator, denominator * last)),
    source.speed,
  );
};

/** The source's size with its shorter side at `shortSide`, aspect ratio kept, both sides even. */
const sizeAt = (source: Size, shortSide: number): Size => {
  const short = Math.min(source.width, source.height);
  const long = Math.max(source.width, source.height);
  const longSide = even(Math.round(long * shortSide / short));
  return source.height > source.width
    ? { width: shortSide, height: longSide }
    : { width: longSide, height: shortSide };
};

/** The largest size, never above the source's or 1080 on the short side, that converts in time. */
const chooseSize = (source: Size, frames: number): Size => {
  const start = even(Math.min(source.width, source.height, AVIF_SHORT_SIDE));
  for (let shortSide = start; shortSide >= 2; shortSide -= 2) {
    const size = sizeAt(source, shortSide);
    if (conversionSeconds(size, frames) <= TIME_BUDGET) return size;
  }
  // The cost model bottoms out at 8 ms a frame, which fits 2,000 frames within the budget.
  throw new Error(`No size of ${source.width}x${source.height} converts ${frames} frames in time`);
};

/** SD sizes are BT.601 when untagged, everything else BT.709: what players assume too. */
const isStandardDefinition = (source: Size): boolean => source.width < 1280 && source.height <= 576;

const known = (names: readonly string[], name: string | undefined): string | undefined =>
  name !== undefined && names.includes(name) ? name : undefined;

/** Pure. How to read the source's colour: its tags where `scale` knows them, a guess by size where not. */
export const sourceColour = (source: AvifSource): SourceColour => {
  const guess = isStandardDefinition(source) ? 'smpte170m' : 'bt709';
  const tags = source.colour ?? {};
  const fullRange = tags.range === 'pc' ||
    (tags.range !== 'tv' && (source.pixelFormat ?? '').startsWith('yuvj'));
  return {
    matrix: MATRICES[tags.matrix ?? ''] ?? guess,
    range: fullRange ? 'pc' : 'tv',
    primaries: known(PRIMARIES, tags.primaries) ?? guess,
    transfer: known(TRANSFERS, tags.transfer) ?? 'bt709',
  };
};

/**
 * Pure. The largest, smoothest animated AVIF Discord will reliably animate, for the whole clip.
 *
 * Frame rate answers the frame cap: the source's own, up to 60, or every second, third, nth
 * frame of it until the whole clip fits in 2,000, and refused below 10 fps rather than cut short.
 * Resolution answers the time budget: the largest size, never upscaled and at most 1080 on the
 * short side, whose predicted conversion for the full-size viewer stays within 18 s.
 */
export const planAvif = (source: AvifSource): AvifPlan => {
  const { width, height, durationSeconds } = source;
  if (!positive(width) || !positive(height) || !positive(fps(source.frameRate))) {
    throw new Error(`Cannot make an animated AVIF of a ${width}x${height} video`);
  }
  if (!positive(durationSeconds)) throw new Error('The video has no known duration');

  const frameRate = chooseFrameRate(source);
  const frames = framesAt(durationSeconds, frameRate);
  const size = chooseSize({ width, height }, frames);
  return {
    index: source.index,
    source: { width, height },
    speed: source.speed,
    sourceFrameRate: source.frameRate,
    size,
    frameRate,
    frames,
    predictedSeconds: conversionSeconds(size, frames),
    colour: sourceColour(source),
  };
};

/**
 * Scaling, colour conversion to BT.709 limited range and 8-bit 4:2:0 in one swscale pass, which
 * converts primaries and transfer too, not only the matrix: a BT.601 source re-tagged as BT.709
 * came out 17 dB from the colour-managed source, converted this way 31 dB. Every input is named
 * so an untagged source is read by the guess in `sourceColour`, not by swscale's default.
 */
const scaleFilter = (plan: AvifPlan): string => {
  const { size, colour } = plan;
  return [
    `scale=${size.width}:${size.height}`,
    'flags=lanczos+accurate_rnd',
    `in_color_matrix=${colour.matrix}`,
    'out_color_matrix=bt709',
    `in_range=${colour.range}`,
    'out_range=tv',
    `in_primaries=${colour.primaries}`,
    'out_primaries=bt709',
    `in_transfer=${colour.transfer}`,
    'out_transfer=bt709',
  ].join(':');
};

/**
 * Pure. One ffmpeg pass from `input` to a silent, looping animated AVIF at `output`.
 *
 * Always an encode, never a stream copy: a stream-copied AV1 track was once taken by Discord
 * for a still picture. The `fps` filter makes the frame count exactly what the plan counted;
 * `-frames:v` is a backstop so a container that understated its duration still cannot pass
 * the cap. At another speed every frame is given its new time first, and the `fps` filter
 * then picks from the frames as they go by at that speed.
 */
export const avifArgs = (input: string, output: string, plan: AvifPlan): string[] => {
  const { numerator, denominator } = plan.frameRate;
  const retime = plan.speed === NORMAL_SPEED ? [] : [`setpts=PTS/${plan.speed}`];
  return [
    ...QUIET_ARGS,
    ...GPU_DECODE_ARGS,
    '-i',
    input,
    '-map',
    `0:${plan.index}`,
    '-an',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-vf',
    // Rate first, so frames that are dropped are never scaled.
    [...retime, `fps=${numerator}/${denominator}`, scaleFilter(plan), 'format=yuv420p'].join(','),
    '-frames:v',
    String(FRAME_CAP),
    '-c:v',
    'av1_nvenc',
    // The slowest preset and NVENC's best tuning: the encode takes seconds, and the file is
    // seen at full size.
    '-preset',
    'p7',
    '-tune',
    'uhq',
    '-multipass',
    'fullres',
    '-rc',
    'vbr',
    '-cq',
    String(CQ),
    '-b:v',
    '0',
    '-rc-lookahead',
    '32',
    '-spatial-aq',
    '1',
    '-temporal-aq',
    '1',
    '-g',
    String(Math.ceil(KEYFRAME_SECONDS * fps(plan.frameRate))),
    ...OUTPUT_COLOUR_ARGS,
    '-movie_timescale',
    String(numerator * Math.max(1, Math.round(TIMESCALE / numerator))),
    '-loop',
    '0',
    '-f',
    'avif',
    output,
  ];
};

/** Pure. A plan as one line of log. */
export const describeAvifPlan = (plan: AvifPlan): string => {
  const { source, size, colour } = plan;
  const resized = source.width !== size.width || source.height !== size.height;
  const slowed = fps(plan.frameRate) !== fps(plan.sourceFrameRate);
  const recoloured = colour.matrix !== 'bt709' || colour.range !== 'tv' ||
    colour.primaries !== 'bt709' || colour.transfer !== 'bt709';
  return [
    `av1_nvenc cq ${CQ}`,
    resized
      ? `${source.width}x${source.height} to ${size.width}x${size.height}`
      : `${size.width}x${size.height}`,
    slowed
      ? `${rateText(plan.sourceFrameRate)} to ${rateText(plan.frameRate)} fps`
      : `${rateText(plan.frameRate)} fps`,
    ...(plan.speed === NORMAL_SPEED ? [] : [atSpeed(plan.speed).trim()]),
    `${plan.frames} frames`,
    `Discord ~${plan.predictedSeconds.toFixed(1)} s`,
    ...(recoloured
      ? [
        `colour ${colour.matrix}/${colour.primaries}/${colour.transfer} ${colour.range} to bt709 tv`,
      ]
      : []),
  ].join(', ');
};
