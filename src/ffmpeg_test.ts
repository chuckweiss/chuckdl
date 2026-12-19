import { assertEquals, assertThrows } from '@std/assert';
import type { Codec } from './types.ts';
import { LINK_BUDGET, uploadBudget } from './budget.ts';
import {
  describePlan,
  encodeArgs,
  type EncodePlan,
  fitSize,
  type FrameRate,
  type MediaProbe,
  parseFrameRate,
  parseMediaProbe,
  planEncode,
  posterArgs,
  retimed,
  retimeFilters,
  type Size,
  tempoFilter,
} from './ffmpeg.ts';

type Video = NonNullable<MediaProbe['video']>;
type Audio = NonNullable<MediaProbe['audio']>;

const fps = (numerator: number, denominator = 1): FrameRate => ({ numerator, denominator });

/** A 720p h264 + AAC download, the commonest thing yt-dlp hands over. `null` audio means a silent file. */
const source = (
  video: Partial<Video> = {},
  audio: Audio | null = { codec: 'aac', bitrate: 128_000 },
): MediaProbe => ({
  durationSeconds: 60,
  bytes: 12_000_000,
  video: {
    index: 0,
    codec: 'h264',
    width: 1280,
    height: 720,
    pixelFormat: 'yuv420p',
    bitrate: 1_500_000,
    ...video,
  },
  ...(audio ? { audio } : {}),
});

Deno.test('fitSize caps the smaller dimension, never upscales and keeps dimensions even', () => {
  const cases: ReadonlyArray<readonly [Size, Size]> = [
    [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }],
    [{ width: 1080, height: 1920 }, { width: 720, height: 1280 }],
    [{ width: 3840, height: 2160 }, { width: 1280, height: 720 }],
    [{ width: 1280, height: 720 }, { width: 1280, height: 720 }],
    [{ width: 720, height: 1280 }, { width: 720, height: 1280 }],
    [{ width: 320, height: 240 }, { width: 320, height: 240 }],
    [{ width: 1080, height: 1080 }, { width: 720, height: 720 }],
    // Wider than 16:9: the height is the smaller side, so the width stays above 1280.
    [{ width: 2560, height: 1080 }, { width: 1706, height: 720 }],
    [{ width: 1440, height: 1080 }, { width: 960, height: 720 }],
    // Odd dimensions round down, so nothing is invented.
    [{ width: 853, height: 479 }, { width: 852, height: 478 }],
    [{ width: 1081, height: 1921 }, { width: 720, height: 1278 }],
  ];

  for (const [size, expected] of cases) assertEquals(fitSize(size, 720), expected);
});

