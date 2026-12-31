// Medición local reproducible: dos seeders en esta máquina. No representa internet.
// Uso: node scripts/bench.mjs [MB]   (compara ver por HTTP, descargar y WebTorrent sin nada encima)
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebTorrent from 'webtorrent';
import { Engine } from '../src/engine.js';
import { createBridge } from '../src/bridge.js';

const MB = Number(process.argv[2] ?? 200);
const mode = process.argv[3];
const modes = { ver: 'ver por HTTP (motor)', descargar: 'descargar un archivo (motor)', base: 'descargar (WebTorrent solo)' };
if (!mode) {
  console.log(`${MB} MB, 2 seeders, ${os.cpus().length} CPU, todo en esta máquina`);
  for (const m of Object.keys(modes)) spawnSync(process.execPath, [fileURLToPath(import.meta.url), String(MB), m], { stdio: 'inherit' });
  process.exit(0);
}

const offline = { dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, tracker: false };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
const file = path.join(root, 'video.mp4');
fs.writeFileSync(file, crypto.randomBytes(MB * 1024 * 1024));
const seeders = [new WebTorrent(offline), new WebTorrent(offline)];
const first = await new Promise((r) => seeders[0].seed(file, { announceList: [] }, r));
await new Promise((r) => seeders[1].add(first.torrentFile, { path: root }, r));
const connect = async (torrent) => {
  if (!torrent.infoHash) await once(torrent, 'infoHash');
  for (const s of seeders) torrent.addPeer(`127.0.0.1:${s.torrentPort}`);
};

let engine, firstByte;
const start = performance.now();
if (mode === 'base') {
  const torrent = new WebTorrent(offline).add(first.torrentFile, { path: path.join(root, 'solo') });
  const done = once(torrent, 'done');
  await connect(torrent);
  await done;
} else {
  engine = new Engine({ dir: path.join(root, 'motor'), client: offline });
  const session = await engine.add(Buffer.from(first.torrentFile));
  await connect(session.torrent);
  await engine.ready(session.id);
  if (mode === 'descargar') {
    const done = once(session.torrent, 'done');
    await engine.select(session.id, 0);
    await done;
  } else {
    const server = createBridge(engine, { token: 'x'.repeat(32) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const api = `http://127.0.0.1:${server.address().port}/v1`;
    const { url } = await (await fetch(`${api}/sessions/${session.id}/stream`, { method: 'POST', headers: { Authorization: `Bearer ${'x'.repeat(32)}`, 'Content-Type': 'application/json' }, body: '{"file":0}' })).json();
    for await (const chunk of (await fetch(url)).body) firstByte ??= performance.now() - start;
  }
}
const total = (performance.now() - start) / 1000;
console.log(`${modes[mode]}: ${(MB / total).toFixed(0)} MB/s (${total.toFixed(1)} s)${firstByte ? `, primer byte ${Math.round(firstByte)} ms` : ''}, RAM máx. ${Math.round(process.resourceUsage().maxRSS / 1024)} MB con los seeders`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);
