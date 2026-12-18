/**
 * Shared domain types.
 *
 * Modules depend on these shapes, never on each other's internals: anything that
 * does I/O is described here as a readonly record of functions, built by a
 * `createX` factory in its own module and handed to whoever needs it.
 */

/** Video codecs a produced video can be in. Which Discord clients play h265 inline is still being tested. */
export type Codec = 'h264' | 'h265';

/**
 * How hard a video is squeezed: its resolution cap and its bitrate.
 * There is one tier so far. A per-request choice would add members here.
 */
export type Quality = 'low';

/** What every produced video is encoded to. Two encodings of one source are different files. */
export type Encoding = Readonly<{
  codec: Codec;
  quality: Quality;
}>;

/** What `yt-dlp -j` says about a video, narrowed to the fields we use. */
export type VideoInfo = Readonly<{
  /** The URL that was probed, exactly as it was given to us. */
  url: string;
  /** yt-dlp's extractor name, e.g. `youtube`. */
  extractor: string;
  /** The extractor's own id for the video. */
  id: string;
  title: string;
  thumbnail?: string;
  /** Dimensions of the format yt-dlp would download. */
  width?: number;
  height?: number;
}>;

/** A finished file on local disk. */
export type MediaFile = Readonly<{
  path: string;
  bytes: number;
}>;

/** Tunables for the download and encode pipeline. */
export type MediaOptions =
  & Encoding
  & Readonly<{
    /** Value for `yt-dlp --cookies-from-browser`, e.g. `firefox`. */
    cookiesFromBrowser?: string;
  }>;

/** The download and encode pipeline: yt-dlp and ffmpeg behind three functions. */
export type Media = Readonly<{
  /** Metadata only. Downloads nothing. */
  probe: (url: string) => Promise<VideoInfo>;
  /** Downloads `url` into `dir` as a faststart mp4 in the configured codec and quality. */
  video: (url: string, dir: string) => Promise<MediaFile>;
  /** Downloads `url` into `dir` as a silent, looping animation. */
  gif: (url: string, dir: string) => Promise<MediaFile>;
}>;

/** Object storage whose objects are publicly readable. */
export type Store = Readonly<{
  has: (key: string) => Promise<boolean>;
  put: (key: string, file: MediaFile) => Promise<void>;
  /** The public URL `key` is served from. */
  url: (key: string) => string;
}>;

/** Publishing videos to the store, with caching and de-duplication. */
export type Share = Readonly<{
  /** `Media.probe`, remembered for a while. */
  probe: (url: string) => Promise<VideoInfo>;
  /** The public URL the video is, or will be, served from. */
  videoUrl: (info: VideoInfo) => string;
  /**
   * Makes sure the video is in the store and resolves to its public URL.
   * Concurrent calls for the same video share one download.
   */
  publish: (info: VideoInfo) => Promise<string>;
}>;

export type Logger = Readonly<{
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string, cause?: unknown) => void;
}>;

/** Credentials for a Cloudflare R2 bucket, used through its S3 API. */
export type R2Config = Readonly<{
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}>;

/** The page server behind `https://<host>/<key>/<video url>` links. */
export type PagesConfig = Readonly<{
  /** Secret first path segment of every page URL. */
  key: string;
  /** Local port the Cloudflare Tunnel points at. */
  port: number;
}>;

/** Everything link sharing needs. Absent as a whole when R2 is not set up. */
export type ShareConfig = Readonly<{
  /** Public origin of the R2 bucket, e.g. `https://v.example.com`. */
  videoOrigin: string;
  r2: R2Config;
  /** Present only when pasted page links are wanted on top of the bot's own replies. */
  pages?: PagesConfig;
}>;

export type Config = Readonly<{
  discordToken: string;
  media: MediaOptions;
  share?: ShareConfig;
}>;
