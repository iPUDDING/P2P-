// Interoperabilidad con libtorrent. Uso: PYTHON=python3 node scripts/interop.mjs <lt.py>
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Engine } from '../src/engine.js';

const script = path.resolve(process.argv[2]), python = process.env.PYTHON ?? 'python3';
const offline = { dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, tracker: false };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'interop-'));
const original = path.join(root, 'video.mp4');
fs.writeFileSync(original, crypto.randomBytes(20 * 1024 * 1024));
const run = (...args) => spawn(python, ['-I', script, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
const line = async (child) => String((await once(child.stdout, 'data'))[0]).trim();

// 1. libtorrent comparte, el motor descarga (con los metadatos pedidos por magnet).
const torrentPath = path.join(root, 'v.torrent');
const seeder = run('seed', original, torrentPath);
const port = await line(seeder);
const { default: parseTorrent } = await import('parse-torrent');
const { infoHash } = await parseTorrent(fs.readFileSync(torrentPath));
const engine = new Engine({ dir: path.join(root, 'motor'), client: offline });
const session = await engine.add(infoHash);
session.torrent.once('infoHash', () => session.torrent.addPeer(`127.0.0.1:${port}`));
session.torrent.addPeer(`127.0.0.1:${port}`);
let t0 = Date.now();
await engine.ready(session.id, 20000);
await engine.select(session.id, 0);
while (engine.files(session.id)[0].progress < 1) await new Promise((r) => setTimeout(r, 50));
const copy = path.join(root, 'motor', session.id, 'video.mp4');
await new Promise((r) => setTimeout(r, 300));
console.log(`libtorrent → motor: ${sha(copy) === sha(original) ? 'idéntico' : 'DISTINTO'} en ${Date.now() - t0} ms`);
seeder.kill();

// 2. El motor comparte, libtorrent descarga.
const dest = path.join(root, 'lt');
fs.mkdirSync(dest);
t0 = Date.now();
const getter = run('get', torrentPath, dest, String(engine.client.torrentPort));
const result = await line(getter);
console.log(`motor → libtorrent: ${result === 'OK' && sha(path.join(dest, 'video.mp4')) === sha(original) ? 'idéntico' : result} en ${Date.now() - t0} ms`);
getter.kill();
await engine.close();
process.exit(0);
