# chuckdl

Discord bot (Deno + discordeno) that downloads videos with yt-dlp, or out of torrents with aria2c, and uploads them as attachments when Discord takes them, or else shares them as links that embed inline in Discord (stored on Cloudflare R2). With a Claude API key it also answers messages that mention it, from the channel before them (Anthropic SDK).

## Commands

- `deno task check`: format check, lint, type-check
- `deno task test`: unit tests (no network, no GPU)
- `deno task start`: run the bot

The bot runs live from the main checkout through a Windows scheduled task. Do changes in a worktree, and never start a second instance with the real `DISCORD_TOKEN`: both would answer the same interactions and overwrite each other's commands.

## Code style: functional, in the spirit of discordeno

- No classes, no `this`, no inheritance, no enums of our own. Plain data and functions.
- Stateful things are built by a `createX(deps): X` factory that returns a readonly record of functions. State lives in the closure. The `X` type is declared before the factory.
- Types first. Every module boundary has an explicit exported `type`. Prefer `Readonly<{...}>`, string-literal unions and discriminated unions. Never `any`; use `unknown` and narrow at the I/O edges (yt-dlp and ffprobe JSON, torrent files, env).
- Dependencies are arguments. No module-level side effects or singletons. Only `main.ts` reads `Deno.env` and wires things together.
- Pure core, thin effectful shell. Decisions (argument lists, encode plans, HTML, URL parsing) are pure functions with table-driven tests; processes and network calls are small wrappers around them.
- `const` arrow functions, `async`/`await`, early returns. Errors are thrown `Error`s with a useful message, caught once at the edge (the interaction handler, the HTTP handler).
- External programs run through `Deno.Command` with argument arrays, never a shell. Secrets come from env only.
- Shared domain types live in `src/types.ts`. Tests sit next to the code as `*_test.ts`.
- Comments say why, not what. Delete code instead of commenting it out.