Deno.test('parseMediaProbe narrows ffprobe JSON', () => {
  const cases: ReadonlyArray<readonly [string, unknown, MediaProbe]> = [
    [
      'an ordinary mp4: ffprobe prints numbers as strings',
      {
        streams: [
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 1280,
            height: 720,
            pix_fmt: 'yuv420p',
            bit_rate: '2010951',
            nb_frames: '38074',
            disposition: { attached_pic: 0 },
          },
          { codec_type: 'audio', codec_name: 'aac', bit_rate: '386250', nb_frames: '29749' },
        ],
        format: { duration: '634.624000', size: '191105324', bit_rate: '2409052' },
      },
      {
        durationSeconds: 634.624,
        bytes: 191105324,
        video: {
          index: 0,
          codec: 'h264',
          width: 1280,
          height: 720,
          pixelFormat: 'yuv420p',
          bitrate: 2010951,
          frames: 38074,
        },
        audio: { codec: 'aac', bitrate: 386250 },
      },
    ],
    [
      'frame rate and colour tags, which an animation is planned from',
      {
        streams: [{
          index: 0,
          codec_type: 'video',
          codec_name: 'av1',
          width: 3840,
          height: 2160,
          pix_fmt: 'yuv420p10le',
          avg_frame_rate: '60000/1001',
          r_frame_rate: '60/1',
          color_space: 'bt2020nc',
          color_range: 'tv',
          color_primaries: 'bt2020',
          color_transfer: 'smpte2084',
        }],
        format: { duration: '10.0', size: '5000000' },
      },
      {
        durationSeconds: 10,
        bytes: 5000000,
        video: {
          index: 0,
          codec: 'av1',
          width: 3840,
          height: 2160,
          pixelFormat: 'yuv420p10le',
          frameRate: { numerator: 60000, denominator: 1001 },
          colour: { matrix: 'bt2020nc', range: 'tv', primaries: 'bt2020', transfer: 'smpte2084' },
        },
      },
    ],
    [
      'no average rate: the nominal one stands in, and tags that are absent stay absent',
      {
        streams: [{
          codec_type: 'video',
          codec_name: 'h264',
          width: 640,
          height: 360,
          avg_frame_rate: '0/0',
          r_frame_rate: '25/1',
          color_range: 'pc',
        }],
        format: { duration: '2.0', size: '1000' },
      },
      {
        durationSeconds: 2,
        bytes: 1000,
        video: {
          index: 0,
          codec: 'h264',
          width: 640,
          height: 360,
          frameRate: { numerator: 25, denominator: 1 },
          colour: { range: 'pc' },
        },
      },
    ],
    [
      'phone footage stored sideways is reported as it is displayed',
      {
        streams: [{
          codec_type: 'video',
          codec_name: 'hevc',
          width: 1920,
          height: 1080,
          pix_fmt: 'yuv420p10le',
          bit_rate: '8000000',
          side_data_list: [{ rotation: -90 }],
        }],
        format: { duration: '3.0', size: '3000000', bit_rate: '8100000' },
      },
      {
        durationSeconds: 3,
        bytes: 3000000,
        video: {
          index: 0,
          codec: 'hevc',
          width: 1080,
          height: 1920,
          pixelFormat: 'yuv420p10le',
          bitrate: 8000000,
        },
      },
    ],
    [
      'a matroska file states no stream bitrates: the video falls back to the whole file',
      {
        streams: [
          { index: 0, codec_type: 'audio', codec_name: 'opus' },
          {
            index: 1,
            codec_type: 'video',
            codec_name: 'vp9',
            width: 1920,
            height: 1080,
            pix_fmt: 'yuv420p',
            side_data_list: [{ rotation: 180 }],
          },
        ],
        format: { duration: '40.000000', size: '20770903', bit_rate: '4154180' },
      },
      {
        durationSeconds: 40,
        bytes: 20770903,
        video: {
          index: 1,
          codec: 'vp9',
          width: 1920,
          height: 1080,
          pixelFormat: 'yuv420p',
          bitrate: 4154180,
        },
        audio: { codec: 'opus' },
      },
    ],
    [
      'cover art is not the video',
      {
        streams: [
          {
            codec_type: 'video',
            codec_name: 'mjpeg',
            width: 600,
            height: 600,
            disposition: { attached_pic: 1 },
          },
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 640,
            height: 360,
            disposition: { attached_pic: 0 },
          },
        ],
        format: { duration: '10', size: '1000' },
      },
      // ffprobe was not asked for the index here: the stream's place in the list is the same thing.
      {
        durationSeconds: 10,
        bytes: 1000,
        video: { index: 1, codec: 'h264', width: 640, height: 360 },
      },
    ],
    [
      'an animated AVIF: the one-frame stream in front is skipped',
      {
        streams: [
          {
            codec_type: 'video',
            codec_name: 'av1',
            width: 270,
            height: 480,
            pix_fmt: 'yuv420p10le',
            nb_frames: '1',
          },
          {
            codec_type: 'video',
            codec_name: 'av1',
            width: 270,
            height: 480,
            pix_fmt: 'yuv420p10le',
            nb_frames: '1054',
          },
        ],
        format: { duration: '35.833333', size: '4191215', bit_rate: '935714' },
      },
      {
        durationSeconds: 35.833333,
        bytes: 4191215,
        video: {
          index: 1,
          codec: 'av1',
          width: 270,
          height: 480,
          pixelFormat: 'yuv420p10le',
          bitrate: 935714,
          frames: 1054,
        },
      },
    ],
    [
      'a single picture is still a video when it is all there is',
      {
        streams: [{
          codec_type: 'video',
          codec_name: 'av1',
          width: 64,
          height: 64,
          nb_frames: '1',
        }],
        format: {},
      },
      {
        durationSeconds: 0,
        bytes: 0,
        video: { index: 0, codec: 'av1', width: 64, height: 64, frames: 1 },
      },
    ],
    ['audio only', {
      streams: [{ codec_type: 'audio', codec_name: 'mp3', bit_rate: '128000' }],
      format: { duration: '5.5', size: '88000' },
    }, { durationSeconds: 5.5, bytes: 88000, audio: { codec: 'mp3', bitrate: 128000 } }],
    ['nothing usable', { streams: 'nope', format: null }, { durationSeconds: 0, bytes: 0 }],
    ['not even an object', null, { durationSeconds: 0, bytes: 0 }],
  ];

  for (const [name, json, expected] of cases) {
    assertEquals(parseMediaProbe(json), expected, name);
  }
});

