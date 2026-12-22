# chuckdl

A Discord bot that downloads videos with yt-dlp, or out of a torrent with aria2c, and posts them in a form Discord plays inline.
Given a Claude API key, it also [answers when it is mentioned](#mentions-answers-from-claude).
It runs on a Windows PC with an NVIDIA GPU, which it uses for the encoding it cannot avoid.
Written in Deno with discordeno.

```
/dl url:<video url or magnet link> [as: link | file | gif] [speed: 0.25 to 4] [file: <which video of a torrent>]
```

| Mode   | What you get                                                                                                                                                                                                                                                                              |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `link` | The video at its best. When Discord takes a file that size where the command was run, it is uploaded as an attachment. When not, it is stored in a Cloudflare R2 bucket and the bot replies with a link to a small page there, which Discord plays inline. Default once R2 is configured. |
| `file` | Always an attachment: the video is made small enough for the upload limit where the command was run. Default while R2 is not configured.                                                                                                                                                  |
| `gif`  | A silent, looping animation (animated AVIF), uploaded as an attachment. With R2 configured, one too big to upload is stored there and posted as a link, which Discord shows as the animation itself.                                                                                      |

In Discord the three are offered as "File, or a link when it is too big for one", "File, made smaller when it is too big" and "Silent looping GIF". See [File or link](#file-or-link) for how the first decides.

The bot is built to be fast, and the fastest encode is none. It downloads the best rendition the site has in H.264 or H.265 that Discord will show promptly (resolution first, then frame rate) and only repackages it as an mp4 that starts playing before it has finished loading. AAC and Opus audio are kept as they are too. Twelve minutes of 1080p from YouTube take about 12 seconds, nearly all of it the download.

A video is encoded only when one of these is true:

- The site has it in neither codec. Then a rendition no bigger than the encode will be is downloaded, since it will be encoded anyway.
- It is not 8-bit 4:2:0 (10-bit HDR phone footage, for example), which not every player handles.
- No rendition of 360p or more in those codecs is small enough, or the site did not say how big the download was and it turned out too big.
- It was asked for at another [speed](#speed-faster-or-slower).

An encode is made for speed, not looks: at most 720p (the cap is on the shorter side, so portrait video is at most 720 wide), at a low bitrate, decoded and encoded on the GPU. Ten minutes of 720p60 take about 18 seconds; 4K is the slow case, at about 7 times real time. Its codec is the one `VIDEO_CODEC` names: H.265 by default, because it is smaller and saves to iPhone Photos, or `h264`. `VIDEO_CODEC` changes nothing about a video that is kept as it is.

When yt-dlp fails, it is run again: three tries in all, 2 and then 4 seconds apart, each failure a warning in the log. Most failures are the network's and pass by themselves, such as a connection that hung or a name that did not resolve for a moment. The price is that a final answer comes later: a post with no video in it, or a video that is gone, takes about 15 seconds to say so. No new try is started once a minute and a half has gone by. A failure is not remembered, so running the command again is always a new attempt.

A reply that says a download failed has a **Try again** button under it. Anyone who sees the reply can press it: the message says "Trying again…" and then becomes the video, or the failure once more with a new button. A button works once, and not after the bot has been restarted, in which case it says so to whoever pressed it. There is none under a file Discord refused for its size, which it would refuse again.

### File or link

With R2 configured, `link` and `gif` post the file itself whenever Discord takes it, and use R2 only for what is too big. The video is made the same either way, sized as the next section says, and the finished file is weighed against the upload limit Discord states with the command (see [what Discord takes as a file](#sizes-what-discord-takes-as-a-file)). One that fits is uploaded and never stored. One that does not is stored and linked.

Three things end in a link whatever their size:

- **Already stored.** A video that is in the bucket is answered with its link at once, without downloading it again.
- **Finished too late.** After the 15 minutes Discord allows, nothing can be posted, so the result is stored and the same command run again gets its link.
- **Refused after all.** If Discord turns the upload down for its size despite the limit it stated, the video is made again, stored and linked.

A file that was uploaded is not kept anywhere by the bot: asking for the same video again downloads it again.

### Sizes: what Discord plays

There is no quality setting. The bot sizes every video so that a link to it plays, from two numbers measured in Discord with files on R2:

| Size               | What Discord does                                                                                                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Up to about 250 MB | Shows a player promptly. Files of 50, 100, 200 and 282 MB got one in 10 to 30 seconds; files of 300 MB and more had none after 18 minutes.                                         |
| Up to 500 MiB      | Plays, but the player may need a second post to appear. Discord fetches the whole file through its own proxy first, and the proxy refuses more: 523.5 MB plays, 525.9 MB does not. |

Length does not matter to Discord, only size (a 4-hour, 122 MB file plays). So the bot works from the video's length:

- It keeps the best H.264 or H.265 rendition that fits in 250 MB, going by the size the site states or the bitrate when it states none. A 26-minute YouTube video is kept at 720p (230 MB), not at 1080p (612 MB).
- When nothing of 360p or more fits, it encodes to fit 250 MB: 720p up to about 40 minutes, 480p up to about 1 hour 15, 360p up to about 2.5 hours and 240p beyond, with smaller sound for the longer ones. A smaller picture looks better than a starved 720p.
- Past about 4 hours even that does not fit in 250 MB. The video is made as small as it gets, and plays after a wait.
- Past about 8 hours nothing fits in 500 MiB, and the bot says so instead of posting a link that cannot play. This is known from the length alone, before anything is downloaded.

Nothing over 500 MiB is ever stored.

### Sizes: what Discord takes as a file

An upload has a much smaller limit than a link, and it is not the same everywhere: it goes by the server's boosts and the user's Nitro. Discord states it with every command, so the bot reads it there and sizes `as: file` to it in the same way, from the video's length:

- It keeps the best H.264 or H.265 rendition of 360p or more that fits under the limit.
- When none fits, it encodes to fit, with a smaller picture and then smaller sound as the video gets longer. Where Discord takes 10 MiB that is 720p up to about 1:45, 480p up to about 3:10, 360p up to about 6:15 and 240p up to about 9:45. A limit ten times as big allows ten times the length at each size.
- Longer than that and it is refused before anything is downloaded, in a message that says how long a video fits. `as: link` has no such limit.
- It never aims higher than it does for a link, 250 MB, however much Discord would take: for some people the limit is 1 GiB, and the rest of it would only be a longer upload.

Measured with a 10 MiB limit: 3.5 minutes came out as 360p in 9.6 MB, 7.7 minutes as 240p in 8.2 MB, and a 2.5-minute video was kept as the site's own 480p (9.2 MB) without an encode.

### GIFs: what Discord animates

Discord does not show an AVIF as it is. Its proxy converts the file to an animated WebP the first time someone looks at it, keeps only the first 2,000 frames, and gives up after about 30 seconds, which leaves a broken image. Both limits hold for a linked file exactly as for an attached one. So the bot plans every animation from the clip itself, again with no setting:

- **Frame rate** answers the frame limit: the source's own, up to 60, or every second, third or nth frame of it until the whole clip fits in 2,000.
- **Size** answers the time limit: the largest, up to 1080p and never above the source, that Discord is predicted to convert in 18 seconds.
- A clip that would need fewer than 10 frames a second (anything over about 3 minutes 20) is refused with a message that says to share it as a video. A length the site states is checked before anything is downloaded.

Five seconds of 1080p60 stay as they are. Forty seconds of it become 920x518 at 30 fps, and three minutes become 704x396 at 10 fps. Whatever the source is, the result is 8-bit BT.709, encoded on the GPU at high quality: Discord's WebP keeps no more than that.

### Speed: faster or slower

`speed` takes a number from 0.25 to 4 and works with all three modes. `speed: 2` plays twice as fast for half as long, `speed: 0.5` is slow motion, and left out nothing is re-timed.

- **A video** at another speed is always an encode, since nothing a site serves plays at another speed: 720p at most, like any other encode. Its sound is re-timed with it and keeps its pitch.
- It is sized by the length it plays for, so a video too long to upload at its own speed may fit at twice that, and one slowed down may have to be smaller.
- **Sped up**, it keeps the frame rate it had and loses the frames in between. **Slowed down**, it keeps every frame and shows each for longer: half speed of a 30 fps video is 15 fps. Nothing is invented to go between them.
- **A GIF** counts its 2,000 frames after the change of speed. A clip of 3:33 is too long to animate as it is, and at `speed: 2` becomes 1:46 at 17 fps. Slowing a clip down adds no frames, so it can be animated exactly when the clip can at its own speed.
- Each speed is stored as a video of its own, in a folder named for the speed (`video/2x/youtube-dQw4w9WgXcQ`), and the title in the link says so: `Title (2x)`.

Measured on a 3:33 music video: `speed: 2` took 16 seconds, two of them the encode, and came out as 1:46 of 720p in 19 MB. `speed: 0.5` took 20 seconds and came out as 7:06 in 30 MB.

### Torrents

`url` also takes a magnet link, or a web link to a `.torrent` file. The bot fetches the torrent's list of files, takes one video out of it with aria2c, and from there treats it like any other download: kept as it is when it is H.264 or H.265 and fits, encoded to fit otherwise, in all three modes and at any speed.

- **Which video.** A torrent with one video needs nothing said. Neither does a film beside its sample and extras: a video that every other is under half the size of is taken. A season is refused with a numbered list of its videos, and `file:` then picks one, by that number or by part of its name (`file: 3`, `file: S01E03`). Each video of a torrent is published as its own link.
- **Size.** A torrent has one rendition, so the whole file comes down before any of it is made smaller, and nothing says how long it plays until then. A two-hour film ends up at 360p like any other two-hour video. A video over 20 GB is refused before anything is fetched.
- **Time.** Discord takes the answer to a command for 15 minutes. When a torrent needs longer, the reply says so after 14, and the work carries on. What it makes is stored whatever its size, so run the same command again and it answers with the link as soon as it is ready. With `as: file` nothing is stored and a file cannot be sent late, so something that big needs `as: link`.
- **Finding it.** The bot asks four open trackers first, then the link's own, and the DHT throughout. Old links name trackers that are long dead, and aria2c asks one at a time, waiting 17 seconds on each that does not answer. A torrent marked private is only ever asked about at its own tracker.
- **Sharing.** aria2c stops the moment the video is whole: it does not stay to seed. While it downloads it uploads to other peers, as the protocol has it, at 1 MB/s at most.
- **Privacy.** Peers are talked to through the protocol's encrypted handshake or not at all, so whoever carries the traffic cannot read what is exchanged. That is all encryption does. Like any torrent client the bot shows the PC's address to everyone else on the torrent, and what it asks of trackers and the DHT names the torrent in the clear. Hiding the address takes a VPN: see [Torrents through a VPN](#torrents-through-a-vpn).
- **Not done.** Subtitles are dropped, and so is every audio track but the first. A torrent of the newer kind only (BitTorrent v2, no v1 hash) cannot be fetched.

A torrent's own file names never reach the disk: the download is saved under a name made of its hash, and everything else aria2c writes stays in a temp directory that is removed afterwards.

Measured on the Blender Foundation's open films: Sintel (129 MB, 15 minutes of H.264) took 22 seconds from a magnet link whose own trackers were dead, kept as it was. Big Buck Bunny (276 MB of 1080p) took 31 seconds, 14 of them the encode to 720p, and came out at 93 MB.

### Torrents through a VPN

`TORRENT_ADAPTER` names the one network adapter torrents may use, by its name as Windows lists it (`Get-NetAdapter`, for example `Wi-Fi 4`) or by its address. Every connection aria2c makes is then bound to that adapter's address: trackers, the DHT, peers and web seeds. So is the bot's own fetch of a `.torrent` file. Windows sends what is bound to an adapter out of that adapter and no other, and while the adapter is not connected the bot refuses torrents instead of going out another way. The log says at start-up which address that is. Everything else the bot does (Discord, yt-dlp, R2) goes the way Windows chooses, unless `DOWNLOAD_ADAPTER` says otherwise for yt-dlp: see below.

The setting only chooses the way out. What makes it private is a VPN behind that adapter:

- **A VPN on the router.** A rule by website cannot catch a torrent, whose peers are home connections anywhere, so the router has to go by where the traffic comes from. Give the PC a second adapter on the network (its Wi-Fi card beside the cable, or a USB Ethernet adapter), which the router sees as a second device. Have the router send everything from that device through its VPN, with the rule's kill switch on, so that it drops the traffic when the VPN is down rather than sending it out directly.
- **A VPN app on the PC**, when it has an adapter of its own and leaves the rest of the PC's traffic alone.

To see what the world sees through an adapter, ask from its address: `curl.exe --interface 192.168.0.70 https://api.ipify.org` prints the public address. It has to be the VPN's, and with the VPN switched off it has to print nothing.

Not covered: looking up a tracker's name, which goes to the PC's usual DNS server, and IPv6, which is off for a torrent that is tied to an adapter.

### Other downloads through one adapter

A PC with two adapters on the network has two ways out, and Windows picks between them by their metrics. `DOWNLOAD_ADAPTER` takes that choice away from it for everything yt-dlp fetches: it names the one adapter yt-dlp may use, the same way `TORRENT_ADAPTER` does (for example `Ethernet 11`). yt-dlp is then told to make every connection from that adapter's address (`--source-address`), both to find a video and to fetch it, and while the adapter is not connected the bot refuses downloads instead of going out another way. The log says at start-up which address that is. Seen on 2026-12-22 on a PC with a cable and a Wi-Fi card: tied to either one's address, yt-dlp's own client and the one that poses as a browser both connected from that address.

With the cable named here and the Wi-Fi card named for torrents, a VPN behind the Wi-Fi card carries the torrents and nothing else.

Not covered: looking up a site's name, which Windows does through its usual DNS server; the rare stream yt-dlp hands to ffmpeg to fetch, which is not given the address; and the bot's own connections (Discord, R2, Claude), which go the way Windows chooses.

### Any other link

`url` takes any web address, not only the sites yt-dlp knows by name (about 1,800 of them). For the rest, yt-dlp's catch-all looks at what is there:

- **A link straight to a video file** (`https://example.com/clip.mp4`) is downloaded as it is.
- **A page with a video in it** gives the first one found: a `<video>` tag, an embedded player, or the video the page names for link previews.
- From there it is a video like any other: kept or encoded to fit, in all three modes and at any speed.

What it cannot do:

- **A site behind a bot check, some of the time.** Where Cloudflare or the like turns away what is not a browser, yt-dlp is answered with a 403. The bot has yt-dlp's catch-all pose as a browser for its first request (`generic:impersonate`), which is aimed at checks that go by what the client looks like. A check that has the browser run a script first still ends in a 403, and the bot reports that. Which sites this opens has not been measured. Sites yt-dlp knows by name are asked as before.
- **A page that builds its player with scripts.** The catch-all reads the page as it is sent and runs nothing.
- **A picture.** A `.gif` or `.webp` file is an image, not a video, and yt-dlp does not take it.

A site yt-dlp knows numbers its videos, and the catch-all has only the address. So what it finds is stored under the site and a digest of the whole address (`video/generic-example_com-c85178e8c7cc127d`): the same address is the same video, and one video under two addresses is stored twice.

**The bot's own network is off limits.** It fetches from inside your home network, for anyone who can run `/dl`. A link to a private or loopback address (`192.168.x.x`, `10.x.x.x`, `127.0.0.1` in any spelling), to a name without a dot, or to a name ending in `.local`, `.lan`, `.home` and the like is refused before anything is fetched. This reads the link and nothing else: a public address that redirects into the network, or a public name that resolves to a private address, is not caught.

Measured: a direct link to a 62 MB mp4 took 10 seconds, and a page with a `<video>` tag 5.

### Mentions: answers from Claude

With an Anthropic API key set, the bot answers a message in a server that mentions it (`@chuckdl what was that film called?`). A reply to one of its own messages mentions it too, unless the author turned that off, so a conversation can go on by replying. The answer is posted as a reply to the message. Without a key the bot does not listen to messages at all.

- **What Claude is shown.** The message, and the channel before it: the last 100 messages, or as many of the newest as fit in 16,000 characters. Each is a line with its time, its author and its text. Only text: an attached file is shown by its name, and links are not opened.
- **What it remembers.** Nothing. Every answer is made from what the channel holds at that moment, the bot's own earlier answers included, so the channel is the conversation.
- **The model** is the one `CLAUDE_MODEL` names, `claude-sonnet-5-6` unless set. A request it declines is passed on to another model by Anthropic (`fallbacks: "default"`), and when that one declines too the bot says so.
- **Who can ask.** Everyone in a server the bot is in, and each answer is paid for from the key's credits. Other bots are not answered, and neither are direct messages.
- **How long.** An answer longer than one Discord message is posted as up to three, and cut short after that.
- **When it fails,** the reply is one sentence saying why: the month's credits are used up, the key was refused, Claude could not be reached.
- **Cost.** The log has a line for every answer with the tokens read and written. By the list price of Sonnet 5.6 ($2 and $10 per million), a channel's worth of context and a short answer come to about a cent. That is an estimate from the prices, not a measurement.

Setting it up is three steps: see [Chat setup](#chat-setup).

## Quick start (upload only)

1. Install the tools: `deno task setup`. It installs yt-dlp, ffmpeg and aria2 with winget. Open a new terminal afterwards so they are on `PATH`. Deno itself must already be installed.
2. Create the bot in the [Discord Developer Portal](https://discord.com/developers/applications): **New Application**, then on the **Bot** page reset and copy the token. No privileged gateway intents are needed for `/dl`; leave them off unless the bot is to [answer mentions](#chat-setup).
3. Create `.env` from the template and set `DISCORD_TOKEN`:
   ```powershell
   copy .env.example .env
   ```
4. Start it: `deno task start`. The bot registers `/dl` on startup.
5. Keep the bot private. On the **Bot** page, turn **Public Bot** off. The bot has no list of who may use it: anyone who can install it gets your GPU, your R2 bucket, a PC that fetches any web address they name, torrents downloaded from your address, with `BROWSER_PROFILE` set, downloads made with your browser's logins, and with `ANTHROPIC_API_KEY` set, answers paid for from your Claude credits. With Public Bot off, only you can install it. Everyone in a server you add it to can still use `/dl` there, so add it only to servers you trust with that. (If Discord refuses to turn Public Bot off, set **Install Link** to **None** on the **Installation** page first, then use the URL from **OAuth2** > **URL Generator** to install.)
6. Install the app. On the **Installation** page, enable **Guild Install** (scopes `applications.commands` and `bot`) and, if you want `/dl` everywhere, **User Install** (scope `applications.commands`). Open the install link it shows.

Never run a second copy (`deno task dev`, a worktree) with the same token while the live bot is up. Both would answer the same commands.

## Link sharing setup

Link sharing needs a Cloudflare account and an R2 bucket that is public. A domain is optional: see step 2. Nothing runs on Cloudflare's side and nothing reaches into this PC: the bot uploads files, and Discord and browsers read them from R2. No Cloudflare Tunnel is needed for anything.

This guide uses `v.example.com` as the bucket's public hostname.

### 1. Create the bucket

1. In the Cloudflare dashboard, open **R2 Object Storage**. The first time, it asks you to enable R2 (it needs a payment method; the free tier covers 10 GB).
2. **Create bucket**. Name it, for example `chuckdl`. Leave location on automatic.

### 2. Make it public

1. Open the bucket, then its **Settings** tab.
2. Under **Custom Domains**, choose **Add**, enter `v.example.com`, continue and **Connect Domain**. Cloudflare adds the DNS record itself.
3. Wait until the status is **Active** (a few minutes). If it stays on Initializing, use **Retry connection** from the domain's menu.

The domain must be a zone in the same Cloudflare account as the bucket.

Without a domain: in the same **Settings** tab, enable the **Public Development URL** instead and use the `https://pub-<id>.r2.dev` address it shows as `VIDEO_ORIGIN`. That is enough to try link sharing. Cloudflare rate-limits that URL, does not cache it and calls it development-only, so move to a custom domain for real use: it is cached at Cloudflare's edge, which matters when Discord and every viewer fetch the same file.

### 3. Expire old videos

1. In the bucket's **Settings**, find **Object Lifecycle Rules** and **Add rule**.
2. Name it, leave the prefix empty (whole bucket), and set objects to be deleted **7 days** after upload. Save.

The unit is days, not minutes; R2 removes expired objects within about a day after they expire. Once a video is gone, every link to it that was posted stops playing. Run `/dl` on it again and it is downloaded and stored again under the same address, so the old links work again too (the bot remembers for up to an hour that it stored a video, so right after a deletion give it that long). Pick more days if that bothers you; storage is cheap.

The bucket also has a size limit, kept by the bot. A rule by age does not stop a busy month from passing the 10 GB that R2 stores for free, and R2 does not refuse uploads there: it bills for the rest. So before every upload the bot adds up what the bucket holds. When the new files would take it past 9 GB, it first removes the oldest of what it stored, one whole video or GIF at a time, until they fit. Anything in the bucket that the bot did not put there (whatever is outside `video/` and `gif/`) counts towards the limit and is never removed. Set `R2_LIMIT_GB` in `.env` for another limit; the least is 1.

### 4. Create the R2 API token

1. On the **R2 Object Storage** overview, under **Account Details**, choose **Manage** next to **API Tokens**, then create an **Account API token**.
2. Permission: **Object Read & Write**. Scope it to the bucket from step 1 only.
3. Create it and copy the values now. The secret is shown only once.

| Shown as                                                                            | Goes into              |
| ----------------------------------------------------------------------------------- | ---------------------- |
| Access Key ID                                                                       | `R2_ACCESS_KEY_ID`     |
| Secret Access Key                                                                   | `R2_SECRET_ACCESS_KEY` |
| Account ID (R2 overview, **Account Details**; also the hex id in the dashboard URL) | `R2_ACCOUNT_ID`        |
| Bucket name                                                                         | `R2_BUCKET`            |

The bot talks to `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`. If you created the bucket in a jurisdiction (EU, FedRAMP), it has a different endpoint; don't.

### 5. Turn it on

Fill in `VIDEO_ORIGIN` (`https://v.example.com`) and the four `R2_*` values in `.env`, then restart the bot. Those five go together: if only some are set, the bot refuses to start and names the missing ones.

## Chat setup

For [answers to mentions](#mentions-answers-from-claude). Skip it and the bot only does `/dl`.

1. **A key.** In the [Claude Console](https://platform.claude.com/), create an API key and put it in `.env` as `ANTHROPIC_API_KEY`. The Console is an account of its own, apart from claude.ai, and answers are billed to its organization. Claude Max, Ultra and Team plans include API credits every month, which are claimed on claude.ai under **Settings** > **Billing** by linking a Console organization: see [API credits for Max, Ultra, and Team plans](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers). An organization with those credits, no bought credits and no auto-reload cannot spend more than them: when they are gone the API refuses until the next month's arrive, and the bot says so in the channel.
2. **The channel's history.** On the **Bot** page of the [Discord Developer Portal](https://discord.com/developers/applications), turn on **Message Content Intent**. Without it Discord gives the bot the text of the message that mentions it and of its own messages, and keeps back everything else, so answers are made without the channel before them. The bot says at start-up which of the two it found. In the channels themselves the bot needs **View Channel**, **Read Message History** and **Send Messages**.
3. **Restart the bot.** The key is read at start-up. The log then says `mentions are answered by claude-sonnet-5-6`.

To use another model, set `CLAUDE_MODEL` to its API name, for example `claude-haiku-5-5` (cheaper) or `claude-opus-5-6`.

## What a link is

For every video the bot stores three objects, named after the site and the video's id there:

| Object                          | Served as                  | What it is                                                             |
| ------------------------------- | -------------------------- | ---------------------------------------------------------------------- |
| `video/youtube-dQw4w9WgXcQ.mp4` | `video/mp4`                | The video                                                              |
| `video/youtube-dQw4w9WgXcQ.jpg` | `image/jpeg`               | One frame of it, taken a few seconds in, at most 1280 wide             |
| `video/youtube-dQw4w9WgXcQ`     | `text/html; charset=utf-8` | A small page that names the other two. This is the link the bot posts. |

The bot replies with `[title](https://v.example.com/video/youtube-dQw4w9WgXcQ)`.

- Discord reads the page's Open Graph tags (`og:video`, `og:image`, the video's width and height) and shows a player with the frame as its thumbnail. The page has no `og:title` and no description on purpose: with them Discord draws a framed card around the player, without them the player alone.
- Why a page and not a link to the mp4: for a bare mp4 link Discord shows no thumbnail above about 40 MB and no player at all at 243 MB. With the page it does both.
- A person who opens the link in a browser gets the video with its title and a download link.
- The page is stored last and is the one the bot looks for before downloading, then the video. A video already in the bucket is not downloaded again; an upload that stopped halfway, or a page whose video the lifecycle rule has already removed, is done again from the start.
- The names say nothing about the codec, so changing `VIDEO_CODEC` does not remake videos that are already stored. They are replaced once the lifecycle rule has removed them.
- A video at another speed is three objects of its own, one folder down: `video/2x/youtube-dQw4w9WgXcQ` and the same with `.mp4` and `.jpg`. A GIF is `gif/2x/youtube-dQw4w9WgXcQ.avif`.
- A video out of a torrent is named after the torrent's hash and the file's number in it: `video/torrent-08ada5a7a6183aae1e09d831df6748d566095a10-6`.
- A video from a site yt-dlp does not know by name is named after the site and a digest of its address: `video/generic-example_com-c85178e8c7cc127d`.

## Run at startup on Windows

The existing scheduled task keeps working: it runs `deno upgrade` and then `deno run server` in the repo folder, and `server` is an alias of `start`.

To create one from scratch in Task Scheduler (**Create Task**, not Create Basic Task):

| Tab      | Setting                                                                                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| General  | **Run whether user is logged on or not**, as your own user, so it starts before anyone logs on.                                                                |
| Triggers | **At startup**, plus **At log on** and a daily trigger if you like (a second start while it runs is ignored with the default "Do not start a new instance").   |
| Actions  | Program: full path of `deno.exe` (`(Get-Command deno).Source`). Arguments: `task server`. Start in: the repo folder.                                           |
| Settings | Turn on **If the task fails, restart every** 1 minute, up to a few times. Turn off **Stop the task if it runs longer than**, or it kills the bot after 3 days. |

The bot updates yt-dlp itself (`yt-dlp -U`) at startup and once a day. Deno packages are updated by hand: `deno task update`, then `deno task check` and `deno task test`.

What the bot does so it can be left alone:

- If Discord cannot be reached at startup (the PC often boots before its network is up), it keeps trying for about half an hour. After that, or at once when Discord refuses the token, it exits with code 1.
- Anything that stops it is written to the log first: a bad configuration, a failed start, an uncaught exception. The log is `chuckdl.log` in the repo folder unless `LOG_FILE` says otherwise; once it passes about 5 MB it is moved to `chuckdl.log.1`, replacing the one before.
- Every external step has a deadline, so a stuck download cannot hold a video forever: 2 minutes for a yt-dlp probe or a torrent's list of files, 30 for a download, 30 for an encode, 15 for each upload to R2. A torrent that receives nothing for 3 minutes is given up on.
- Two downloads run at a time; the rest wait their turn.
- At startup it removes `chuckdl_*` temp directories left by an earlier run that was killed mid-download.

## How to test

| Command                                                  | What it checks                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `deno task check`                                        | Format, lint, type-check                                                       |
| `deno task test`                                         | Unit tests. Offline, no GPU.                                                   |
| `E2E_URL=<video url> deno test -A src/media_e2e_test.ts` | The real pipeline: yt-dlp download, ffmpeg/NVENC encode, output codec and size |
| `E2E_TORRENT=1 deno test -A src/torrent_e2e_test.ts`     | The real aria2c against a tracker and a seeder the test starts on this machine |

`E2E_URL` has to be a video whose length the site states, which YouTube does and a bare file link does not: the test checks what is known before the download.

In PowerShell, set the variable first:

```powershell
$env:E2E_URL = 'https://www.youtube.com/watch?v=abc'; deno test -A src/media_e2e_test.ts
```

To see what Discord will read from a stored video, fetch its page and check the type it is served as (`curl.exe`, not the PowerShell alias):

```powershell
curl.exe -i https://v.example.com/video/youtube-abc   # 200, content-type: text/html; charset=utf-8, og: tags
```

Manual experiments in Discord:

| Question                                                                               | How to run it                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H.265 vs H.264: plays on Discord desktop, iOS and Android, and saves to iPhone Photos? | Use a video the bot has to encode, or both runs produce the same H.264 file: one the site has only in VP9 or AV1 does it. Share it with the default (`h265`), delete its three objects from the bucket, restart with `VIDEO_CODEC=h264` and share it again. On each client: does it play inline? On iPhone: long-press, save, check it lands in Photos and plays. |
| Does a long video still get a player?                                                  | Share something of two hours or more. The log line `published video/... (N MB)` says what was stored: it should be under 250 MB. Note how long Discord takes to show the player.                                                                                                                                                                                  |

## How it is put together

| Module           | Role                                                                         |
| ---------------- | ---------------------------------------------------------------------------- |
| `main.ts`        | Wiring: reads env, builds everything, starts the bot                         |
| `src/config.ts`  | Environment variables to a typed `Config`                                    |
| `src/log.ts`     | Console and file logger                                                      |
| `src/process.ts` | Run a program without a shell, with a deadline; scoped temp directories      |
| `src/narrow.ts`  | Narrowing untrusted values: JSON fields, http(s) URLs, private networks      |
| `src/format.ts`  | Time units; sizes, durations and error messages as text, cut to length       |
| `src/limit.ts`   | Concurrency limit: so many tasks at once, the rest wait                      |
| `src/retry.ts`   | Trying again, failing with the last attempt's own error                      |
| `src/adapter.ts` | The address of the network adapter a setting names                           |
| `src/speed.ts`   | What a playback speed may be, and how it is written                          |
| `src/ytdlp.ts`   | yt-dlp: probe, download, self-update                                         |
| `src/bencode.ts` | Reading bencode, which a torrent file is written in                          |
| `src/torrent.ts` | Magnet links and torrent files, which video to take, aria2c                  |
| `src/avif.ts`    | What Discord animates, and the plan and ffmpeg arguments for an AVIF         |
| `src/budget.ts`  | The sizes Discord plays and takes, and what a video may spend to fit         |
| `src/ffmpeg.ts`  | ffprobe, encode planning, ffmpeg argument lists                              |
| `src/media.ts`   | The download-then-encode pipeline, running yt-dlp again when it fails        |
| `src/memo.ts`    | Single-flight cache that de-duplicates concurrent work                       |
| `src/r2.ts`      | R2 storage over the S3 API                                                   |
| `src/share.ts`   | Download once: hand back what fits as a file, publish the rest               |
| `src/room.ts`    | Which stored videos go, oldest first, when a new one would not fit           |
| `src/pages.ts`   | The HTML page a link points at                                               |
| `src/chat.ts`    | Claude: what it is told and asked, and what is made of its answer            |
| `src/mention.ts` | Answering a mention: the channel as lines, the answer as messages            |
| `src/bot.ts`     | The `/dl` command, the button under a failed one, and the wiring of mentions |
| `src/types.ts`   | Shared domain types                                                          |

The code is functional, in the style of discordeno: no classes, and each stateful piece is a `createX(deps)` factory that returns a readonly record of functions. Modules depend on the shared types in `src/types.ts`, not on each other's internals, and decisions are pure functions tested next to the code. See `CLAUDE.md` for the full conventions.
