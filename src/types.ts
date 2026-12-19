/**
 * Shared domain types.
 *
 * Modules depend on these shapes, never on each other's internals: anything that
 * does I/O is described here as a readonly record of functions, built by a
 * `createX` factory in its own module and handed to whoever needs it.
 */

/** Video codecs a produced video can be in. Which Discord clients play h265 inline is still being tested. */
export type Codec = 'h264' | 'h265';

/** What `yt-dlp -j` says about a video, narrowed to the fields we use. */
export type VideoInfo = Readonly<{
  /** The URL that was probed, exactly as it was given to us. */
  url: string;
  /** yt-dlp's extractor name, e.g. `youtube`. */
  extractor: string;
  /** The extractor's own id for the video. */
  id: string;
  title: string;
  /** Absent when the site does not say. Sizes are worked out from it. */
  durationSeconds?: number;
}>;

/**
 * The room a finished video has, which depends on where it is going: a link Discord plays
 * from, or an upload. Sizes are in bytes.
 */
export type Budget = Readonly<{
  /** What the video is made to come in under. */
  aimBytes: number;
  /** What it may never pass: a bigger file cannot be posted at all. */
  maxBytes: number;
  /** What Discord does past `maxBytes`, finishing "Discord ...", for a video that cannot fit. */
  rule: string;
}>;

/** A finished file on local disk. */
export type MediaFile = Readonly<{
  path: string;
  bytes: number;
}>;

/** A finished video, with what a page that shows it has to declare. */
export type VideoFile =
  & MediaFile
  & Readonly<{
    /** As displayed, i.e. after any rotation the file asks for. */
    width: number;
    height: number;
    durationSeconds: number;
  }>;

/** Tunables for the download and encode pipeline. */
export type MediaOptions = Readonly<{
  /**
   * What a video is encoded to when it has to be encoded. A download that is already
   * H.264 or H.265 is kept in the codec it came in, whichever this says.
   */
  codec: Codec;
  /** Value for `yt-dlp --cookies-from-browser`, e.g. `firefox`. */
  cookiesFromBrowser?: string;
}>;

/** The download and encode pipeline: yt-dlp and ffmpeg behind a few functions. */
export type Media = Readonly<{
  /** Metadata only. Downloads nothing. */
  probe: (url: string) => Promise<VideoInfo>;
  /**
   * Downloads the video into `dir` as a faststart mp4 of H.264 or H.265 that fits `budget`:
   * the site's own rendition when one is small enough, otherwise an encode sized to fit.
   * At a `speed` other than 1 it plays that many times as fast, sound included, and is
   * always an encode. Throws for a video too long to fit at any size.
   */
  video: (info: VideoInfo, dir: string, budget: Budget, speed: number) => Promise<VideoFile>;
  /** One frame of `video` as a JPEG in `dir`, for a link preview. */
  poster: (video: VideoFile, dir: string) => Promise<MediaFile>;
  /**
   * Downloads the video into `dir` as a silent, looping animated AVIF playing at `speed`, as
   * large and as smooth as Discord will animate. Throws for a clip too long to animate whole.
   */
  gif: (info: VideoInfo, dir: string, speed: number) => Promise<MediaFile>;
}>;

/** Something to store: a file on disk or a piece of text, and what it is served as. */
export type Upload =
  & Readonly<{ contentType: string }>
  & (Readonly<{ path: string }> | Readonly<{ text: string }>);

/** An object in the store, as a listing reports it. */
export type StoredObject = Readonly<{
  key: string;
  bytes: number;
  /** When it was stored, in milliseconds since the epoch. */
  storedAt: number;
}>;

/** Object storage whose objects are publicly readable. */
export type Store = Readonly<{
  has: (key: string) => Promise<boolean>;
  put: (key: string, upload: Upload) => Promise<void>;
  /** Everything in the store, whoever put it there. */
  list: () => Promise<readonly StoredObject[]>;
  /** Removes `key`. Removing what is not there is not an error. */
  remove: (key: string) => Promise<void>;
  /** The public URL `key` is served from. */
  url: (key: string) => string;
}>;

/** Something in the store, ready to post. */
export type Published = Readonly<{
  title: string;
  /** The link to post, which Discord shows inline. */
  url: string;
}>;

/**
 * Publishing to the store, so that what gets posted is a link and nothing depends on how much
 * Discord lets a bot upload. Concurrent calls for the same video share one download.
 */
export type Share = Readonly<{
  /**
   * Makes sure the video at `url` playing at `speed`, its poster and its page are in the store.
   * The link is the page: Discord plays the video from it, and a browser shows it with a
   * download link. Each speed is stored as a video of its own.
   */
  video: (url: string, speed: number) => Promise<Published>;
  /**
   * Makes sure the animation of the video at `url` playing at `speed` is in the store. The
   * link is the AVIF itself.
   */
  gif: (url: string, speed: number) => Promise<Published>;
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

/** Everything link sharing needs. Absent as a whole when R2 is not set up. */
export type ShareConfig = Readonly<{
  /** Public origin of the R2 bucket, e.g. `https://v.example.com`. */
  videoOrigin: string;
  r2: R2Config;
  /** What the bucket may hold. The oldest of what the bot stored is removed to stay within it. */
  limitBytes: number;
}>;

export type Config = Readonly<{
  discordToken: string;
  media: MediaOptions;
  share?: ShareConfig;
}>;