Deno.test('planEncode keeps H.264 and H.265 as they are and encodes everything else at 720p', () => {
  const copy = (codec: Codec): EncodePlan['video'] => ({ kind: 'copy', codec });
  const to720p = { scale: { width: 1280, height: 720 } };
  const cases: ReadonlyArray<readonly [string, MediaProbe, Codec, EncodePlan['video']]> = [
    ['h264', source(), 'h265', copy('h264')],
    ['hevc', source({ codec: 'hevc' }), 'h265', copy('h265')],
    // The configured codec is what to encode to. It is no reason to encode.
    ['hevc when h264 is configured', source({ codec: 'hevc' }), 'h264', copy('h265')],
    [
      '1080p60 h264',
      source({ width: 1920, height: 1080, bitrate: 4_200_000 }),
      'h265',
      copy('h264'),
    ],
    ['4K hevc', source({ codec: 'hevc', width: 3840, height: 2160 }), 'h264', copy('h265')],
    ['portrait', source({ width: 1080, height: 1920 }), 'h265', copy('h264')],
    ['full-range 4:2:0', source({ pixelFormat: 'yuvj420p' }), 'h265', copy('h264')],
    ['of unknown bitrate', source({ bitrate: undefined }), 'h265', copy('h264')],
    [
      'vp9, with the source bitrate as its ceiling',
      source({ codec: 'vp9' }),
      'h265',
      { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 1_500_000 },
    ],
    [
      'a rich source is held to the ceiling',
      source({ codec: 'vp9', bitrate: 6_000_000 }),
      'h265',
      { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 2_000_000 },
    ],
    [
      'the h264 ceiling is higher',
      source({ codec: 'av1', bitrate: 6_000_000 }),
      'h264',
      { kind: 'encode', codec: 'h264', cq: 32, maxBitrate: 2_500_000 },
    ],
    [
      'an unknown bitrate gets the ceiling',
      source({ codec: 'av1', bitrate: undefined }),
      'h265',
      { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 2_000_000 },
    ],
    [
      '4K av1 comes down to 720p',
      source({ codec: 'av1', width: 3840, height: 2160, bitrate: 8_169_871 }),
      'h265',
      { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 2_000_000, ...to720p },
    ],
    [
      'portrait 1080x1920 is capped by its width, not squashed to 405x720',
      source({ codec: 'vp9', width: 1080, height: 1920, bitrate: 4_500_000 }),
      'h265',
      {
        kind: 'encode',
        codec: 'h265',
        cq: 32,
        maxBitrate: 2_000_000,
        scale: { width: 720, height: 1280 },
      },
    ],
    [
      'small sources are never upscaled',
      source({ codec: 'mpeg4', width: 320, height: 240, bitrate: 250_000 }),
      'h265',
      { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 250_000 },
    ],
    [
      'odd dimensions are made even when encoding',
      source({ codec: 'vp9', width: 853, height: 479 }),
      'h265',
      {
        kind: 'encode',
        codec: 'h265',
        cq: 32,
        maxBitrate: 1_500_000,
        scale: { width: 852, height: 478 },
      },
    ],
    [
      '10-bit hevc is not something every client plays',
      source({ codec: 'hevc', pixelFormat: 'yuv420p10le', bitrate: 800_000 }),
      'h265',
      { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 800_000 },
    ],
    [
      '10-bit h264, to the configured codec',
      source({ pixelFormat: 'yuv420p10le', width: 1920, height: 1080 }),
      'h264',
      { kind: 'encode', codec: 'h264', cq: 32, maxBitrate: 1_500_000, ...to720p },
    ],
    [
      'an unknown pixel format is not trusted',
      source({ codec: 'hevc', pixelFormat: undefined }),
      'h265',
      { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 1_500_000 },
    ],
    [
      'a still picture with music: the ceiling stops following the source down',
      source({ codec: 'vp9', bitrate: 20_000 }),
      'h265',
      { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 250_000 },
    ],
  ];

  for (const [name, probe, codec, expected] of cases) {
    assertEquals(planEncode(probe, codec, LINK_BUDGET).video, expected, name);
  }
});

