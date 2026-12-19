/**
 * The real pipeline: yt-dlp, ffmpeg and NVENC against a real video.
 *
 * Skipped unless `E2E_URL` names a short public video, so `deno test` stays offline:
 *
 *   E2E_URL=https://www.youtube.com/watch?v=jNQXAC9IVRw deno test -A src/media_e2e_test.ts
 */

import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertLess,
  assertLessOrEqual,
} from '@std/assert';
import { basename, dirname, extname } from '@std/path';
import type { Logger, VideoFile } from './types.ts';
import { LINK_BUDGET, uploadBudget } from './budget.ts';
import { probeFile } from './ffmpeg.ts';
import { createMedia } from './media.ts';
import { run, withTempDir } from './process.ts';
import { createTorrents, PUBLIC_TRACKERS } from './torrent.ts';

const url = Deno.env.get('E2E_URL') ?? '';
const ignore = url === '';

const torrents = createTorrents({ trackers: PUBLIC_TRACKERS });

/** Discord gives a preview ten seconds in all, and the probe is only its first step. */
const PROBE_BUDGET_MS = 10_000;

/**
 * What a produced video may be, by ffprobe's codec name: the mp4 tag it must carry and its
 * 8-bit 4:2:0 profiles. Either codec is right whichever is configured, because a download
 * that is already one of them is kept as it is.
 */
const PLAYABLE: Readonly<Record<string, Readonly<{ tag: string; profiles: readonly string[] }>>> = {
  h264: { tag: 'avc1', profiles: ['High', 'Main', 'Constrained Baseline', 'Baseline'] },
  hevc: { tag: 'hvc1', profiles: ['Main'] },
};

type Recorder = Readonly<{ log: Logger; lines: string[] }>;

const recorder = (): Recorder => {
  const lines: string[] = [];
  const record = (message: string): void => {
    lines.push(message);
  };
  return { lines, log: { info: record, warn: record, error: record } };
};

/** The fields `MediaProbe` leaves out, straight from ffprobe. */
const streamFields = async (path: string, type: 'v' | 'a'): Promise<Record<string, string>> => {
  const json: { streams?: Record<string, string>[] } = JSON.parse(
    await run('ffprobe', [
      ...['-v', 'error', '-select_streams', `${type}:0`],
      ...[
        '-show_entries',
        'stream=codec_name,codec_tag_string,profile,pix_fmt,channels,duration',
      ],
      ...['-of', 'json', path],
    ], { timeoutMs: 60_000 }),
  );
  return json.streams?.[0] ?? {};
};

/** The types of an mp4's top-level boxes, in file order. */
const topLevelBoxes = async (path: string): Promise<string[]> => {
  using file = await Deno.open(path);
  const { size } = await file.stat();
  const header = new Uint8Array(16);
  const view = new DataView(header.buffer);
  const boxes: string[] = [];

  for (let offset = 0; offset + 8 <= size;) {
    await file.seek(offset, Deno.SeekMode.Start);
    await file.read(header);
    const declared = view.getUint32(0);
    // 1 means the real size follows as 64 bits; 0 means the box runs to the end of the file.
    const length = declared === 1
      ? Number(view.getBigUint64(8))
      : declared === 0
      ? size - offset
      : declared;
    boxes.push(new TextDecoder().decode(header.subarray(4, 8)));
    if (length < 8) break;
    offset += length;
  }

  return boxes;
};

const names = async (dir: string): Promise<string[]> =>
  (await Array.fromAsync(Deno.readDir(dir), (entry) => entry.name)).sort();

/** Files yt-dlp or ffmpeg would leave behind if they wrote somewhere they should not. */
const strays = async (dir: string): Promise<string[]> =>
  (await names(dir)).filter((name) => /\.(part|ytdl|mp4|mkv|webm|m4a|avif)$/.test(name));

