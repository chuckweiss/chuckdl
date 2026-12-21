/**
 * The real aria2c against a tracker and a seeder on this machine, so what is downloaded never
 * comes from anywhere else. (For a magnet link aria2c also asks the DHT, as it always does.)
 *
 * Skipped unless `E2E_TORRENT` is set, so `deno test` needs neither aria2c nor free ports:
 *
 *   E2E_TORRENT=1 deno test -A src/torrent_e2e_test.ts
 */

import { assertEquals, assertRejects } from '@std/assert';
import { basename, join } from '@std/path';
import { withTempDir } from './process.ts';
import { createTorrents, parseTorrent } from './torrent.ts';
import { encodeBencode, type FixtureFile, torrentFile } from './torrent_fixture.ts';

const ignore = !Deno.env.get('E2E_TORRENT');

const LOOPBACK = '127.0.0.1';

/** A port nothing is listening on, found by asking for any and letting it go. */
const freePort = (): number => {
  const listener = Deno.listen({ hostname: LOOPBACK, port: 0 });
  const { port } = listener.addr;
  listener.close();
  return port;
};

/** Bytes no two calls agree on, so a download can only match what it was a download of. */
const noise = (bytes: number): Uint8Array => {
  const data = new Uint8Array(bytes);
  for (let at = 0; at < bytes; at += 65_536) crypto.getRandomValues(data.subarray(at, at + 65_536));
  return data;
};

const CLIP = { path: 'clip.mp4', data: noise(700_000) };
const EPISODES = [
  { path: 'Show/Show.S01E01.mkv', data: noise(400_000) },
  { path: 'Show/Show.S01E02.mkv', data: noise(410_000) },
  { path: 'notes.txt', data: noise(2_000) },
] as const satisfies readonly FixtureFile[];

Deno.test({
  name: 'torrents: one video out of a torrent that aria2c really shares and really downloads',
  ignore,
  fn: (t) =>
    withTempDir(async (root) => {
      const seedPort = freePort();
      const served = new Map<string, Uint8Array>();

      // A tracker with one answer for everyone: the seeder. And the torrent files, as a site
      // would serve them.
      const server = Deno.serve({ hostname: LOOPBACK, port: 0, onListen: () => {} }, (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === '/announce') {
          const peers = new Uint8Array([127, 0, 0, 1, seedPort >> 8, seedPort & 0xff]);
          return new Response(encodeBencode({ interval: 5, peers }).slice());
        }
        const file = served.get(pathname);
        return file ? new Response(file.slice()) : new Response('Not found', { status: 404 });
      });
      const origin = `http://${LOOPBACK}:${server.addr.port}`;

      // Private, so aria2c asks nobody about them but the tracker above.
      const shared = { announce: `${origin}/announce`, isPrivate: true };
      const clip = await torrentFile({ name: CLIP.path, single: CLIP, ...shared });
      const season = await torrentFile({ name: 'Season', files: EPISODES, ...shared });
      served.set('/clip.torrent', clip);
      served.set('/season.torrent', season);

      const seedDir = join(root, 'seed');
      await Deno.mkdir(join(seedDir, 'Season', 'Show'), { recursive: true });
      await Deno.writeFile(join(seedDir, CLIP.path), CLIP.data);
      for (const { path, data } of EPISODES) {
        await Deno.writeFile(join(seedDir, 'Season', ...path.split('/')), data);
      }
      await Deno.writeFile(join(root, 'clip.torrent'), clip);
      await Deno.writeFile(join(root, 'season.torrent'), season);

      const seeder = new Deno.Command('aria2c', {
        args: [
          ...['--no-conf', '--enable-dht=false', '--summary-interval=0'],
          ...['--show-console-readout=false', '--console-log-level=warn'],
          // Finds the files whole, and then shares them for as long as it runs.
          ...['--check-integrity=true', '--seed-ratio=0.0'],
          ...[`--listen-port=${seedPort}`, `--dir=${seedDir}`],
          ...[join(root, 'clip.torrent'), join(root, 'season.torrent')],
        ],
        stdin: 'null',
        stdout: 'null',
        stderr: 'null',
      }).spawn();

      const torrents = createTorrents({ trackers: [] });
      const fetched = (
        url: string,
        file?: string,
      ): Promise<Readonly<{ name: string; data: Uint8Array }>> =>
        withTempDir(async (dir) => {
          const info = await torrents.probe(url, file);
          const path = await torrents.download(info, join(dir, 'source'));
          return { name: basename(path), data: await Deno.readFile(path) };
        });

      try {
        await t.step('a torrent of one file, from a link to its .torrent', async () => {
          const info = await torrents.probe(`${origin}/clip.torrent`);
          const { infoHash } = await parseTorrent(clip);
          assertEquals(info, {
            url: `${origin}/clip.torrent`,
            extractor: 'torrent',
            id: `${infoHash}-1`,
            title: 'clip',
          });

          const { name, data } = await fetched(`${origin}/clip.torrent`);
          assertEquals(name, `torrent-${infoHash.slice(0, 12)}-1.mp4`);
          assertEquals(data, CLIP.data);
        });

        await t.step(
          'a season is listed, and one episode of it is fetched when picked',
          async () => {
            await assertRejects(
              () => torrents.probe(`${origin}/season.torrent`),
              Error,
              'This torrent holds 2 videos.',
            );
            const { name, data } = await fetched(`${origin}/season.torrent`, '2');
            assertEquals(name.slice(-6), '-2.mkv');
            assertEquals(data, EPISODES[1].data);
          },
        );

        await t.step('a magnet link: the list of files comes from whoever shares it', async () => {
          const { infoHash } = await parseTorrent(season);
          const magnet = `magnet:?xt=urn:btih:${infoHash}&tr=${
            encodeURIComponent(`${origin}/announce`)
          }`;
          assertEquals((await torrents.probe(magnet, 'e01')).title, 'Show.S01E01');
          assertEquals((await fetched(magnet, 'e01')).data, EPISODES[0].data);
        });

        await t.step(
          'tied to an address of this machine, it is fetched from that address',
          async () => {
            // Its own instance, so the torrent file is fetched again, this time from that address.
            const bound = createTorrents({ trackers: [], adapter: LOOPBACK });
            const info = await bound.probe(`${origin}/clip.torrent`);
            await withTempDir(async (dir) => {
              const path = await bound.download(info, join(dir, 'source'));
              assertEquals(await Deno.readFile(path), CLIP.data);
            });
          },
        );

        await t.step('tied to an adapter that is not there, nothing is fetched', async () => {
          const gone = createTorrents({ trackers: [], adapter: 'No Such Adapter' });
          const { infoHash } = await parseTorrent(clip);
          for (const url of [`${origin}/clip.torrent`, `magnet:?xt=urn:btih:${infoHash}`]) {
            await assertRejects(
              () => gone.probe(url),
              Error,
              'the network adapter "No Such Adapter" only, and it is not connected',
            );
          }
        });

        await t.step(
          'a link to something that is no torrent file is refused in words',
          async () => {
            served.set('/page.torrent', new TextEncoder().encode('<!DOCTYPE html><p>Sign in'));
            await assertRejects(
              () => torrents.probe(`${origin}/page.torrent`),
              Error,
              'That is not a torrent file.',
            );
            await assertRejects(
              () => torrents.probe(`${origin}/gone.torrent`),
              Error,
              'the site answered 404',
            );
          },
        );
      } finally {
        seeder.kill();
        await seeder.status;
        await server.shutdown();
      }
    }),
});