Deno.test('planEncode encodes a download too big for Discord to show promptly, sized by its length', () => {
  const hd = { width: 1920, height: 1080, bitrate: 4_000_000 };
  const sized = (bytes: number, seconds: number, video: Partial<Video> = {}): MediaProbe => ({
    ...source({ ...hd, ...video }),
    durationSeconds: seconds,
    bytes,
  });
  const encoded: EncodePlan['video'] = {
    kind: 'encode',
    codec: 'h265',
    cq: 32,
    maxBitrate: 2_000_000,
    scale: { width: 1280, height: 720 },
  };

  assertEquals(planEncode(sized(250_000_000, 500), 'h265', LINK_BUDGET).video, {
    kind: 'copy',
    codec: 'h264',
  });
  // Short enough that the codec's own ceiling is the smaller one.
  assertEquals(planEncode(sized(250_000_001, 500), 'h265', LINK_BUDGET).video, encoded);
  assertEquals(
    planEncode(sized(2_000_000_000, 500, { codec: 'hevc' }), 'h265', LINK_BUDGET).video,
    encoded,
  );
  // Already 720p: there is nothing to scale, only a bitrate to bring down.
  assertEquals(
    planEncode(sized(600_000_000, 500, { width: 1280, height: 720 }), 'h264', LINK_BUDGET).video,
    { kind: 'encode', codec: 'h264', cq: 32, maxBitrate: 2_500_000 },
  );
  // The audio is kept all the same.
  assertEquals(planEncode(sized(2_000_000_000, 500), 'h265', LINK_BUDGET).audio, { kind: 'copy' });

  // 26 minutes: 250 MB less the margins is 1225 kbit/s, of which the sound keeps its 128.
  assertEquals(planEncode(sized(612_000_000, 1541), 'h265', LINK_BUDGET), {
    videoStream: 0,
    video: { ...encoded, maxBitrate: 1_096_965 },
    audio: { kind: 'copy' },
  });
  // Two hours: a smaller picture, and sound small enough to leave it something.
  assertEquals(planEncode(sized(3_000_000_000, 7200), 'h265', LINK_BUDGET), {
    videoStream: 0,
    video: { ...encoded, maxBitrate: 207_888, scale: { width: 640, height: 360 } },
    audio: { kind: 'encode', bitrate: 48_000 },
  });
  // Sound of unknown bitrate is counted at what stereo on the web tops out at.
  assertEquals(
    planEncode({ ...sized(612_000_000, 1541), audio: { codec: 'opus' } }, 'h265', LINK_BUDGET)
      .video,
    { ...encoded, maxBitrate: 1_064_965 },
  );
  // A codec that has to be encoded is sized the same way, however small the download.
  assertEquals(
    planEncode(
      sized(90_000_000, 7200, { codec: 'vp9', width: 640, height: 360, bitrate: 90_000 }),
      'h265',
      LINK_BUDGET,
    ),
    {
      videoStream: 0,
      video: { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 207_888 },
      audio: { kind: 'encode', bitrate: 48_000 },
    },
  );
});

Deno.test('planEncode sizes a video for an upload by the limit it is given', () => {
  const upload = uploadBudget(10 * 1024 * 1024);
  const sized = (bytes: number, seconds: number): MediaProbe => ({
    ...source({ width: 1920, height: 1080, bitrate: 4_000_000 }),
    durationSeconds: seconds,
    bytes,
  });
  const copy: EncodePlan['video'] = { kind: 'copy', codec: 'h264' };

  // No bigger than the budget aims for: kept, as it would be for a link.
  assertEquals(planEncode(sized(10_276_044, 60), 'h265', upload).video, copy);
  // A byte more and it is encoded to fit. A minute has room for 720p and its own sound.
  assertEquals(planEncode(sized(10_276_045, 60), 'h265', upload), {
    videoStream: 0,
    video: {
      kind: 'encode',
      codec: 'h265',
      cq: 32,
      maxBitrate: 1_165_632,
      scale: { width: 1280, height: 720 },
    },
    audio: { kind: 'copy' },
  });
  // Three and a half minutes that a link keeps whole: a smaller picture, and smaller sound.
  assertEquals(planEncode(sized(87_800_000, 213), 'h265', LINK_BUDGET).video, copy);
  assertEquals(planEncode(sized(87_800_000, 213), 'h265', upload), {
    videoStream: 0,
    video: {
      kind: 'encode',
      codec: 'h265',
      cq: 32,
      maxBitrate: 310_656,
      scale: { width: 640, height: 360 },
    },
    audio: { kind: 'encode', bitrate: 48_000 },
  });
  // A quarter of an hour fits in 10 MiB at no size.
  assertThrows(
    () => planEncode(sized(300_000_000, 900), 'h265', upload),
    Error,
    'This video is 15.0 minutes long. Discord takes no file over 10.5 MB here',
  );
});

