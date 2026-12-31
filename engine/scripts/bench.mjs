// Medición local reproducible: dos seeders en esta máquina. No representa internet.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebTorrent from 'webtorrent';
import { Engine } from '../src/engine.js';
import { createBridge } from '../src/bridge.js';

const MB = Number(process.argv[2] ?? 200);
const offline = { dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, tracker: false };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
const file = path.join(root, 'video.mp4');
fs.writeFileSync(file, crypto.randomBytes(MB * 1024 * 1024));
const seeders = [new WebTorrent(offline), new WebTorrent(offline)];
const first = await new Promise((r) => seeders[0].seed(file, { announceList: [] }, r));
await new Promise((r) => seeders[1].add(first.torrentFile, { path: root }, r));
const engine = new Engine({ dir: path.join(root, 'motor'), client: offline });
const server = createBridge(engine, { token: 'x'.repeat(32) });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}/v1`;
const start = performance.now();
const session = await engine.add(Buffer.from(first.torrentFile));
for (const s of seeders) session.torrent.addPeer(`127.0.0.1:${s.torrentPort}`);
const { url } = await (await fetch(`${api}/sessions/${session.id}/stream`, { method: 'POST', headers: { Authorization: `Bearer ${'x'.repeat(32)}`, 'Content-Type': 'application/json' }, body: '{"file":0}' })).json();
let bytes = 0, firstByte;
for await (const chunk of (await fetch(url)).body) {
  firstByte ??= performance.now() - start;
  bytes += chunk.length;
}
const total = (performance.now() - start) / 1000;
console.log(`${MB} MB, 2 seeders, ${os.cpus().length} CPU: primer byte ${Math.round(firstByte)} ms, total ${total.toFixed(1)} s, ${(bytes / 1048576 / total).toFixed(0)} MB/s, RAM ${Math.round(process.resourceUsage().maxRSS / 1024)} MB (incluye los seeders)`);
process.exit(0);
