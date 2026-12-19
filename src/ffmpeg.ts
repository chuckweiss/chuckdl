/** ffprobe and ffmpeg: what a file is, what to do with it, and the arguments that do it. */

import type { Budget, Codec } from './types.ts';
import { ASSUMED_AUDIO_BITRATE, type Fit, fitEncode } from './budget.ts';
import { MINUTE } from './format.ts';
import { isRecord, positive, text } from './narrow.ts';
import { run } from './process.ts';
import { atSpeed, NORMAL_SPEED } from './speed.ts';

const FFMPEG = 'ffmpeg';
const FFPROBE = 'ffprobe';

/**
 * What an encode aims for, per codec, when its length leaves room. Bitrates are in bits per second.
 *
 * cq 32 was chosen with a slower preset: 1.0-1.4 Mbit/s at VMAF 91-93 on ordinary 720p60.
 * The ceilings: a rally onboard wants 3.4 Mbit/s of h265 at cq 32 and still scores VMAF 87 held
 * to 2 Mbit/s, and h264 needs about 20% more bits for the same score.
 */
const TARGET: Readonly<Record<Codec, Readonly<{ cq: number; maxBitrate: number }>>> = {
  h265: { cq: 32, maxBitrate: 2_000_000 },
  h264: { cq: 32, maxBitrate: 2_500_000 },
};

/** Plenty for stereo AAC-LC. */
const AUDIO_BITRATE = 96_000;

/** Audio that plays everywhere a produced video does, so it is never encoded again. */
const KEPT_AUDIO: readonly string[] = ['aac', 'opus'];

/**
 * The fastest preset. On 720p60 it encodes 1800 to 2100 frames a second where p5 managed 930,
 * scores within 0.3 VMAF of it at the same cq and ceiling, and spends about 12% more bits.
 */
const NVENC_PRESET = 'p1';

/**
 * Rate-control window. The ceiling is what makes a long video fit, so it has to hold, and with
 * `-maxrate` equal to it and this window it does: 307 kbit/s came out for 300 asked, 609 for 600,
 * 2017 for 2000. A `-maxrate` above the target is what the encoder then spends (450 for 300).
 */
const VBV_SECONDS = 2;

const ENCODER: Readonly<Record<Codec, string>> = { h264: 'h264_nvenc', h265: 'hevc_nvenc' };

/** 8-bit 4:2:0: of each codec's profiles, the one the most players decode. */
const PROFILE: Readonly<Record<Codec, string>> = { h264: 'high', h265: 'main' };

/** 8-bit 4:2:0. Anything else (10-bit, 4:4:4) is encoded even when the codec could be kept. */
const PLAYABLE_PIXEL_FORMATS: readonly string[] = ['yuv420p', 'yuvj420p'];

/**
 * Decoding on the GPU, with the frames handed back in system memory. Everything after the
 * decoder (rotation, scaling, pixel format) is then the same whether the GPU could decode
 * the source or not, and when it cannot (4:4:4 H.264, MJPEG, ProRes) ffmpeg decodes in
 * software by itself. 4K60 AV1 down to 720p went from 283 to 409 frames a second with it.
 * Keeping the frames on the GPU for scaling was no faster (407) and fails on those sources.
 */
export const GPU_DECODE_ARGS: readonly string[] = ['-hwaccel', 'cuda'];

/**
 * What the encoder is fed. NVENC takes both as they are, and GPU-decoded frames arrive as
 * nv12, so naming both saves converting every frame: 12 to 20% faster on 720p60 than
 * forcing yuv420p.
 */
const ENCODER_INPUT_FORMAT = 'format=nv12|yuv420p';

/**
 * Under the ceiling an encode gets. The ceiling follows the source down, and a still picture
 * with music arrives at a few tens of kbit/s: held to that, the two-second buffer cannot fit
 * one 720p keyframe and the picture turns to blocks. Chosen, not measured.
 */
const MIN_MAX_BITRATE = 250_000;

/** A poster wider than this is scaled down: it is a still for a link preview, not the video. */
const POSTER_WIDTH = 1280;