const assertVideo = async (file: VideoFile, dir: string): Promise<void> => {
  const stem = basename(file.path, extname(file.path));
  assertEquals(dirname(file.path), dir);
  assertEquals(extname(file.path), '.mp4');
  assertEquals(file.bytes, (await Deno.stat(file.path)).size);
  // Nothing but the download and the result, and nothing half-finished.
  assertEquals(await names(dir), ['source', `${stem}.mp4`]);
  assertEquals((await names(`${dir}/source`)).length, 1);

  const probe = await probeFile(file.path);
  const video = await streamFields(file.path, 'v');
  const playable = PLAYABLE[video.codec_name ?? ''];
  assert(playable, `codec ${video.codec_name}`);
  assertEquals(video.codec_tag_string, playable.tag);
  assert(['yuv420p', 'yuvj420p'].includes(video.pix_fmt ?? ''), `pixel format ${video.pix_fmt}`);
  assert(playable.profiles.includes(video.profile ?? ''), `profile ${video.profile}`);
  assert(probe.video);
  assertEquals(probe.video.width % 2, 0);
  assertEquals(probe.video.height % 2, 0);
  // What the page declares to Discord is what the file is.
  assertEquals([file.width, file.height], [probe.video.width, probe.video.height]);
  assertEquals(file.durationSeconds, probe.durationSeconds);

  if (probe.audio) assert(['aac', 'opus'].includes(probe.audio.codec), probe.audio.codec);

  // Faststart: the index comes before the video data.
  const boxes = await topLevelBoxes(file.path);
  assert(boxes.includes('moov') && boxes.includes('mdat'), boxes.join(' '));
  assertLess(boxes.indexOf('moov'), boxes.indexOf('mdat'));
};

Deno.test({
  name: 'e2e: probe describes the video well inside the preview budget',
  ignore,
  fn: async () => {
    const media = createMedia({ codec: 'h265' }, torrents, recorder().log);

    const started = performance.now();
    const info = await media.probe(url);
    const elapsed = performance.now() - started;

    assertEquals(info.url, url);
    assert(info.extractor !== '' && info.id !== '');
    assert(info.durationSeconds, 'the probe should know the length');
    assertLess(elapsed, PROBE_BUDGET_MS);
  },
});

for (const codec of ['h265', 'h264'] as const) {
  Deno.test({
    name:
      `e2e: video becomes a faststart mp4 that plays (encoding to ${codec}) and stays inside its directory`,
    ignore,
    fn: () =>
      withTempDir(async (dir) => {
        const { log, lines } = recorder();
        const cwdBefore = await strays(Deno.cwd());

        const media = createMedia({ codec }, torrents, log);
        const file = await media.video(await media.probe(url), dir, LINK_BUDGET, 1);

        await assertVideo(file, dir);
        assertEquals(await strays(Deno.cwd()), cwdBefore);
        // One line each for the download, the plan and the result.
        assertEquals(lines.length, 3, lines.join('\n'));

        // The poster is one frame of that file, no wider than a link preview needs.
        const poster = await media.poster(file, dir);
        assertEquals(poster.path, file.path.replace(/\.mp4$/, '.jpg'));
        assertEquals(poster.bytes, (await Deno.stat(poster.path)).size);
        const still = (await probeFile(poster.path)).video;
        assert(still);
        assertEquals(still.codec, 'mjpeg');
        assertLessOrEqual(still.width, 1280);
        assertEquals(
          Math.round(still.width / still.height * 10),
          Math.round(file.width / file.height * 10),
        );
      }),
  });
}

Deno.test({
  name: 'e2e: a video made for an upload comes in under the limit it was given',
  ignore,
  fn: () =>
    withTempDir(async (dir) => {
      const { log, lines } = recorder();

      const media = createMedia({ codec: 'h265' }, torrents, log);
      const info = await media.probe(url);
      assert(info.durationSeconds, 'the probe should know the length');
      // 170 kbit/s for the whole file: too little for any rendition to be kept, and enough
      // for the smallest picture, so this is the tightest encode there is.
      const limit = Math.ceil(170_000 * info.durationSeconds / 8);
      const file = await media.video(info, dir, uploadBudget(limit), 1);

      await assertVideo(file, dir);
      assertLessOrEqual(file.bytes, limit);
      assertLessOrEqual(Math.min(file.width, file.height), 240);
      assertEquals((await probeFile(file.path)).video?.codec, 'hevc');
      // One line each for the download, the plan and the result.
      assertEquals(lines.length, 3, lines.join('\n'));
    }),
});

