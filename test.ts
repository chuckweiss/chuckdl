// server.ts
// deno run --allow-net --allow-run server.ts

// Create a persistent cache directory in the workspace
const cacheDir = './video-cache';
try {
  await Deno.mkdir(cacheDir, { recursive: true });
} catch {
  // Directory already exists, that's fine
}
console.log(`Video cache directory: ${cacheDir}`);

Deno.serve({ port: 61677 }, async (req: Request): Promise<Response> => {
  const url = new URL(req.url);
  const path = url.pathname;

  console.log(`[${new Date().toISOString()}] ${req.method} ${path}`);
  console.log(`  User-Agent: ${req.headers.get('user-agent')}`);
  console.log(`  Range: ${req.headers.get('range')}`);

  if (!path.startsWith('/video/')) {
    return new Response('Use /video/<video-url>', { status: 404 });
  }

  // Extract the remote video URL from the path after /video/
  // Supports both raw and URL-encoded forms.
  let videoUrl = decodeURIComponent(path.slice('/video/'.length));

  // Fix common URL issues (missing slash after protocol)
  videoUrl = videoUrl.replace(/^(https?:)\/([^\/])/, '$1//$2');

  if (
    !videoUrl.startsWith('http://') &&
    !videoUrl.startsWith('https://')
  ) {
    return new Response('URL must start with http:// or https://', {
      status: 400,
    });
  }

  console.log(`  Fixed URL: ${videoUrl}`);

  try {
    // Get the expected filename from yt-dlp
    const titleCmd = new Deno.Command('yt-dlp', {
      args: [
        // '--merge-output-format',
        // 'mp4',
        // '--remux-video',
        // 'mp4',
        // '--get-filename',
        '-f',
        'mp4/best',
        '-o',
        '%(title)s.%(ext)s',
        videoUrl,
      ],
      stdout: 'piped',
      stderr: 'piped',
    });

    const titleOutput = await titleCmd.output();

    if (!titleOutput.success) {
      const errText = new TextDecoder().decode(titleOutput.stderr);
      console.error('[yt-dlp error]', errText);
      return new Response('yt-dlp failed: ' + errText, { status: 500 });
    }

    const expectedFilename = new TextDecoder().decode(titleOutput.stdout).trim();
    const cachePath = `${cacheDir}/${expectedFilename}`;

    // Check if file already exists (cached)
    try {
      const existingStat = await Deno.stat(cachePath);
      if (existingStat.isFile) {
        console.log(`  Serving from cache: ${expectedFilename}`);

        const file = await Deno.open(cachePath, { read: true });
        const headers = new Headers();
        headers.set('Content-Type', 'video/mp4');
        // headers.set('Content-Length', existingStat.size.toString());

        return new Response(file.readable, { status: 200, headers });
      }
    } catch {
      // File doesn't exist, continue to download and stream
    }

    console.log(`  Streaming and caching: ${expectedFilename}`);

    // Stream from yt-dlp stdout while simultaneously writing to cache file
    const child = new Deno.Command('yt-dlp', {
      args: [
        '-o',
        '-',
        // '-f',
        // 'mp4/best',
        '--merge-output-format',
        'mp4',
        '--remux-video',
        'mp4',
        videoUrl,
      ],
      stdout: 'piped',
      stderr: 'piped',
    }).spawn();

    const { stdout, stderr } = child;

    // Log errors in background
    (async () => {
      const errBuf = await new Response(stderr).text();
      if (errBuf.trim().length > 0) {
        console.error('[yt-dlp stderr]', errBuf);
      }
    })();

    // Create a TransformStream to tee the output
    const cacheFile = await Deno.open(cachePath, { write: true, create: true });

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();

    // Pipe stdout to both the response and the cache file
    (async () => {
      try {
        const reader = stdout.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          // Write to cache file
          await cacheFile.write(value);

          // Write to response stream
          await writer.write(value);
        }

        await cacheFile.close();
        await writer.close();
        console.log(`  Cached: ${expectedFilename}`);
      } catch (e) {
        console.error('Stream error:', e);
        await cacheFile.close();
        await writer.close();
      }
    })();

    // Return streaming response
    const headers = new Headers();
    headers.set('Content-Type', 'video/mp4');

    return new Response(readable, {
      status: 200,
      headers,
    });
  } catch (e) {
    console.error('Failed to process video:', e);
    return new Response('Failed to process video', { status: 500 });
  }
});

//  107.135.107.157/video/https://youtu.be/pwi1Y5yP810?si=NX0w6wFOzqiBGy91