/** How far into a video its poster is taken, at most. Videos tend to open on black or a logo. */
const POSTER_SECONDS = 10;

/** Reading a local file's headers takes well under a second. */
const PROBE_TIMEOUT = MINUTE;
/** NVENC runs many times faster than real time; a pass still going after this is stuck. */
const ENCODE_TIMEOUT = 30 * MINUTE;

export const QUIET_ARGS: readonly string[] = [
  '-hide_banner',
  '-loglevel',
  'error',
  '-nostats',
  '-y',
];

export type Size = Readonly<{ width: number; height: number }>;

/** A frame rate as ffprobe gives it, e.g. 30000/1001, so it can be kept exactly. */
export type FrameRate = Readonly<{ numerator: number; denominator: number }>;

/** Colour tags as ffprobe prints them. What the file does not say is absent. */
export type Colour = Readonly<{
  matrix?: string;
  range?: string;
  primaries?: string;
  transfer?: string;
}>;

export type MediaProbe = Readonly<{
  durationSeconds: number;
  bytes: number;
  /** Width and height are as displayed, i.e. after any rotation the container asks for. */
  video?: Readonly<{
    /** The stream's index in the file, so ffmpeg can be told to take this one and no other. */
    index: number;
    codec: string;
    width: number;
    height: number;
    pixelFormat?: string;
    /** The stream's own bitrate, or the whole file's when the container does not say. */
    bitrate?: number;
    frames?: number;
    /** The average rate, so variable-rate phone video is counted by the frames it really has. */
    frameRate?: FrameRate;
    colour?: Colour;
  }>;
  audio?: Readonly<{ codec: string; bitrate?: number }>;
}>;

export type VideoPlan =
  | Readonly<{ kind: 'copy'; codec: Codec }>
  | Readonly<{
    kind: 'encode';
    codec: Codec;
    /** NVENC constant-quality target: lower is better and bigger. */
    cq: number;
    /** Ceiling the quality target is not allowed to exceed, in bits per second. */
    maxBitrate: number;
    /** Present only when the picture has to change size. */
    scale?: Size;
    /** Present only when the video plays at another speed than it was made at. */
    retime?: Retime;
  }>;

/**
 * A change of speed, and the frame rate the result has. A file that does not say how fast its
 * frames go by states none, and its frames are all kept, however close together they land.
 */
export type Retime = Readonly<{ speed: number; frameRate?: FrameRate }>;

export type AudioPlan =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'copy' }>
  /** `tempo` is present only when the sound plays at another speed than it was made at. */
  | Readonly<{ kind: 'encode'; bitrate: number; tempo?: number }>;

/** What one ffmpeg pass does to each stream. */
export type EncodePlan = Readonly<{
  /** Index of the source stream the video plan was made for. */
  videoStream: number;
  video: VideoPlan;
  audio: AudioPlan;
}>;

/** ffprobe prints most numbers as strings. */
const numeric = (value: unknown): number | undefined => {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined;
};

const amount = (value: unknown): number | undefined => positive(numeric(value));

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Pure. A frame rate in lowest terms, so equal rates are equal values. */
export const lowestTerms = (numerator: number, denominator: number): FrameRate => {
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
};

/**
 * Pure. The rate at which the frames of a video go by once it plays at `speed`: twice the
 * speed shows twice as many of them a second. Exact, because a speed is kept to the hundredth.
 */
export const retimed = (rate: FrameRate, speed: number): FrameRate =>
  lowestTerms(rate.numerator * Math.round(speed * 100), rate.denominator * 100);

/** Pure. ffprobe's `avg_frame_rate` or `r_frame_rate` (`30000/1001`), or nothing when it is `0/0` or junk. */
export const parseFrameRate = (value: unknown): FrameRate | undefined => {
  const match = /^(\d+)\/(\d+)$/.exec(text(value) ?? '');
  const numerator = positive(Number(match?.[1]));
  const denominator = positive(Number(match?.[2]));
  return numerator && denominator ? lowestTerms(numerator, denominator) : undefined;
};

