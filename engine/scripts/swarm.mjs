// Un solo origen con la subida limitada y muchos receptores a la vez, todo en esta máquina.
// Uso: node scripts/swarm.mjs [receptores] [MB] [MB/s del origen]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebTorrent from 'webtorrent';
import { Server as Tracker } from 'bittorrent-tracker';
import { Engine } from '../src/engine.js';

const [count = 10, MB = 16, limit = 4] = process.argv.slice(2).map(Number);
const offline = { dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, webSeeds: false };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-'));
const file = path.join(root, 'video.mp4');
const data = crypto.randomBytes(MB * 1024 * 1024);
fs.writeFileSync(file, data);
const expected = crypto.createHash('sha256').update(data).digest('hex');
const tracker = new Tracker({ udp: false, ws: false, stats: false, interval: 2000 });
tracker.listen(0, '127.0.0.1');
await once(tracker, 'listening');
const announce = `http://127.0.0.1:${tracker.http.address().port}/announce`;
const origin = new WebTorrent({ ...offline, uploadLimit: limit * 1024 * 1024, maxConns: 100 });
const seed = await new Promise((r) => origin.seed(file, { announce: [announce] }, r));

const start = performance.now();
const times = [];
let ok = 0;
const engines = [];
const plain = process.env.PLAIN; // comparación: WebTorrent sin el motor
const marks = [];
const all = [];
const clock = setInterval(() => {
  marks.push(`${((performance.now() - start) / 1000).toFixed(0)}s:${Math.round(all.reduce((n, t) => n + t.downloaded, 0) / 1048576)}MB/origen ${Math.round(seed.uploaded / 1048576)}`);
  if (process.env.P2P_DEBUG) process.stderr.write(`${marks.at(-1)} listos ${times.length}\n`);
}, 5000);
await Promise.all(Array.from({ length: count }, async (_, i) => {
  if (plain) {
    const client = new WebTorrent(offline);
    const torrent = client.add(seed.torrentFile, { path: path.join(root, `p${i}`), strategy: plain });
    all.push(torrent);
    await once(torrent, 'done');
    times.push((performance.now() - start) / 1000);
    ok++;
    return;
  }
  const engine = new Engine({ dir: path.join(root, `r${i}`), client: offline, persist: false });
  engines.push(engine);
  const session = await engine.add(Buffer.from(seed.torrentFile));
  await engine.ready(session.id);
  all.push(session.torrent);
  const done = once(session.torrent, 'done');
  await engine.select(session.id, 0);
  await done;
  times.push((performance.now() - start) / 1000);
  const got = fs.readFileSync(path.join(root, `r${i}`, session.id, 'video.mp4'));
  if (crypto.createHash('sha256').update(got).digest('hex') === expected) ok++;
}));
times.sort((a, b) => a - b);
clearInterval(clock);
const delivered = count * MB;
const fromOrigin = seed.uploaded / 1024 / 1024;
console.log(`${count} receptores, ${MB} MB, origen a ${limit} MB/s: ${ok}/${count} copias idénticas; `
  + `mitad listos en ${times[Math.floor(count / 2)].toFixed(1)} s, todos en ${times.at(-1).toFixed(1)} s `
  + `(solo desde el origen serían ${(delivered / limit).toFixed(0)} s); `
  + `el origen subió ${fromOrigin.toFixed(0)} de ${delivered} MB (${Math.round((1 - fromOrigin / delivered) * 100)}% lo pusieron los receptores); `
  + `RAM ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(ok === count ? 0 : 1);