Deno.test('planEncode refuses a video too long to fit at any size', () => {
  const long: MediaProbe = { ...source({ codec: 'vp9' }), durationSeconds: 10 * 3600 };
  assertThrows(() => planEncode(long, 'h265', LINK_BUDGET), Error, 'This video is 10.0 hours long');
});

Deno.test('posterArgs: one frame a little way in, scaled down to 1280 wide at most', () => {
  const args = (seconds: number) => posterArgs('in.mp4', 'out.jpg', seconds);
  assertEquals(args(1541.3), [
    ...['-hide_banner', '-loglevel', 'error', '-nostats', '-y'],
    ...['-ss', '10.000', '-i', 'in.mp4', '-map', '0:V:0', '-frames:v', '1'],
    ...['-vf', "scale='min(1280,iw)':-2", '-q:v', '3', '-update', '1', 'out.jpg'],
  ]);
  const seek = (seconds: number) => args(seconds)[args(seconds).indexOf('-ss') + 1];
  assertEquals(seek(19), '1.900');
  assertEquals(seek(0), '0.000');
  assertEquals(seek(36000), '10.000');
});

Deno.test('planEncode keeps AAC and Opus and encodes every other audio codec', () => {
  const cases: ReadonlyArray<readonly [string, Audio | null, EncodePlan['audio']]> = [
    ['stereo AAC as the web serves it', { codec: 'aac', bitrate: 127_999 }, { kind: 'copy' }],
    ['AAC of unknown bitrate', { codec: 'aac' }, { kind: 'copy' }],
    ['5.1 AAC', { codec: 'aac', bitrate: 386_250 }, { kind: 'copy' }],
    ['Opus', { codec: 'opus', bitrate: 125_568 }, { kind: 'copy' }],
    ['Opus of unknown bitrate', { codec: 'opus' }, { kind: 'copy' }],
    ['MP3', { codec: 'mp3', bitrate: 64_000 }, { kind: 'encode', bitrate: 96_000 }],
    ['AC-3', { codec: 'ac3', bitrate: 384_000 }, { kind: 'encode', bitrate: 96_000 }],
    ['Vorbis', { codec: 'vorbis' }, { kind: 'encode', bitrate: 96_000 }],
    ['no audio', null, { kind: 'none' }],
  ];

  for (const [name, audio, expected] of cases) {
    assertEquals(planEncode(source({}, audio), 'h265', LINK_BUDGET).audio, expected, name);
  }
});

Deno.test('planEncode and encodeArgs agree on which stream is the video', () => {
  // A one-frame stream in front of the real video, as an animated AVIF has.
  const probe = parseMediaProbe({
    streams: [
      {
        index: 0,
        codec_type: 'video',
        codec_name: 'mjpeg',
        width: 600,
        height: 600,
        nb_frames: '1',
      },
      { index: 1, codec_type: 'audio', codec_name: 'aac' },
      {
        index: 2,
        codec_type: 'video',
        codec_name: 'vp9',
        width: 1920,
        height: 1080,
        pix_fmt: 'yuv420p',
        nb_frames: '300',
      },
    ],
    format: { duration: '10', size: '1000', bit_rate: '800' },
  });
  const made = planEncode(probe, 'h265', LINK_BUDGET);

  assertEquals(made.videoStream, 2);
  // Planned for the 1080p stream, so that is the one that must be scaled and encoded.
  assertEquals(made.video.kind === 'encode' && made.video.scale, { width: 1280, height: 720 });
  const args = encodeArgs('in.mp4', 'out.mp4', made);
  assertEquals(args.slice(args.indexOf('-map'), args.indexOf('-map') + 2), ['-map', '0:2']);
});

Deno.test('planEncode refuses a download without video', () => {
  const audioOnly: MediaProbe = { durationSeconds: 5, bytes: 1000, audio: { codec: 'aac' } };

  assertThrows(() => planEncode(audioOnly, 'h265', LINK_BUDGET), Error, 'no video stream');
});

Deno.test('encodeArgs: copying both streams is a quiet remux to a faststart mp4', () => {
  const cases: ReadonlyArray<readonly [Codec, string[]]> = [
    ['h264', ['-c:v', 'copy']],
    // Copied HEVC is retagged too: it may have arrived as hev1.
    ['h265', ['-c:v', 'copy', '-tag:v', 'hvc1']],
  ];

  for (const [codec, video] of cases) {
    assertEquals(
      encodeArgs('in.mp4', 'out.mp4', {
        videoStream: 0,
        video: { kind: 'copy', codec },
        audio: { kind: 'copy' },
      }),
      [
        ...['-hide_banner', '-loglevel', 'error', '-nostats', '-y'],
        ...['-i', 'in.mp4'],
        ...['-map', '0:0'],
        ...video,
        ...['-map', '0:a:0', '-c:a', 'copy'],
        ...['-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1'],
        ...['-movflags', '+faststart'],
        'out.mp4',
      ],
    );
  }
});