/** The colour tags a stream carries, under our names. ffprobe leaves out the ones it does not know. */
const colourOf = (stream: Record<string, unknown>): Colour => {
  const tags = {
    matrix: text(stream.color_space),
    range: text(stream.color_range),
    primaries: text(stream.color_primaries),
    transfer: text(stream.color_transfer),
  };
  return Object.fromEntries(Object.entries(tags).filter(([, value]) => value !== undefined));
};

/** Cover art is a video stream too, as far as the container is concerned. */
const isVideo = (stream: Record<string, unknown>): boolean =>
  stream.codec_type === 'video' &&
  !(isRecord(stream.disposition) && numeric(stream.disposition.attached_pic) === 1);

/** Phone footage is often stored sideways with a rotation flag, which ffmpeg applies when it decodes. */
const isSideways = (stream: Record<string, unknown>): boolean => {
  const sideData = Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
  return sideData.filter(isRecord).some((entry) =>
    Math.abs(numeric(entry.rotation) ?? 0) % 180 === 90
  );
};

const videoOf = (
  stream: Record<string, unknown>,
  position: number,
  format: Record<string, unknown>,
): MediaProbe['video'] => {
  const codedWidth = amount(stream.width);
  const codedHeight = amount(stream.height);
  if (codedWidth === undefined || codedHeight === undefined) return undefined;

  const sideways = isSideways(stream);
  const pixelFormat = text(stream.pix_fmt);
  const bitrate = amount(stream.bit_rate) ?? amount(format.bit_rate);
  const frames = amount(stream.nb_frames);
  const frameRate = parseFrameRate(stream.avg_frame_rate) ?? parseFrameRate(stream.r_frame_rate);
  const colour = colourOf(stream);
  return {
    index: numeric(stream.index) ?? position,
    codec: text(stream.codec_name) ?? 'unknown',
    width: sideways ? codedHeight : codedWidth,
    height: sideways ? codedWidth : codedHeight,
    ...(pixelFormat === undefined ? {} : { pixelFormat }),
    ...(bitrate === undefined ? {} : { bitrate }),
    ...(frames === undefined ? {} : { frames }),
    ...(frameRate === undefined ? {} : { frameRate }),
    ...(Object.keys(colour).length === 0 ? {} : { colour }),
  };
};

const audioOf = (stream: Record<string, unknown>): NonNullable<MediaProbe['audio']> => {
  const bitrate = amount(stream.bit_rate);
  return {
    codec: text(stream.codec_name) ?? 'unknown',
    ...(bitrate === undefined ? {} : { bitrate }),
  };
};

const even = (value: number): number => Math.max(2, Math.floor(value / 2) * 2);

/** Pure. `size` with its smaller dimension brought down to `maxShortSide`, never up, both dimensions even. */
export const fitSize = (size: Size, maxShortSide: number): Size => {
  const shortSide = Math.min(size.width, size.height);
  // Multiplying before dividing keeps exact ratios exact: 1920 * 720 / 1080 is 1280, not 1279.99.
  const fit = (side: number): number =>
    shortSide > maxShortSide ? Math.round(side * maxShortSide / shortSide) : side;
  return { width: even(fit(size.width)), height: even(fit(size.height)) };
};

/** Pure. Narrows `ffprobe -of json` output to the first real video stream and the first audio stream. */
export const parseMediaProbe = (json: unknown): MediaProbe => {
  const root = isRecord(json) ? json : {};
  const format = isRecord(root.format) ? root.format : {};
  const streams = Array.isArray(root.streams) ? root.streams.filter(isRecord) : [];
  const videos = streams.filter(isVideo);
  // An animated AVIF leads with its first frame as a stream of its own; the animation follows it.
  const video = videos.find((stream) => numeric(stream.nb_frames) !== 1) ?? videos[0];
  const audio = streams.find((stream) => stream.codec_type === 'audio');

  const probedVideo = video && videoOf(video, streams.indexOf(video), format);

  // Absent fields are left out, never set to `undefined`.
  return {
    durationSeconds: amount(format.duration) ?? 0,
    bytes: amount(format.size) ?? 0,
    ...(probedVideo ? { video: probedVideo } : {}),
    ...(audio ? { audio: audioOf(audio) } : {}),
  };
};

