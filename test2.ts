// server.ts
// deno run --allow-net --allow-run server.ts

Deno.serve({ port: 61677 }, async (req: Request): Promise<Response> => {
  const url = new URL(req.url);
  const path = url.pathname;

  if (!path.startsWith('/video/')) {
    return new Response('Use /video/<video-url>', { status: 404 });
  }

  // Extract the remote video URL from the path after /video/
  // Supports both raw and URL-encoded forms.
  const videoUrl = decodeURIComponent(path.slice('/video/'.length));

  if (
    !videoUrl.startsWith('http://') &&
    !videoUrl.startsWith('https://')
  ) {
    return new Response('URL must start with http:// or https://', {
      status: 400,
    });
  }

  // Use yt-dlp to extract the direct video URL (no download)
  const cmd = new Deno.Command('yt-dlp', {
    args: ['-g', '-f', 'webm/best', videoUrl], // -g gets URL only
    stdout: 'piped',
    stderr: 'piped',
  });

  let output;
  try {
    output = await cmd.output();
  } catch (e) {
    console.error('Failed to run yt-dlp:', e);
    return new Response('Failed to run yt-dlp', { status: 500 });
  }

  if (!output.success) {
    const errText = new TextDecoder().decode(output.stderr);
    console.error('[yt-dlp error]', errText);
    return new Response('yt-dlp failed: ' + errText, { status: 500 });
  }

  // Get the direct video URL from yt-dlp output
  const directUrl = new TextDecoder().decode(output.stdout).trim();

  if (!directUrl) {
    return new Response('No video URL found', { status: 404 });
  }

  console.log('Proxying video from:', directUrl);

  // Fetch the video from the direct URL and stream it
  try {
    const videoResponse = await fetch(directUrl);

    if (!videoResponse.ok) {
      return new Response('Failed to fetch video', { status: videoResponse.status });
    }

    // Forward relevant headers
    const headers = new Headers();
    const contentType = videoResponse.headers.get('content-type');
    if (contentType) {
      headers.set('Content-Type', contentType);
    }
    const contentLength = videoResponse.headers.get('content-length');
    if (contentLength) {
      headers.set('Content-Length', contentLength);
    }

    // Enable range requests for seeking
    const acceptRanges = videoResponse.headers.get('accept-ranges');
    if (acceptRanges) {
      headers.set('Accept-Ranges', acceptRanges);
    }

    return new Response(videoResponse.body, {
      status: 200,
      headers,
    });
  } catch (e) {
    console.error('Failed to fetch video:', e);
    return new Response('Failed to fetch video stream', { status: 500 });
  }
});

//  107.135.107.157/video/https://youtu.be/pwi1Y5yP810?si=NX0w6wFOzqiBGy91
