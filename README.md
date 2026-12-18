# chuckdl

A Discord bot that downloads videos with yt-dlp and posts them in a form Discord plays inline.
It runs on a Windows PC with an NVIDIA GPU, which it uses for the encoding it cannot avoid.
Written in Deno with discordeno.

```
/dl url:<video url> [as: link | file | gif]
```

| Mode   | What you get                                                                                                                                       |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `link` | The video is stored in a Cloudflare R2 bucket and the bot replies with a direct mp4 link that Discord plays inline. Default once R2 is configured. |
| `file` | The video is uploaded to Discord as an attachment. Default while R2 is not configured.                                                             |
| `gif`  | A silent, looping animation (animated AVIF) uploaded as an attachment.                                                                             |

The bot is built to be fast, and the fastest encode is none. It downloads the best rendition the site has in H.264 or H.265 (resolution first, then frame rate; on YouTube that means up to 1080p) and only repackages it as an mp4 that starts playing before it has finished loading. AAC and Opus audio are kept as they are too. Ten minutes of 1080p from YouTube take about 11 seconds, nearly all of it the download.

A video is encoded only when one of these is true:

- The site has it in neither codec. Then a rendition of at most 720p is downloaded, since it will be encoded anyway.
- It is not 8-bit 4:2:0 (10-bit HDR phone footage, for example), which not every player handles.
- The download is over 475 MB. Discord plays a link through its own media proxy, and the proxy refuses big files: a 479 MB file plays, a 564 MB file does not.

An encode is made for speed, not looks: at most 720p (the cap is on the shorter side, so portrait video is at most 720 wide), at a low bitrate, decoded and encoded on the GPU. Ten minutes of 720p60 take about 18 seconds; 4K is the slow case, at about 7 times real time. Its codec is the one `VIDEO_CODEC` names: H.265 by default, because it is smaller and saves to iPhone Photos, or `h264`. `VIDEO_CODEC` changes nothing about a video that is kept as it is. Whether every Discord client plays H.265 inline is one of the experiments under "How to test".

With the optional page server you can also paste `https://<link host>/<LINK_KEY>/<video url>` into any chat, even one the bot is not in, and Discord embeds the video.

## Quick start (upload only)