/** Pure. Arguments that print, as JSON, exactly the fields `parseMediaProbe` reads. */
export const probeArgs = (path: string): string[] => [
  '-v',
  'error',
  '-show_entries',
  [
    'format=duration,size,bit_rate',
    'stream=index,codec_type,codec_name,width,height,pix_fmt,bit_rate,nb_frames,' +
    'avg_frame_rate,r_frame_rate,color_space,color_range,color_primaries,color_transfer',
    'stream_disposition=attached_pic',
    'stream_side_data=rotation',
  ].join(':'),
  '-of',
  'json',
  path,
];

/** What ffprobe says about the file at `path`. */
export const probeFile = async (path: string): Promise<MediaProbe> =>
  parseMediaProbe(JSON.parse(await run(FFPROBE, probeArgs(path), { timeoutMs: PROBE_TIMEOUT })));

/** The codec of a stream that plays as it is, in our terms; undefined when it has to be encoded. */
const keptCodec = (video: NonNullable<MediaProbe['video']>): Codec | undefined => {
  if (!PLAYABLE_PIXEL_FORMATS.includes(video.pixelFormat ?? '')) return undefined;
  if (video.codec === 'h264') return 'h264';
  if (video.codec === 'hevc') return 'h265';
  return undefined;
};

/**
 * What re-timing `video` to `speed` comes to. Sped up, it keeps the frame rate it had and
 * loses the frames in between: the rate it would otherwise have (120 fps from 30 at 4x) costs
 * bits nobody sees. Slowed down, every frame is kept and shown for longer, since there is
 * nothing to put between them.
 */
const retimeOf = (video: NonNullable<MediaProbe['video']>, speed: number): Retime => {
  if (!video.frameRate) return { speed };
  return {
    speed,
    frameRate: speed < NORMAL_SPEED ? retimed(video.frameRate, speed) : video.frameRate,
  };
};

const encodeVideo = (
  video: NonNullable<MediaProbe['video']>,
  codec: Codec,
  fit: Fit,
  speed: number,
): VideoPlan => {
  const { cq, maxBitrate } = TARGET[codec];
  const size = fitSize(video, fit.shortSide);
  const resized = size.width !== video.width || size.height !== video.height;
  // Never more than the source spent: at cq 32 a detailed 1.5 Mbit/s h264 short came out
  // as 1.6 Mbit/s of h265, bigger than the file it was made from. At another speed those
  // bits are spent over the length it plays for: twice as many a second at twice the speed.
  const spent = video.bitrate === undefined ? maxBitrate : Math.floor(video.bitrate * speed);
  const wanted = Math.max(MIN_MAX_BITRATE, Math.min(maxBitrate, spent));
  return {
    kind: 'encode',
    codec,
    cq,
    // The fit has the last word: it is what keeps a long video inside its budget.
    maxBitrate: Math.min(wanted, fit.videoBitrate),
    ...(resized ? { scale: size } : {}),
    ...(speed === NORMAL_SPEED ? {} : { retime: retimeOf(video, speed) }),
  };
};

/** The part of an audio plan that says how fast the sound plays: nothing, at the speed it was made. */
const tempoOf = (speed: number): Readonly<{ tempo?: number }> =>
  speed === NORMAL_SPEED ? {} : { tempo: speed };

/** What happens to the sound when nothing forces it smaller. */
const planAudio = (audio: MediaProbe['audio'], speed: number): AudioPlan => {
  if (!audio) return { kind: 'none' };
  // Sound at another speed is made again, whatever it came as.
  return KEPT_AUDIO.includes(audio.codec) && speed === NORMAL_SPEED
    ? { kind: 'copy' }
    : { kind: 'encode', bitrate: AUDIO_BITRATE, ...tempoOf(speed) };
};

