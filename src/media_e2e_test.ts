/**
 * The real pipeline: yt-dlp, ffmpeg and NVENC against a real video.
 *
 * Skipped unless `E2E_URL` names a short public video, so `deno test` stays offline:
 *
 *   E2E_URL=https://www.youtube.com/watch?v=jNQXAC9IVRw deno test -A src/media_e2e_test.ts
 */

import { assert, assertEquals, assertLess, assertLessOrEqual } from '@std/assert';
import { basename, dirname, extname } from '@std/path';
import type { Codec, Logger, MediaFile } from './types.ts';
import { probeFile } from './ffmpeg.ts';
import { createMedia } from './media.ts';
import { run, withTempDir } from './process.ts';

const url = Deno.env.get('E2E_URL') ?? '';
const ignore = url === '';

/** Discord gives a preview ten seconds in all, and the probe is only its first step. */
const PROBE_BUDGET_MS = 10_000;

const TAG: Readonly<Record<Codec, string>> = { h264: 'avc1', h265: 'hvc1' };
/** 8-bit 4:2:0 profiles. An encode is Main (h265) or High (h264); a copied h264 keeps the one it came with. */
const PROFILES: Readonly<Record<Codec, readonly string[]>> = {
  h264: ['High', 'Main', 'Constrained Baseline', 'Baseline'],
  h265: ['Main'],
};
const PROBED_CODEC: Readonly<Record<Codec, string>> = { h264: 'h264', h265: 'hevc' };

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
      ...['-show_entries', 'stream=codec_name,codec_tag_string,profile,pix_fmt,channels'],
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

const assertVideo = async (file: MediaFile, dir: string, codec: Codec): Promise<void> => {
  const stem = basename(file.path, extname(file.path));
  assertEquals(dirname(file.path), dir);
  assertEquals(extname(file.path), '.mp4');
  assertEquals(file.bytes, (await Deno.stat(file.path)).size);
  // Nothing but the download and the result, and nothing half-finished.
  assertEquals(await names(dir), ['source', `${stem}.mp4`]);
  assertEquals((await names(`${dir}/source`)).length, 1);

  const probe = await probeFile(file.path);
  const video = await streamFields(file.path, 'v');
  assertEquals(video.codec_name, PROBED_CODEC[codec]);
  assertEquals(video.codec_tag_string, TAG[codec]);
  assertEquals(video.pix_fmt, 'yuv420p');
  assert(PROFILES[codec].includes(video.profile ?? ''), `profile ${video.profile}`);
  assert(probe.video);
  assertLessOrEqual(Math.min(probe.video.width, probe.video.height), 720);
  assertEquals(probe.video.width % 2, 0);
  assertEquals(probe.video.height % 2, 0);

  if (probe.audio) {
    const audio = await streamFields(file.path, 'a');
    assertEquals(audio.codec_name, 'aac');
    assertLessOrEqual(Number(audio.channels), 2);
  }

  // Faststart: the index comes before the video data.
  const boxes = await topLevelBoxes(file.path);
  assert(boxes.includes('moov') && boxes.includes('mdat'), boxes.join(' '));
  assertLess(boxes.indexOf('moov'), boxes.indexOf('mdat'));
};

Deno.test({
  name: 'e2e: probe describes the video well inside the preview budget',
  ignore,
  fn: async () => {
    const media = createMedia({ codec: 'h265', quality: 'low' }, recorder().log);

    const started = performance.now();
    const info = await media.probe(url);
    const elapsed = performance.now() - started;

    assertEquals(info.url, url);
    assert(info.extractor !== '' && info.id !== '');
    assert(info.width && info.height, 'the probe should know the dimensions');
    assertLess(elapsed, PROBE_BUDGET_MS);
  },
});

for (const codec of ['h265', 'h264'] as const) {
  Deno.test({
    name: `e2e: video becomes a faststart ${codec} mp4 and stays inside its directory`,
    ignore,
    fn: () =>
      withTempDir(async (dir) => {
        const { log, lines } = recorder();
        const cwdBefore = await strays(Deno.cwd());

        const file = await createMedia({ codec, quality: 'low' }, log).video(url, dir);

        await assertVideo(file, dir, codec);
        assertEquals(await strays(Deno.cwd()), cwdBefore);
        // One line each for the download, the plan and the result.
        assertEquals(lines.length, 3, lines.join('\n'));
      }),
  });
}

Deno.test({
  name: 'e2e: gif becomes a silent animated AVIF no taller than 480',
  ignore,
  fn: () =>
    withTempDir(async (dir) => {
      const { log, lines } = recorder();

      const file = await createMedia({ codec: 'h265', quality: 'low' }, log).gif(url, dir);

      assertEquals(dirname(file.path), dir);
      assertEquals(extname(file.path), '.avif');
      assertEquals(file.bytes, (await Deno.stat(file.path)).size);
      const probe = await probeFile(file.path);
      assert(probe.video);
      assertEquals(probe.video.codec, 'av1');
      assertEquals(probe.video.pixelFormat, 'yuv420p10le');
      assertLessOrEqual(probe.video.height, 480);
      assert((probe.video.frames ?? 0) > 1, 'an animation has more than one frame');
      assertEquals(probe.audio, undefined);
      assertEquals(lines.length, 2, lines.join('\n'));
    }),
});