Deno.test('encodeArgs: encoding h265 decodes on the GPU, scales, constrains quality and tags hvc1', () => {
  const args = encodeArgs('in.webm', 'out.mp4', {
    videoStream: 1,
    video: {
      kind: 'encode',
      codec: 'h265',
      cq: 32,
      maxBitrate: 2_000_000,
      scale: { width: 720, height: 1280 },
    },
    audio: { kind: 'encode', bitrate: 96_000 },
  });

  assertEquals(args, [
    ...['-hide_banner', '-loglevel', 'error', '-nostats', '-y'],
    ...['-hwaccel', 'cuda'],
    ...['-i', 'in.webm'],
    ...['-map', '0:1'],
    ...['-vf', 'scale=720:1280:flags=bilinear,format=nv12|yuv420p'],
    ...['-c:v', 'hevc_nvenc', '-preset', 'p1'],
    ...['-rc', 'vbr', '-cq', '32', '-b:v', '0', '-maxrate', '2000000', '-bufsize', '4000000'],
    ...['-profile:v', 'main', '-tag:v', 'hvc1'],
    ...['-map', '0:a:0', '-c:a', 'aac', '-b:a', '96000', '-ac', '2'],
    ...['-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1'],
    ...['-movflags', '+faststart'],
    'out.mp4',
  ]);
});

Deno.test('encodeArgs: encoding h264 without scaling or audio', () => {
  const args = encodeArgs('in.mp4', 'out.mp4', {
    videoStream: 0,
    video: { kind: 'encode', codec: 'h264', cq: 32, maxBitrate: 1_500_000 },
    audio: { kind: 'none' },
  });

  assertEquals(args, [
    ...['-hide_banner', '-loglevel', 'error', '-nostats', '-y'],
    ...['-hwaccel', 'cuda'],
    ...['-i', 'in.mp4'],
    ...['-map', '0:0'],
    ...['-vf', 'format=nv12|yuv420p'],
    ...['-c:v', 'h264_nvenc', '-preset', 'p1'],
    ...['-rc', 'vbr', '-cq', '32', '-b:v', '0', '-maxrate', '1500000', '-bufsize', '3000000'],
    ...['-profile:v', 'high'],
    '-an',
    ...['-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1'],
    ...['-movflags', '+faststart'],
    'out.mp4',
  ]);
});

Deno.test('encodeArgs never encodes to AV1 or Opus', () => {
  const plans: readonly EncodePlan[] = [
    planEncode(source({ codec: 'av1' }, { codec: 'opus' }), 'h265', LINK_BUDGET),
    planEncode(source({ codec: 'av1' }, { codec: 'vorbis' }), 'h264', LINK_BUDGET),
    planEncode(source({ codec: 'hevc' }), 'h265', LINK_BUDGET),
  ];

  for (const each of plans) {
    const args = encodeArgs('in', 'out.mp4', each).join(' ');
    assertEquals(/av1|opus/i.test(args), false, args);
  }
});

Deno.test('parseFrameRate narrows ffprobe rates to lowest terms', () => {
  const rate = (numerator: number, denominator = 1): FrameRate => ({ numerator, denominator });
  const cases: ReadonlyArray<readonly [unknown, FrameRate | undefined]> = [
    ['30000/1001', rate(30000, 1001)],
    ['60/1', rate(60)],
    ['120/2', rate(60)],
    ['0/0', undefined],
    ['25/0', undefined],
    ['', undefined],
    ['29.97', undefined],
    [30, undefined],
    [undefined, undefined],
  ];
  for (const [value, expected] of cases) {
    assertEquals(parseFrameRate(value), expected, String(value));
  }
});