/** Bits per second `plan` spends on sound. */
const audioBitrate = (plan: AudioPlan, audio: MediaProbe['audio']): number => {
  if (plan.kind === 'none') return 0;
  return plan.kind === 'encode' ? plan.bitrate : audio?.bitrate ?? ASSUMED_AUDIO_BITRATE;
};

/**
 * Pure. Decides what one ffmpeg pass has to do to the download `probe` describes so that
 * the result plays at `speed` and fits `budget`.
 *
 * The aim is to not encode at all. Video that is already H.264 or H.265 in 8-bit 4:2:0 is
 * kept as it is when the download is no bigger than the budget aims for, and so is AAC or
 * Opus audio. Anything else is encoded to `codec`, sized by its length so that the result
 * fits: 720p at most, and less for a video too long for 720p to look like anything.
 * Throws when the video is too long to fit at any size.
 *
 * At another speed nothing can be kept: every frame gets a new time and the sound is
 * stretched, so both are encoded, and the length that has to fit is the one it plays for.
 */
export const planEncode = (
  probe: MediaProbe,
  codec: Codec,
  budget: Budget,
  speed: number = NORMAL_SPEED,
): EncodePlan => {
  if (!probe.video) throw new Error('The download has no video stream');
  const videoStream = probe.video.index;
  const audio = planAudio(probe.audio, speed);

  const kept = keptCodec(probe.video);
  if (speed === NORMAL_SPEED && kept !== undefined && probe.bytes <= budget.aimBytes) {
    return { videoStream, video: { kind: 'copy', codec: kept }, audio };
  }

  const wanted = audioBitrate(audio, probe.audio);
  const fit = fitEncode(probe.durationSeconds, wanted, budget, speed);
  return {
    videoStream,
    video: encodeVideo(probe.video, codec, fit, speed),
    audio: fit.audioBitrate < wanted
      ? { kind: 'encode', bitrate: fit.audioBitrate, ...tempoOf(speed) }
      : audio,
  };
};

/** Apple devices refuse HEVC in mp4 unless it is tagged `hvc1`; ffmpeg's default is `hev1`. */
const tagArgs = (codec: Codec): string[] => codec === 'h265' ? ['-tag:v', 'hvc1'] : [];

/** A frame rate the way ffmpeg's filters and a line of log both take it: `30`, `30000/1001`. */
export const rateText = (frameRate: FrameRate): string =>
  frameRate.denominator === 1
    ? String(frameRate.numerator)
    : `${frameRate.numerator}/${frameRate.denominator}`;

/**
 * Pure. The filters that give every frame its new time and then settle the frame rate, which
 * is what drops the frames a sped-up video has no room for. First in the chain, so that a
 * frame that is dropped is never scaled.
 */
export const retimeFilters = ({ speed, frameRate }: Retime): string[] => [
  `setpts=PTS/${speed}`,
  ...(frameRate ? [`fps=${rateText(frameRate)}`] : []),
];

/**
 * Pure. The `atempo` filters that play sound at `speed` at the pitch it had. One of them
 * goes no slower than half speed, and ffmpeg's documentation says that past double it skips
 * samples instead of blending them, so a bigger change is made of several in a row.
 */
export const tempoFilter = (speed: number): string => {
  const steps = (rest: number): number[] => {
    if (rest > 2) return [2, ...steps(rest / 2)];
    if (rest < 0.5) return [0.5, ...steps(rest * 2)];
    return [rest];
  };
  return steps(speed).map((step) => `atempo=${step}`).join(',');
};

const videoArgs = (plan: VideoPlan): string[] => {
  if (plan.kind === 'copy') return ['-c:v', 'copy', ...tagArgs(plan.codec)];
  // Bilinear: 6% faster than lanczos from 4K, and sharpness is not what this encode is for.
  const scale = plan.scale ? [`scale=${plan.scale.width}:${plan.scale.height}:flags=bilinear`] : [];
  const retime = plan.retime ? retimeFilters(plan.retime) : [];
  return [
    '-vf',
    [...retime, ...scale, ENCODER_INPUT_FORMAT].join(','),
    '-c:v',
    ENCODER[plan.codec],
    '-preset',
    NVENC_PRESET,
    '-rc',
    'vbr',
    '-cq',
    String(plan.cq),
    // No average to aim for: quality decides the bitrate until it reaches the ceiling.
    '-b:v',
    '0',
    '-maxrate',
    String(plan.maxBitrate),
    '-bufsize',
    String(plan.maxBitrate * VBV_SECONDS),
    '-profile:v',
    PROFILE[plan.codec],
    ...tagArgs(plan.codec),
  ];
};