1. Install the tools: `deno task setup`. It installs yt-dlp, ffmpeg and cloudflared with winget. Open a new terminal afterwards so they are on `PATH`. Deno itself must already be installed.
2. Create the bot in the [Discord Developer Portal](https://discord.com/developers/applications): **New Application**, then on the **Bot** page reset and copy the token. No privileged gateway intents are needed; leave them off.
3. Create `.env` from the template and set `DISCORD_TOKEN`:
   ```powershell
   copy .env.example .env
   ```
4. Start it: `deno task start`. The bot registers `/dl` on startup.
5. Keep the bot private. On the **Bot** page, turn **Public Bot** off. The bot has no list of who may use it: anyone who can install it gets your GPU, your R2 bucket and, with `BROWSER_PROFILE` set, downloads made with your browser's logins. With Public Bot off, only you can install it. Everyone in a server you add it to can still use `/dl` there, so add it only to servers you trust with that. (If Discord refuses to turn Public Bot off, set **Install Link** to **None** on the **Installation** page first, then use the URL from **OAuth2** > **URL Generator** to install.)
6. Install the app. On the **Installation** page, enable **Guild Install** (scopes `applications.commands` and `bot`) and, if you want `/dl` everywhere, **User Install** (scope `applications.commands`). Open the install link it shows.

Never run a second copy (`deno task dev`, a worktree) with the same token while the live bot is up. Both would answer the same commands.

## Link sharing setup

Link sharing has two parts. Only the first is required.

| Part                             | What it gives you                                                   | Needs                                                   |
| -------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------- |
| R2 bucket (steps 1 to 4, then 7) | `/dl` replies with a link that plays inline                         | A Cloudflare account. A domain is optional: see step 2. |
| Page server (steps 5 and 6)      | Pasting `https://dl.example.com/<LINK_KEY>/<video url>` in any chat | A domain on Cloudflare and a Cloudflare Tunnel          |

This guide uses `example.com`:

| Hostname         | Serves                                        | How                                          |
| ---------------- | --------------------------------------------- | -------------------------------------------- |
| `v.example.com`  | The mp4 files                                 | R2 bucket custom domain                      |
| `dl.example.com` | The small link pages and redirects (optional) | Cloudflare Tunnel to `http://127.0.0.1:8787` |

Video bytes only ever come from R2. Cloudflare's terms do not allow serving video through the CDN or a tunnel; R2 is the intended place for it.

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

The unit is days, not minutes; R2 removes expired objects within about a day after they expire. Once a file is gone, everything Discord already shows for it stops playing: old `/dl` replies, and embeds made from `dl.example.com` links too, because both point straight at the mp4 on `v.example.com`. What a `dl.example.com` link adds is that it can be brought back: open it or paste it again and the video is downloaded and stored again (the bot remembers for up to an hour that a file was there, so right after a deletion give it that long). Pick more days if that bothers you; storage is cheap.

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

### 5. Create the tunnel (page server only)

Skip steps 5 and 6 if you only want `/dl` links.

`cloudflared/config.example.yml` has the commands and the config. In an administrator PowerShell in the repo folder:

1. Log in and pick your domain: `cloudflared tunnel login`. This writes `cert.pem` to `%USERPROFILE%\.cloudflared`.
2. Create the tunnel: `cloudflared tunnel create chuckdl`. Note the tunnel id it prints; it also writes `<tunnel-id>.json` next to `cert.pem`.
3. Point the hostname at it: `cloudflared tunnel route dns chuckdl dl.example.com`.
4. The Windows service runs as SYSTEM and reads its files from the system profile. Copy them there:
   ```powershell
   $svc = 'C:\Windows\System32\config\systemprofile\.cloudflared'
   mkdir $svc
   copy $HOME\.cloudflared\cert.pem $svc\
   copy $HOME\.cloudflared\<tunnel-id>.json $svc\
   copy cloudflared\config.example.yml $svc\config.yml
   ```
5. Edit `$svc\config.yml`: put the tunnel id in both places and your link hostname in the ingress rule. Check it: `cloudflared tunnel --config $svc\config.yml ingress validate`.
6. Install the service: `cloudflared service install`.
7. In Registry Editor, open `HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Services\Cloudflared` and set `ImagePath` to (use the path from `(Get-Command cloudflared).Source`):
   ```
   "C:\path\to\cloudflared.exe" --config=C:\Windows\System32\config\systemprofile\.cloudflared\config.yml tunnel run
   ```
8. Start it: `sc.exe start cloudflared`. After any config change: `sc.exe stop cloudflared`, then `sc.exe start cloudflared`.

The service starts at boot on its own; it does not depend on the bot.

Alternative: create the tunnel in the dashboard instead (**Networking** > **Tunnels** > **Create a tunnel**, Windows). It shows a `cloudflared service install <token>` command to run, and you add `dl.example.com` → `http://127.0.0.1:8787` as a published application route. No config file or registry edit, but the routes then live in the dashboard, not in this repo.

### 6. Keep the link host open to Discord (page server only)

Discord's crawler cannot log in or solve a challenge. For `dl.example.com`:

- No Cloudflare Access application covers it. The secret `LINK_KEY` in the path is the only gate.
- Nothing challenges bots: no **Under Attack** mode, no WAF rule or rate limit that issues a challenge, and **Bot Fight Mode** off for the zone (it cannot be skipped per hostname).
- URL normalization: with the normalization type set to **Cloudflare**, `//` is merged into `/`, which turns `https://` in the path into `https:/`. The server accepts that form, so the defaults work. If links fail, check **Rules** > **Settings** > **URL Normalization** and keep **Normalize URLs to origin** off.

### 7. Turn it on

Fill in `VIDEO_ORIGIN` (`https://v.example.com`) and the four `R2_*` values in `.env`, then restart the bot. Those five go together: if only some are set, the bot refuses to start and names the missing ones.

For the page server, also set `LINK_KEY`. Generate one with:

```powershell
deno eval "console.log(crypto.randomUUID().replaceAll('-', ''))"
```

## Using links

```
https://dl.example.com/<LINK_KEY>/<video url>
https://dl.example.com/<LINK_KEY>/https://www.youtube.com/watch?v=abc
```

- Paste the video URL as is, query string included. A collapsed `https:/`, a fully percent-encoded URL, or a URL without `https://` all work.
- Discord caches a preview for about 30 minutes. To make it fetch again, add the reserved parameter `_`: `?_=2`, or `&_=2` if the URL already has a query. The server strips it.
- Discord's crawler gets a page of Open Graph tags whose `og:video` points at the mp4 on `https://v.example.com`. The server waits up to about 5 s for the video, since Discord gives the whole preview about 10 s.
- A browser is redirected (302) to the mp4 once it is ready. Until then it gets a "processing" page (status 503) that refreshes itself.
- Files are named `<extractor>-<id>-<codec>.mp4`, for example `youtube-dQw4w9WgXcQ-h265.mp4`. A video already in the bucket is not downloaded again. The codec in the name is the configured `VIDEO_CODEC`, not necessarily what is in the file (a video kept as the site had it may be H.264 under an `h265` name): the name has to be known before anything is downloaded. Changing `VIDEO_CODEC` therefore never serves files made before the change.

## Run at startup on Windows

The existing scheduled task keeps working: it runs `deno upgrade` and then `deno run server` in the repo folder, and `server` is an alias of `start`.

To create one from scratch in Task Scheduler (**Create Task**, not Create Basic Task):

| Tab      | Setting                                                                                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| General  | **Run whether user is logged on or not**, as your own user, so it starts before anyone logs on.                                                                |
| Triggers | **At startup**, plus **At log on** and a daily trigger if you like (a second start while it runs is ignored with the default "Do not start a new instance").   |
| Actions  | Program: full path of `deno.exe` (`(Get-Command deno).Source`). Arguments: `task server`. Start in: the repo folder.                                           |
| Settings | Turn on **If the task fails, restart every** 1 minute, up to a few times. Turn off **Stop the task if it runs longer than**, or it kills the bot after 3 days. |

cloudflared runs as its own Windows service and needs no task.

The bot updates yt-dlp itself (`yt-dlp -U`) at startup and once a day. Deno packages are updated by hand: `deno task update`, then `deno task check` and `deno task test`.

What the bot does so it can be left alone:

- If Discord cannot be reached at startup (the PC often boots before its network is up), it keeps trying for about half an hour. After that, or at once when Discord refuses the token, it exits with code 1.
- Anything that stops it is written to the log first: a bad configuration, a failed start, an uncaught exception. The log is `chuckdl.log` in the repo folder unless `LOG_FILE` says otherwise; once it passes about 5 MB it is moved to `chuckdl.log.1`, replacing the one before.
- Every external step has a deadline, so a stuck download cannot hold a video forever: 2 minutes for a yt-dlp probe, 30 for a download, 30 for an encode, 15 for an upload to R2.
- Two downloads run at a time; the rest wait their turn.
- At startup it removes `chuckdl_*` temp directories left by an earlier run that was killed mid-download.

## How to test

| Command                                                  | What it checks                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `deno task check`                                        | Format, lint, type-check                                                       |
| `deno task test`                                         | Unit tests. Offline, no GPU.                                                   |
| `E2E_URL=<video url> deno test -A src/media_e2e_test.ts` | The real pipeline: yt-dlp download, ffmpeg/NVENC encode, output codec and size |

In PowerShell, set the variable first:

```powershell
$env:E2E_URL = 'https://www.youtube.com/watch?v=abc'; deno test -A src/media_e2e_test.ts
```

Against a running bot, imitate Discord's crawler and a browser (`curl.exe`, not the PowerShell alias):

```powershell
$u = 'http://127.0.0.1:8787/<LINK_KEY>/https://www.youtube.com/watch?v=abc'
curl.exe -i -A 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' $u   # 200, og: tags
curl.exe -i $u   # 503 processing page, then 302 to the mp4 once it is ready
```

Then repeat against `https://dl.example.com/...` to test the tunnel.

Manual experiments in Discord:

| Question                                                                                                            | How to run it                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does the embed appear when the video is not ready within the 10 s budget, given that width and height are declared? | Paste a link to a long video (20+ minutes) that is not in the bucket yet. Note whether the embed shows, and whether it plays once the bot logs the upload. Re-post with `?_=2` if it did not.                                                                                                                                                                                                     |
| H.265 vs H.264: plays on Discord desktop, iOS and Android, and saves to iPhone Photos?                              | Use a video the bot has to encode, or both runs produce the same H.264 file: one that downloads as more than 475 MB (about 25 minutes of 1080p from YouTube) does it. Share it with the default (`h265`), restart with `VIDEO_CODEC=h264`, share it again (each is stored as its own file). On each client: does it play inline? On iPhone: long-press, save, check it lands in Photos and plays. |
| Does an encoded video still fit?                                                                                    | Nothing holds the result of an encode under 475 MB: at its ceiling of 2 Mbit/s that is about half an hour of video. Share something longer, check the stored size in the R2 dashboard and whether Discord plays it. (As an attachment, Discord itself refuses a file over the chat's upload limit, and the bot then says so.)                                                                     |

## How it is put together

| Module           | Role                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| `main.ts`        | Wiring: reads env, builds everything, starts the bot and the link server |
| `src/config.ts`  | Environment variables to a typed `Config`                                |
| `src/log.ts`     | Console and file logger                                                  |
| `src/process.ts` | Run a program without a shell, with a deadline; scoped temp directories  |
| `src/narrow.ts`  | Narrowing untrusted values: JSON fields, http(s) URLs                    |
| `src/format.ts`  | Time units; sizes, durations and error messages as text                  |
| `src/limit.ts`   | Concurrency limit: so many tasks at once, the rest wait                  |
| `src/ytdlp.ts`   | yt-dlp: probe, download, self-update                                     |
| `src/ffmpeg.ts`  | ffprobe, encode planning, ffmpeg argument lists                          |
| `src/media.ts`   | The download-then-encode pipeline                                        |
| `src/memo.ts`    | Single-flight cache that de-duplicates concurrent work                   |
| `src/r2.ts`      | R2 storage over the S3 API                                               |
| `src/share.ts`   | Probe and publish, with caching                                          |
| `src/pages.ts`   | Open Graph, processing and error HTML                                    |
| `src/http.ts`    | The link server's request handler                                        |
| `src/bot.ts`     | The `/dl` command                                                        |
| `src/types.ts`   | Shared domain types                                                      |

The code is functional, in the style of discordeno: no classes, and each stateful piece is a `createX(deps)` factory that returns a readonly record of functions. Modules depend on the shared types in `src/types.ts`, not on each other's internals, and decisions are pure functions tested next to the code. See `CLAUDE.md` for the full conventions.