Deno.test({
  name: 'e2e: gif becomes a silent animated AVIF within what Discord animates',
  ignore,
  fn: () =>
    withTempDir(async (dir) => {
      const { log, lines } = recorder();

      const media = createMedia({ codec: 'h265' }, torrents, log);
      const file = await media.gif(await media.probe(url), dir, 1);

      assertEquals(dirname(file.path), dir);
      assertEquals(extname(file.path), '.avif');
      assertEquals(file.bytes, (await Deno.stat(file.path)).size);
      const probe = await probeFile(file.path);
      assert(probe.video);
      assertEquals(probe.video.codec, 'av1');
      assertEquals(probe.video.pixelFormat, 'yuv420p');
      assertEquals(probe.video.colour?.matrix, 'bt709');
      assertLessOrEqual(Math.min(probe.video.width, probe.video.height), 1080);
      const frames = probe.video.frames ?? 0;
      assert(frames > 1, 'an animation has more than one frame');
      assertLessOrEqual(frames, 2000);
      assertEquals(probe.audio, undefined);
      // One line each for the download, the plan and the result.
      assertEquals(lines.length, 3, lines.join('\n'));
    }),
});

/** The last frame and the last packet of sound rarely end on the same instant. */
const LENGTH_SLACK_SECONDS = 0.5;

for (const speed of [2, 0.5]) {
  Deno.test({
    name: `e2e: a video at ${speed}x plays for the length that comes to, picture and sound alike`,
    ignore,
    fn: () =>
      withTempDir(async (dir) => {
        const { log, lines } = recorder();

        const media = createMedia({ codec: 'h265' }, torrents, log);
        const info = await media.probe(url);
        assert(info.durationSeconds, 'the probe should know the length');
        const file = await media.video(info, dir, LINK_BUDGET, speed);

        await assertVideo(file, dir);
        const expected = info.durationSeconds / speed;
        assertAlmostEquals(file.durationSeconds, expected, LENGTH_SLACK_SECONDS);
        // Each stream on its own, so that one of them left at its old speed cannot hide.
        for (const type of ['v', 'a'] as const) {
          const stream = await streamFields(file.path, type);
          assertAlmostEquals(Number(stream.duration), expected, LENGTH_SLACK_SECONDS, type);
        }
        // Nothing a site serves plays at another speed, so this is always an encode.
        const made = await probeFile(file.path);
        assertEquals([made.video?.codec, made.audio?.codec], ['hevc', 'aac']);
        assert(lines.some((line) => line.includes(` at ${speed}x`)), lines.join('\n'));
      }),
  });
}

Deno.test({
  name: 'e2e: a gif at four times the speed shows a quarter of the length',
  ignore,
  fn: () =>
    withTempDir(async (dir) => {
      const media = createMedia({ codec: 'h265' }, torrents, recorder().log);
      const info = await media.probe(url);
      assert(info.durationSeconds, 'the probe should know the length');
      const file = await media.gif(info, dir, 4);

      const { video, audio } = await probeFile(file.path);
      assert(video?.frames && video.frameRate);
      assertEquals(video.codec, 'av1');
      assertEquals(audio, undefined);
      assertLessOrEqual(video.frames, 2000);
      const { numerator, denominator } = video.frameRate;
      assertLessOrEqual(numerator / denominator, 60);
      assertAlmostEquals(
        video.frames * denominator / numerator,
        info.durationSeconds / 4,
        LENGTH_SLACK_SECONDS,
      );
    }),
});