const audioArgs = (plan: AudioPlan): string[] => {
  if (plan.kind === 'none') return ['-an'];
  if (plan.kind === 'copy') return ['-map', '0:a:0', '-c:a', 'copy'];
  const tempo = plan.tempo === undefined ? [] : ['-af', tempoFilter(plan.tempo)];
  // ffmpeg's `aac` encoder is AAC-LC. Two channels, because 5.1 costs bits nobody hears in Discord.
  return ['-map', '0:a:0', ...tempo, '-c:a', 'aac', '-b:a', String(plan.bitrate), '-ac', '2'];
};

/** Pure. One ffmpeg pass from `input` to a faststart mp4 at `output`. */
export const encodeArgs = (input: string, output: string, plan: EncodePlan): string[] => [
  ...QUIET_ARGS,
  // An input option, so it goes before the input. A copy decodes nothing.
  ...(plan.video.kind === 'encode' ? GPU_DECODE_ARGS : []),
  '-i',
  input,
  // By index, so this is the very stream the plan was made for, whatever else the file holds.
  '-map',
  `0:${plan.videoStream}`,
  ...videoArgs(plan.video),
  ...audioArgs(plan.audio),
  '-sn',
  '-dn',
  '-map_metadata',
  '-1',
  '-map_chapters',
  '-1',
  // The index goes in front of the video data, so playback starts before the download ends.
  '-movflags',
  '+faststart',
  output,
];

/**
 * Pure. One frame of the video at `input` as a JPEG: the picture a link preview shows before
 * anyone presses play. Taken a tenth of the way in, ten seconds at most, so it is neither
 * the black frame a video opens on nor far from its start.
 */
export const posterArgs = (input: string, output: string, durationSeconds: number): string[] => [
  ...QUIET_ARGS,
  // Before the input, so ffmpeg seeks instead of decoding everything up to that point.
  '-ss',
  Math.min(durationSeconds / 10, POSTER_SECONDS).toFixed(3),
  '-i',
  input,
  '-map',
  '0:V:0',
  '-frames:v',
  '1',
  '-vf',
  `scale='min(${POSTER_WIDTH},iw)':-2`,
  '-q:v',
  '3',
  // One image, not a numbered sequence.
  '-update',
  '1',
  output,
];

/** A change of speed as a few words of log: `at 2x and 30 fps`. */
const describeRetime = ({ speed, frameRate }: Retime): string =>
  `${atSpeed(speed).trim()}${frameRate ? ` and ${rateText(frameRate)} fps` : ''}`;

/** Pure. A plan as one line of log. */
export const describePlan = (plan: EncodePlan): string => {
  const kbit = (bitrate: number): string => `${Math.round(bitrate / 1000)}k`;
  const { video, audio } = plan;
  const videoPart = video.kind === 'copy' ? `copy ${video.codec}` : [
    ENCODER[video.codec],
    `cq ${video.cq}`,
    `max ${kbit(video.maxBitrate)}`,
    ...(video.scale ? [`scaled to ${video.scale.width}x${video.scale.height}`] : []),
    ...(video.retime ? [describeRetime(video.retime)] : []),
  ].join(' ');
  const audioPart = audio.kind === 'encode' ? `aac ${kbit(audio.bitrate)}` : audio.kind;
  return `video: ${videoPart}, audio: ${audioPart}`;
};

/** One ffmpeg pass. `args` come from `encodeArgs`, `posterArgs` or `avifArgs`. */
export const ffmpeg = async (args: readonly string[]): Promise<void> => {
  await run(FFMPEG, args, { timeoutMs: ENCODE_TIMEOUT });
};