Deno.test('describePlan fits a plan on one line', () => {
  const cases: ReadonlyArray<readonly [EncodePlan, string]> = [
    [
      { videoStream: 0, video: { kind: 'copy', codec: 'h265' }, audio: { kind: 'copy' } },
      'video: copy h265, audio: copy',
    ],
    [
      {
        videoStream: 0,
        video: { kind: 'encode', codec: 'h265', cq: 32, maxBitrate: 2_000_000 },
        audio: { kind: 'encode', bitrate: 96_000 },
      },
      'video: hevc_nvenc cq 32 max 2000k, audio: aac 96k',
    ],
    [
      {
        videoStream: 0,
        video: {
          kind: 'encode',
          codec: 'h264',
          cq: 32,
          maxBitrate: 1_486_301,
          scale: { width: 720, height: 1280 },
        },
        audio: { kind: 'none' },
      },
      'video: h264_nvenc cq 32 max 1486k scaled to 720x1280, audio: none',
    ],
  ];

  for (const [each, expected] of cases) assertEquals(describePlan(each), expected);
});

Deno.test('retimed: the rate frames go by at another speed, exactly', () => {
  const cases: ReadonlyArray<readonly [FrameRate, number, FrameRate]> = [
    [fps(30), 1, fps(30)],
    [fps(30), 2, fps(60)],
    [fps(30), 0.5, fps(15)],
    [fps(60), 1.5, fps(90)],
    [fps(24), 1.25, fps(30)],
    [fps(30000, 1001), 4, fps(120000, 1001)],
    [fps(30000, 1001), 0.25, fps(7500, 1001)],
    [fps(25), 0.33, fps(33, 4)],
  ];
  for (const [rate, speed, expected] of cases) {
    assertEquals(
      retimed(rate, speed),
      expected,
      `${rate.numerator}/${rate.denominator} at ${speed}`,
    );
  }
});

Deno.test('tempoFilter: one atempo from half speed to double, several in a row beyond', () => {
  const cases: ReadonlyArray<readonly [number, string]> = [
    [0.5, 'atempo=0.5'],
    [0.75, 'atempo=0.75'],
    [1.5, 'atempo=1.5'],
    [2, 'atempo=2'],
    [2.5, 'atempo=2,atempo=1.25'],
    [3, 'atempo=2,atempo=1.5'],
    [4, 'atempo=2,atempo=2'],
    [0.3, 'atempo=0.5,atempo=0.6'],
    [0.25, 'atempo=0.5,atempo=0.5'],
  ];
  for (const [speed, expected] of cases) assertEquals(tempoFilter(speed), expected);
});

Deno.test('retimeFilters: every frame gets its new time, then the frame rate is settled', () => {
  assertEquals(retimeFilters({ speed: 2, frameRate: fps(30) }), ['setpts=PTS/2', 'fps=30']);
  assertEquals(
    retimeFilters({ speed: 0.5, frameRate: fps(15000, 1001) }),
    ['setpts=PTS/0.5', 'fps=15000/1001'],
  );
  // A file that never said its frame rate keeps every frame it has.
  assertEquals(retimeFilters({ speed: 1.25 }), ['setpts=PTS/1.25']);
});

Deno.test('planEncode at another speed encodes both streams, whatever they came as', () => {
  // The download every other test keeps as it is: small, H.264 and AAC.
  const probe = source({ frameRate: fps(30) });
  assertEquals(planEncode(probe, 'h265', LINK_BUDGET, 1), {
    videoStream: 0,
    video: { kind: 'copy', codec: 'h264' },
    audio: { kind: 'copy' },
  });

  // Sped up, it keeps its frame rate and so loses every other frame. The 1.5 Mbit/s it came
  // at would be 3 over half the time, which is more than an encode is ever given.
  assertEquals(planEncode(probe, 'h265', LINK_BUDGET, 2), {
    videoStream: 0,
    video: {
      kind: 'encode',
      codec: 'h265',
      cq: 32,
      maxBitrate: 2_000_000,
      retime: { speed: 2, frameRate: fps(30) },
    },
    audio: { kind: 'encode', bitrate: 96_000, tempo: 2 },
  });

  // Slowed down, it keeps every frame, each shown for longer, and the bits it came with
  // are spread over twice the time.
  const slowed = planEncode(probe, 'h264', LINK_BUDGET, 0.5);
  assertEquals(slowed.video, {
    kind: 'encode',
    codec: 'h264',
    cq: 32,
    maxBitrate: 750_000,
    retime: { speed: 0.5, frameRate: fps(15) },
  });
  assertEquals(slowed.audio, { kind: 'encode', bitrate: 96_000, tempo: 0.5 });

  const cases: ReadonlyArray<readonly [string, MediaProbe, number, EncodePlan['audio']]> = [
    ['Opus is made again too', source({}, { codec: 'opus' }), 1.5, {
      kind: 'encode',
      bitrate: 96_000,
      tempo: 1.5,
    }],
    ['a silent video stays silent', source({}, null), 2, { kind: 'none' }],
  ];
  for (const [name, each, speed, audio] of cases) {
    const plan = planEncode(each, 'h265', LINK_BUDGET, speed);
    assertEquals(plan.audio, audio, name);
    // No frame rate was stated here, so none is forced on the result.
    assertEquals(plan.video.kind === 'encode' && plan.video.retime, { speed }, name);
  }
});

