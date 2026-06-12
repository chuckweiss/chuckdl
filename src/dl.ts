import { bot, Interaction, MessageFlags } from './bot.ts';
import { basename, dirname, extname, join } from '@std/path';

const MaxFileSize = 50 * 1024 * 1024;
const PreEncodeTargetSize = 42 * 1024 * 1024;

const getDurationSeconds = async (input: string) => {
  const command = await new Deno.Command('ffprobe', {
    stderr: 'piped',
    stdout: 'piped',
    args: [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=nw=1:nk=1',
      input,
    ],
  }).output();

  if (!command.success) {
    throw new Error(new TextDecoder().decode(command.stderr));
  }

  const duration = Number.parseFloat(new TextDecoder().decode(command.stdout).trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Unable to determine media duration for '${input}'.`);
  }

  return duration;
};

const downloadVideo = async (dir: string, url: string) => {
  const path = await Deno.makeTempDir({ dir });

  const args = [
    ['-P', path],
    ['-o', '%(title)s.%(ext)s'],
    url,
  ];

  if (url.includes('youtube.com') || url.includes('youtu.be')) {
    args.push(['--no-playlist']);
  }

  const browserProfile = Deno.env.get('BROWSER_PROFILE');
  if (browserProfile) {
    args.push(['--cookies-from-browser', browserProfile]);
  }

  let command = await new Deno.Command('yt-dlp', {
    stderr: 'piped',
    stdout: 'inherit',
    args: [
      ...args,
      // [
      //   '-f',
      //   'b[ext=mp4][vcodec!=none][acodec!=none][filesize<=50M]/b[ext=mp4][vcodec!=none][acodec!=none][filesize_approx<=50M]',
      // ],
      // [
      //   '-f',
      //   [
      //     `b[vcodec~='^((he|a)vc|h26[45])'][filesize<50M]`,
      //     `bv[vcodec~='^((he|a)vc|h26[45])'][filesize<45M]+ba`,
      //     `b[vcodec~='^((he|a)vc|h26[45])'][filesize_approx<50M]`,
      //     `bv[vcodec~='^((he|a)vc|h26[45])'][filesize_approx<45M]+ba`,
      //   ].map((str) => `(${str})`).join('/'),
      // ],
      // ['--merge-output-format', 'mp4'],
      // ['--remux-video', 'mp4'],
    ].flat(),
  }).output();

  // args.push(
  //   ...[
  //     ['--merge-output-format', 'mkv'],
  //     ['--remux-video', 'mkv'],
  //   ].flat(Infinity),
  // );

  // if (!command.success) {
  //   command = await new Deno.Command('yt-dlp', {
  //     stderr: 'piped',
  //     stdout: 'inherit',
  //     args: [
  //       ...args,
  //     ].flat(),
  //   }).output();
  // }

  // const browserProfile = Deno.env.get('BROWSER_PROFILE');
  // if (browserProfile && !command.success) {
  //   command = await new Deno.Command('yt-dlp', {
  //     stderr: 'piped',
  //     stdout: 'inherit',
  //     args: [
  //       ...args,
  //       ['--cookies-from-browser', browserProfile],
  //     ].flat(),
  //   }).output();
  // }

  if (!command.success) {
    throw new Error(new TextDecoder().decode(command.stderr));
  }

  const file = (await Array.fromAsync(
    Deno.readDir(path),
    (entry) => join(path, entry.name),
  ))[0];

  await (async () => {
    await new Deno.Command('ffprobe', {
      stderr: 'inherit',
      stdout: 'inherit',
      args: [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,codec_tag_string,profile,level,bit_rate',
        '-of',
        // 'default=noprint_wrappers=1:nokey=1',
        'default=nw=1',
        file,
      ],
    }).output();
  })();

  return file;
};

const ffmpeg = async (input: string, args: string[], output = 'mp4') => {
  const old_dir = dirname(input);
  const dir = await Deno.makeTempDir({ dir: old_dir });

  const command = await new Deno.Command('ffmpeg', {
    stderr: 'inherit',
    stdout: 'inherit',
    args: [
      '-y',
      ['-i', input],
      ['-map', '0:v:0?'],
      ['-map', '0:a:0?'],
      ['-sn', '-dn'],
      ['-map_metadata', '-1'],
      ['-map_chapters', '-1'],
      ['-fflags', '+genpts+discardcorrupt'],
      ['-avoid_negative_ts', 'make_zero'],
      // ['-c:v', 'av1_nvenc'],
      // ['-pix_fmt', 'yuv420p'],
      // ['-profile:v', '0'],
      // ['-preset', 'p1'],
      // ['-movflags', '+faststart'],
      // ['-c:a', 'libopus', '-ar', '48000', '-b:a', '96k'],
      // ['-c:a', 'aac', '-ar', '48000', '-b:a', '40k'],
      ...args,
      join(dir, basename(input, extname(input)) + '.' + output),
    ].flat(),
  }).output();

  // const command = await new Deno.Command('ffmpeg', {
  //   stderr: 'inherit',
  //   stdout: 'inherit',
  //   args: [
  //     '-y',
  //     ['-i', input],
  //     ['-c:v', 'hevc_nvenc'],
  //     [`-fps_mode:v`, `vfr`, '-enc_time_base', 'demux'],
  //     ['-spatial-aq', '1', '-aq-strength', '8', '-temporal_aq', '1'],
  //     ['-rc', 'vbr'],
  //     ['-preset', 'p7'],
  //     ['-b:v', '0'],
  //     ['-profile:v', 'main'],
  //     ['-tier', 'main'],
  //     ['-pix_fmt', 'yuv420p'],
  //     ['-tag:v', 'hvc1'],
  //     ['-bf', '4', '-b_ref_mode', '1', '-g', '240', '-rc-lookahead', '32'],
  //     // ['-movflags', '+faststart'],
  //     ['-c:a', 'libopus', '-ar', '48000', '-b:a', '96k'],
  //     ...args,
  //     join(dir, basename(input, extname(input)) + '.' + output),
  //   ].flat(),
  // }).output();

  if (!command.success) {
    // throw new Error(JSON.stringify({
    //   stdout: new TextDecoder().decode(command.stdout),
    //   stderr: new TextDecoder().decode(command.stderr),
    // }));
    throw new Error('FFmpeg failed with args: ' + args.join(' '));
  }

  return (await Array.fromAsync(
    Deno.readDir(dir),
    (entry) => join(dir, entry.name),
  ))[0];
};

const compressVideo = async (input: string) => {
  let output = input;

  // if ((await Deno.stat(output)).size < MaxFileSize) {
  //   if (extname(output).toLowerCase().includes('mp4')) {
  //     return output;
  //   }
  // }

  console.log('---');
  console.log('Starting encoding...');
  console.log('---');

  const durationSeconds = await getDurationSeconds(input);

  const estimatedCurrentBitrateKbps = Math.floor(
    (await Deno.stat(output)).size * 8 / durationSeconds / 1000,
  ) * 1.2;
  console.log('---');
  console.log(`Estimated current bitrate: ${estimatedCurrentBitrateKbps} kbps`);

  const targetVideoBitrateKbps = Math.min(
    Math.floor((PreEncodeTargetSize * 8) / durationSeconds / 1000),
    estimatedCurrentBitrateKbps,
  );
  console.log(`Calculated target bitrate (${targetVideoBitrateKbps} kbps)`);
  console.log('---');

  if (targetVideoBitrateKbps > 45) {
    output = await ffmpeg(
      input,
      [
        // ['-c:a', 'aac', '-ar', '44100', '-b:a', '64k'],
        ['-c:a', 'aac', '-q:a', '2'],
        ['-vf', 'mpdecimate,scale=-2:720:flags=lanczos'],
        ['-c:v', 'hevc_nvenc'],
        ['-preset', 'p7'],
        ['-rc', 'vbr'],
        ['-b:v', `${targetVideoBitrateKbps}k`],
        ['-maxrate', `${targetVideoBitrateKbps}k`],
        ['-bufsize', `${targetVideoBitrateKbps * 2}k`],
        ['-tier', 'main'],
        // ['-c:a', 'aac'],
        ['-pix_fmt', 'yuv420p'],
        ['-tag:v', 'hvc1'],
        ['-bf', '4', '-b_ref_mode', '1', '-g', '240', '-rc-lookahead', '32'],
        ['-spatial-aq', '1', '-aq-strength', '8', '-temporal_aq', '1'],
        [`-fps_mode:v`, `vfr`, '-enc_time_base', 'demux'],
        ['-movflags', '+faststart'],
        ['-multipass', 'qres'],
      ].flat(),
    );

    if ((await Deno.stat(output)).size < PreEncodeTargetSize) {
      return output;
    }
  }

  // output = await ffmpeg(
  //   input,
  //   [
  //     ['-c:a', 'aac', '-ar', '48000', '-b:a', '96k'],
  //     ['-vf', 'mpdecimate,scale=-2:720:flags=lanczos'],
  //     ['-c:v', 'hevc_nvenc'],
  //     ['-cq', '38'],
  //     [`-fps_mode:v`, `vfr`, '-enc_time_base', 'demux'],
  //     ['-spatial-aq', '1', '-aq-strength', '8', '-temporal_aq', '1'],
  //     ['-rc', 'vbr'],
  //     ['-preset', 'p7'],
  //     ['-b:v', '0'],
  //     // ['-profile:v', 'main'],
  //     ['-tier', 'main'],
  //     ['-pix_fmt', 'yuv420p'],
  //     ['-tag:v', 'hvc1'],
  //     ['-bf', '4', '-b_ref_mode', '1', '-g', '240', '-rc-lookahead', '32'],
  //   ].flat(),
  // );

  // if ((await Deno.stat(output)).size < MaxFileSize) {
  //   return output;
  // }

  // output = await ffmpeg(
  //   input,
  //   [
  //     ['-vf', 'mpdecimate,scale=-2:360:flags=lanczos'],
  //     ['-cq', '48'],
  //     ['-c:a', 'aac', '-ar', '48000', '-b:a', '48k', '-ac', '1'],
  //     ['-c:v', 'av1_nvenc'],
  //     ['-pix_fmt', 'yuv420p'],
  //     ['-profile:v', '0'],
  //     ['-preset', 'p1'],
  //   ].flat(),
  // );

  if ((await Deno.stat(output)).size < MaxFileSize) {
    return output;
  }

  output = await ffmpeg(
    input,
    [
      ['-vf', 'mpdecimate,scale=-2:360:flags=lanczos'],
      ['-cq', '58'],
      ['-c:a', 'aac', '-ar', '16000', '-b:a', '24k', '-ac', '1'],
      ['-c:v', 'av1_nvenc'],
      ['-pix_fmt', 'yuv420p'],
      ['-profile:v', '0'],
      ['-preset', 'p1'],
    ].flat(),
  );

  if ((await Deno.stat(output)).size < MaxFileSize) {
    return output;
  }

  throw new Error(
    `Video size (${
      (await Deno.stat(output)).size
    } bytes) exceeds limit of ${MaxFileSize} bytes after compression.`,
  );
};

const handleVideo = async (dir: string, url: string) => {
  return await compressVideo(await downloadVideo(dir, url));
};

const handleGif = async (dir: string, url: string) => {
  const input = await downloadVideo(dir, url);

  const output = join(dir, basename(input, extname(input)) + '.avif');
  const command = await new Deno.Command('ffmpeg', {
    stderr: 'inherit',
    stdout: 'inherit',
    args: [
      // ['-discard:a', 'all'],
      ['-i', input],
      // ['-map', '0:v:0', '-an'],
      ['-an'],
      // ['-fps_mode', 'passthrough'],
      // ['-vf', 'scale=-2:480:flags=lanczos,fps=24,setsar=1'],
      ['-vf', 'mpdecimate,scale=-2:480:flags=lanczos,setsar=1'],
      ['-enc_time_base', '-1', '-vsync', 'vfr'],
      ['-c:v', 'libsvtav1'],
      ['-svtav1-params', 'fast-decode=2'],
      ['-preset', '8'], // 0 (slowest) - 13 (fastest)
      ['-crf', '36'],
      ['-b:v', '0'],
      ['-pix_fmt', 'yuv420p10le'],
      ['-profile:v', '0'],
      ['-loop', '0'],
      output,
    ].flat(),
  }).output();

  // const output = join(dir, basename(input, extname(input)) + '.webp');
  // const command = await new Deno.Command('ffmpeg', {
  //   stderr: 'inherit',
  //   stdout: 'inherit',
  //   args: [
  //     ['-hide_banner'],
  //     ['-loglevel', 'error'],
  //     ['-i', input],
  //     ['-an'],
  //     // ['-vf', 'scale=-2:360:flags=lanczos,fps=12'],
  //     ['-vf', 'scale=-2:360:flags=lanczos,fps=12,setsar=1'],
  //     ['-loop', '0'], // infinite loop
  //     ['-c:v', 'libwebp'],
  //     ['-lossless', '0'], // set "1" for lossless
  //     ['-q:v', '100'], // 0–100 (lower = better quality, larger)
  //     ['-compression_level', '6'], // 0–6 (6 = smaller, slower)
  //     output,
  //   ].flat(),
  // }).output();

  if (!command.success) {
    throw new Error('FFmpeg failed to create gif.');
  }

  if ((await Deno.stat(output)).size < MaxFileSize) {
    return output;
  }

  throw new Error(
    'Gif size (' + (await Deno.stat(output)).size + ') exceeds limit of ' + MaxFileSize +
      ' bytes after compression.',
  );
};

export const interactionCreate = async (interaction: Interaction) => {
  if (interaction.data?.name !== 'dl') return;

  const url = String(interaction.data?.options?.[0]?.options?.[0]?.value);
  const opt = String(interaction.data?.options?.[0]?.name);

  // await bot.helpers.sendFollowupMessage(interaction.token, {
  //   flags: MessageFlags.Loading,
  //   content: `${url}`,
  // });

  // if (interaction.channelId) {
  //   await bot.helpers.triggerTypingIndicator(interaction.channelId);
  // }
  // const id = setInterval(async () => {
  //   if (interaction.channelId) {
  //     await bot.helpers.triggerTypingIndicator(interaction.channelId);
  //   }
  // }, 5000);

  let handle;
  if (opt === 'video') {
    handle = handleVideo;
  } else if (opt === 'gif') {
    handle = handleGif;
  }

  if (!handle) {
    throw new Error(`Unknown subcommand: ${opt}`);
  }

  console.log('---');
  console.log(`Downloading ${opt} from URL: '${url}'`);
  console.log('---');

  const tempDir = await Deno.makeTempDir({ prefix: 'chuckdl_' });
  try {
    const file = await handle(tempDir, url);

    console.log('---');
    console.log(`Finished processing. Final file size: ${(await Deno.stat(file)).size} bytes`);
    console.log('---');

    await bot.helpers.sendFollowupMessage(interaction.token, {
      // flags: MessageFlags.SuppressEmbeds,
      // content: `${url}`,
      files: [{
        name: basename(file),
        blob: new Blob([await Deno.readFile(file)]),
      }],
    });
  } catch (err) {
    await bot.helpers.sendFollowupMessage(interaction.token, {
      // flags: MessageFlags.SuppressEmbeds,
      content: `# Failed to download\n${url}` + '```\n' + String(err) + '\n```',
    });
  } finally {
    console.log(`Deleting temp dir ${tempDir}`);
    await Deno.remove(tempDir, { recursive: true });
  }
};