Deno.test('planEncode fits the length a video plays for, not the length it came at', () => {
  const tenMebibytes = uploadBudget(10 * 1024 * 1024);
  const threeMinutes: MediaProbe = {
    ...source({ codec: 'vp9', width: 1920, height: 1080, frameRate: fps(30) }),
    durationSeconds: 180,
  };
  const height = (speed: number): number | undefined => {
    const { video } = planEncode(threeMinutes, 'h265', tenMebibytes, speed);
    return video.kind === 'encode' ? video.scale?.height : undefined;
  };
  // 90 seconds, 3 minutes and 6 minutes of video in the same 10 MiB.
  assertEquals([2, 1, 0.5].map(height), [720, 480, 360]);

  // Sound that has to shrink to fit still plays at the speed asked for.
  const { audio } = planEncode(
    { ...threeMinutes, durationSeconds: 500 },
    'h265',
    tenMebibytes,
    0.9,
  );
  assertEquals(audio, { kind: 'encode', bitrate: 48_000, tempo: 0.9 });

  // Twelve minutes fit nowhere in 10 MiB, but six do, which is what they are at twice the speed.
  const twelveMinutes = { ...threeMinutes, durationSeconds: 720 };
  assertThrows(
    () => planEncode(twelveMinutes, 'h265', tenMebibytes),
    Error,
    'This video is 12.0 minutes long. Discord takes no file over 10.5 MB here',
  );
  assertEquals(planEncode(twelveMinutes, 'h265', tenMebibytes, 2).video.kind, 'encode');
  assertThrows(
    () => planEncode({ ...threeMinutes, durationSeconds: 360 }, 'h265', tenMebibytes, 0.5),
    Error,
    'This video is 12.0 minutes long at 0.5x. Discord takes no file over 10.5 MB here',
  );
});

Deno.test('encodeArgs: a change of speed re-times the picture before scaling it, and the sound to match', () => {
  const args = encodeArgs('in.mp4', 'out.mp4', {
    videoStream: 0,
    video: {
      kind: 'encode',
      codec: 'h265',
      cq: 32,
      maxBitrate: 2_000_000,
      scale: { width: 1280, height: 720 },
      retime: { speed: 4, frameRate: fps(30000, 1001) },
    },
    audio: { kind: 'encode', bitrate: 96_000, tempo: 4 },
  });

  assertEquals(args, [
    ...['-hide_banner', '-loglevel', 'error', '-nostats', '-y'],
    ...['-hwaccel', 'cuda'],
    ...['-i', 'in.mp4'],
    ...['-map', '0:0'],
    ...[
      '-vf',
      'setpts=PTS/4,fps=30000/1001,scale=1280:720:flags=bilinear,format=nv12|yuv420p',
    ],
    ...['-c:v', 'hevc_nvenc', '-preset', 'p1'],
    ...['-rc', 'vbr', '-cq', '32', '-b:v', '0', '-maxrate', '2000000', '-bufsize', '4000000'],
    ...['-profile:v', 'main', '-tag:v', 'hvc1'],
    ...['-map', '0:a:0', '-af', 'atempo=2,atempo=2', '-c:a', 'aac', '-b:a', '96000', '-ac', '2'],
    ...['-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1'],
    ...['-movflags', '+faststart'],
    'out.mp4',
  ]);
});

Deno.test('describePlan says how fast, and at what frame rate, a re-timed video plays', () => {
  const plan = (speed: number): EncodePlan =>
    planEncode(source({ frameRate: fps(30000, 1001) }), 'h265', LINK_BUDGET, speed);
  assertEquals(
    describePlan(plan(2)),
    'video: hevc_nvenc cq 32 max 2000k at 2x and 30000/1001 fps, audio: aac 96k',
  );
  assertEquals(
    describePlan(plan(0.5)),
    'video: hevc_nvenc cq 32 max 750k at 0.5x and 15000/1001 fps, audio: aac 96k',
  );
  assertEquals(
    describePlan(planEncode(source(), 'h265', LINK_BUDGET, 1.25)),
    'video: hevc_nvenc cq 32 max 1875k at 1.25x, audio: aac 96k',
  );
});
