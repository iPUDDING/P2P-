// Enjambre real en esta máquina: tracker y seeders locales, sin salir a internet.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebTorrent from 'webtorrent';
import { Server as Tracker } from 'bittorrent-tracker';
import DHT from 'bittorrent-dht';
import bencode from 'bencode';
import { Engine } from '../src/engine.js';
import { createBridge, parseRange } from '../src/bridge.js';
import { plan, contiguousBytes, bufferState } from '../src/planner.js';

const TOKEN = 'token-de-prueba-123456';
const offline = { dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, webSeeds: false };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'motor-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 20000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('tiempo agotado');
    await sleep(50);
  }
};
const seed = (client, input, opts) => new Promise((resolve) => client.seed(input, opts, resolve));
const destroy = (client) => new Promise((resolve) => client.destroy(resolve));

const video = crypto.randomBytes(6 * 1024 * 1024);
const extra = crypto.randomBytes(1024 * 1024);
let tracker, announce, seeders, meta;

before(async () => {
  tracker = new Tracker({ udp: false, ws: false, stats: false });
  tracker.listen(0, '127.0.0.1');
  await once(tracker, 'listening');
  announce = [`http://127.0.0.1:${tracker.http.address().port}/announce`];
  const source = path.join(tmp(), 'Película de prueba');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'video.mp4'), video);
  fs.writeFileSync(path.join(source, 'extra.bin'), extra);
  seeders = [new WebTorrent(offline), new WebTorrent(offline)];
  meta = await seed(seeders[0], source, { announce, pieceLength: 65536 });
  await new Promise((r) => seeders[1].add(meta.torrentFile, { path: path.dirname(source) }, r));
});

after(async () => {
  await Promise.all(seeders.map(destroy));
  await new Promise((r) => tracker.close(r));
});

async function setup(options = {}) {
  const dir = options.dir ?? tmp();
  const engine = new Engine({ dir, client: offline, ...options });
  const server = createBridge(engine, { token: TOKEN, stallMs: 1500 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const api = async (method, route, body) => {
    const res = await fetch(`${url}/v1${route}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const close = async () => {
    server.closeAllConnections();
    server.close();
    await engine.close();
  };
  return { engine, server, url, api, dir, close };
}
const videoIndex = async (api, id) => (await api('GET', `/sessions/${id}/files`)).body.files.find((f) => f.name === 'video.mp4').index;
const read = async (url, range) => {
  const res = await fetch(url, { headers: range ? { Range: range } : {} });
  return { status: res.status, headers: res.headers, data: Buffer.from(await res.arrayBuffer()) };
};

test('magnet: metadatos, dos seeders y video por rangos idéntico al original', async () => {
  const t = await setup();
  try {
    const added = await t.api('POST', '/sessions', { magnet: meta.magnetURI });
    assert.equal(added.status, 201);
    const id = added.body.id;
    const n = await videoIndex(t.api, id);
    const { url } = (await t.api('POST', `/sessions/${id}/stream`, { file: n, duration: 60 })).body;
    const tail = await read(url, 'bytes=-1000');
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get('content-range'), `bytes ${video.length - 1000}-${video.length - 1}/${video.length}`);
    assert.deepEqual(tail.data, video.subarray(-1000));
    const [middle, start] = await Promise.all([read(url, 'bytes=3000000-3999999'), read(url, 'bytes=0-99999')]);
    assert.deepEqual(middle.data, video.subarray(3000000, 4000000));
    assert.deepEqual(start.data, video.subarray(0, 100000));
    const all = await read(url);
    assert.equal(all.status, 200);
    assert.equal(all.headers.get('content-type'), 'video/mp4');
    assert.equal(sha(all.data), sha(video));
    assert.equal((await t.api('GET', `/sessions/${id}/peers`)).body.peers.length, 2);
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.headers.get('content-length'), String(video.length));
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    assert.equal((await read(url, `bytes=${video.length}-`)).status, 416);
    // El otro archivo no se pidió: como mucho llegan las piezas compartidas en el borde.
    const other = (await t.api('GET', `/sessions/${id}/files`)).body.files.find((f) => f.name === 'extra.bin');
    assert.ok(other.progress < 0.2, `extra.bin no debería bajarse (${other.progress})`);
    assert.equal((await t.api('GET', `/sessions/${id}/buffer`)).body.state, 'stable');
  } finally {
    await t.close();
  }
});

test('con la red lenta, un salto al final se atiende antes de bajar el resto', async () => {
  const slow = new WebTorrent({ ...offline, uploadLimit: 1024 * 1024, tracker: false });
  const file = path.join(tmp(), 'largo.mp4');
  const data = crypto.randomBytes(12 * 1024 * 1024);
  fs.writeFileSync(file, data);
  const source = await seed(slow, file, { announceList: [], pieceLength: 65536 });
  const t = await setup();
  try {
    const session = await t.engine.add(source.torrentFile && Buffer.from(source.torrentFile));
    session.torrent.addPeer(`127.0.0.1:${slow.torrentPort}`);
    await t.engine.ready(session.id);
    const { url } = (await t.api('POST', `/sessions/${session.id}/stream`, { file: 0, duration: 100 })).body;
    const started = Date.now();
    const jump = await read(url, 'bytes=10000000-10199999');
    assert.deepEqual(jump.data, data.subarray(10000000, 10200000));
    assert.ok(Date.now() - started < 5000, `tardó ${Date.now() - started} ms`);
    assert.ok(t.engine.status(session.id).downloaded < data.length / 2);
  } finally {
    await t.close();
    await destroy(slow);
  }
});

test('pausa, reanudación, reinicio del motor y borrado', async () => {
  const dir = tmp();
  let t = await setup({ dir });
  const id = (await t.api('POST', '/sessions', { torrent: Buffer.from(meta.torrentFile).toString('base64') })).body.id;
  const n = await videoIndex(t.api, id);
  await t.api('POST', `/sessions/${id}/download`, { file: n });
  await until(async () => (await t.api('GET', `/sessions/${id}/files`)).body.files[n].progress === 1);
  assert.equal((await t.api('POST', `/sessions/${id}/pause`)).body.state, 'paused');
  assert.equal(t.engine.client.torrents.length, 0);
  await t.close();

  t = await setup({ dir });
  try {
    await t.engine.restore();
    assert.equal((await t.api('GET', `/sessions/${id}`)).body.state, 'paused');
    await t.api('POST', `/sessions/${id}/resume`);
    const files = (await t.api('GET', `/sessions/${id}/files`)).body.files; // espera la verificación
    assert.equal(files[n].progress, 1);
    assert.equal(files[n].selected, true);
    assert.equal((await t.api('DELETE', `/sessions/${id}?data=true`)).status, 204);
    assert.equal(fs.existsSync(path.join(dir, id)), false);
    assert.equal((await t.api('GET', `/sessions/${id}`)).status, 404);
  } finally {
    await t.close();
  }
});

test('con compartir desactivado no se entrega nada a otros', async () => {
  const t = await setup({ share: false });
  const other = new WebTorrent({ ...offline, tracker: false }); // solo puede pedirle al motor
  try {
    const id = (await t.api('POST', '/sessions', { magnet: meta.magnetURI })).body.id;
    const n = await videoIndex(t.api, id);
    await t.api('POST', `/sessions/${id}/download`, { file: n });
    await until(async () => (await t.api('GET', `/sessions/${id}/files`)).body.files[n].progress === 1);
    const leech = other.add(meta.torrentFile, { path: tmp(), announce: [] });
    leech.on('infoHash', () => leech.addPeer(`127.0.0.1:${t.engine.client.torrentPort}`));
    await sleep(2000);
    assert.equal(leech.numPeers, 1);
    assert.equal(leech.downloaded, 0);
  } finally {
    await destroy(other);
    await t.close();
  }
});

test('sin fuentes: la petición se corta y no entrega datos inventados', async () => {
  const t = await setup();
  try {
    const alone = new WebTorrent(offline);
    const file = path.join(tmp(), 'solo.mp4');
    fs.writeFileSync(file, extra);
    const source = await seed(alone, file, { announceList: [] });
    const torrentFile = Buffer.from(source.torrentFile);
    await destroy(alone);
    const session = await t.engine.add(torrentFile);
    await t.engine.ready(session.id);
    const { url } = (await t.api('POST', `/sessions/${session.id}/stream`, { file: 0 })).body;
    assert.equal(t.engine.status(session.id).buffer.state, 'no_sources');
    await assert.rejects(read(url));
  } finally {
    await t.close();
  }
});

test('sin tracker: encuentra al seeder por DHT', async () => {
  const boot = new DHT({ bootstrap: false });
  boot.listen(0, '127.0.0.1');
  await once(boot, 'listening');
  const dht = { bootstrap: [`127.0.0.1:${boot.address().port}`] };
  const other = new WebTorrent({ ...offline, dht, tracker: false });
  const data = crypto.randomBytes(300000);
  const file = path.join(tmp(), 'dht.mp4');
  fs.writeFileSync(file, data);
  const source = await seed(other, file, { announceList: [] });
  const t = await setup({ client: { ...offline, dht, tracker: false } });
  try {
    await sleep(500);
    const id = (await t.api('POST', '/sessions', { infoHash: source.infoHash })).body.id;
    const { url } = (await t.api('POST', `/sessions/${id}/stream`, { file: 0 })).body;
    assert.equal(sha((await read(url)).data), sha(data));
  } finally {
    await t.close();
    await destroy(other);
    boot.destroy();
  }
});

test('el acceso está protegido', async () => {
  const t = await setup();
  try {
    assert.equal((await fetch(`${t.url}/v1/sessions`)).status, 401);
    assert.equal((await fetch(`${t.url}/v1/sessions`, { headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'https://ajena.example' } })).status, 403);
    assert.equal((await fetch(`${t.url}/v1/stream/${'a'.repeat(40)}/0?token=nada`)).status, 401);
    const rebinding = await new Promise((resolve) => http.get(`${t.url}/v1/status`, { headers: { Host: 'ajena.example', Authorization: `Bearer ${TOKEN}` } }, (res) => resolve(res.statusCode)));
    assert.equal(rebinding, 403);
    for (const source of ['http://example.com/x.torrent', '/etc/passwd', 'magnet:?dn=sin-hash']) {
      assert.equal((await t.api('POST', '/sessions', { magnet: source })).status, 400, source);
    }
  } finally {
    await t.close();
  }
});

test('rangos, plan y estados del búfer', () => {
  assert.deepEqual(parseRange('bytes=10-', 100), { start: 10, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=0-500', 100), { start: 0, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), false);
  assert.equal(parseRange('bytes=0-1,5-6', 100), null);
  const selections = plan({ fileOffset: 0, fileLength: 100 * 1000, pieceLength: 1000, positions: [50000], bitrate: 1000, speed: 0 });
  assert.deepEqual(selections[0], { from: 0, to: 99, priority: 0 });
  assert.equal(selections[1].from, 50);
  assert.equal(selections[1].priority, 100);
  assert.equal(selections.at(-1).to, 99);
  assert.equal(contiguousBytes({ fileOffset: 500, fileLength: 5000, pieceLength: 1000, position: 0, has: (i) => i < 2 }), 1500);
  const base = { remainingSeconds: 100, peers: 2, complete: false };
  assert.equal(bufferState({ ...base, seconds: 1, previous: 'initializing' }), 'preparing');
  assert.equal(bufferState({ ...base, seconds: 1, previous: 'stable' }), 'low');
  assert.equal(bufferState({ ...base, seconds: 8, previous: 'low' }), 'recovering');
  assert.equal(bufferState({ ...base, seconds: 1, peers: 0, previous: 'ready' }), 'no_sources');
});

test('la urgencia sigue a lo que se está mirando y la falta de espacio no borra lo elegido', async () => {
  const t = await setup({ client: { ...offline, tracker: false } }); // sin peers: solo se miran las prioridades
  try {
    const session = await t.engine.add(Buffer.from(meta.torrentFile));
    const id = session.id;
    await t.engine.ready(id);
    const files = t.engine.files(id);
    const v = files.find((f) => f.name === 'video.mp4').index;
    const x = files.find((f) => f.name === 'extra.bin').index;
    const piece = (index, byte) => Math.floor((session.torrent.files[index].offset + byte) / session.torrent.pieceLength);
    const inside = (s, index) => s.from >= piece(index, 0) && s.to <= piece(index, session.torrent.files[index].length - 1);
    const urgent = () => session.applied.filter((s) => s.priority > 0);

    const first = t.engine.reader(session, x, 0, () => {});
    first.done();
    const second = t.engine.reader(session, v, 4 * 1024 * 1024, () => {});
    assert.equal(Math.min(...urgent().map((s) => s.from)), piece(v, 4 * 1024 * 1024));
    assert.ok(urgent().every((s) => inside(s, v)), 'el archivo que se dejó de mirar ya no urge');
    assert.ok([v, x].every((i) => session.applied.some((s) => s.priority === 0 && inside(s, i))), "los dos archivos siguen bajando de fondo");
    second.done();

    t.engine.seek(id, v, { byte: 1024 * 1024 });
    assert.equal(Math.min(...urgent().map((s) => s.from)), piece(v, 1024 * 1024));

    await t.engine.select(id, v);
    t.engine.statfs = async () => ({ bavail: 0, bsize: 4096 });
    const full = await t.api('POST', `/sessions/${id}/download`, { file: x });
    assert.equal(full.status, 507);
    assert.deepEqual([...session.selected], [v]);
    assert.equal((await t.api('POST', `/sessions/${id}/stream`, { file: v })).status, 507);
  } finally {
    await t.close();
  }
});

test('un torrent con nombres maliciosos no puede salirse de la carpeta de descargas', async () => {
  const t = await setup({ client: { ...offline, tracker: false } });
  try {
    const cases = [
      { name: 'x', files: [['..', '..', 'malo']] },
      { name: 'x', files: [['..\\..\\malo']] },
      { name: '..', files: [['..', 'malo']] },
      { name: '../../malo' },
      { name: '/etc/malo' },
    ];
    for (const { name, files } of cases) {
      const info = { name, 'piece length': 16384, pieces: crypto.randomBytes(20) };
      if (files) info.files = files.map((p) => ({ length: 5, path: p }));
      else info.length = 5;
      const { id } = await t.engine.add(Buffer.from(bencode.encode({ info })));
      await t.engine.ready(id);
      const folder = path.join(t.dir, id);
      for (const file of t.engine.get(id).torrent.files) {
        const target = path.resolve(folder, file.path);
        assert.ok(target.startsWith(folder + path.sep), `${JSON.stringify(name)} ${JSON.stringify(files)} → ${target}`);
      }
    }
  } finally {
    await t.close();
  }
});

test('torrents dañados se rechazan y quien espera se entera enseguida', async () => {
  const t = await setup({ client: { ...offline, tracker: false } });
  try {
    const hash = () => crypto.randomBytes(20);
    const broken = [
      { 'piece length': -16384, pieces: hash(), length: 5 },
      { 'piece length': 2 ** 40, pieces: hash(), length: 5 },
      { 'piece length': 16384, pieces: crypto.randomBytes(7), length: 5 },
      { 'piece length': 16384, pieces: hash(), length: 1e15 },
      { 'piece length': 16384, pieces: hash(), length: -5 },
    ];
    for (const info of broken) {
      await assert.rejects(t.engine.add(Buffer.from(bencode.encode({ info: { name: 'x', ...info } }))), { status: 400 });
    }
    // Lo mismo cuando los metadatos llegan de un peer (magnet).
    const info = { name: 'x', 'piece length': 16384, pieces: hash(), length: 1e15 };
    const bytes = Buffer.from(bencode.encode({ info }));
    const bad = await t.engine.add('c'.repeat(40));
    const waiting = assert.rejects(t.engine.ready(bad.id), { code: 'bad_torrent' });
    await bad.torrent._onMetadata(bytes);
    await waiting;
    assert.equal(t.engine.status(bad.id).state, 'error');
    // Al pausar o borrar, los que esperan no quedan colgados.
    const slow = await t.engine.add('d'.repeat(40));
    const paused = assert.rejects(t.engine.ready(slow.id), { code: 'paused' });
    await t.engine.pause(slow.id);
    await paused;
    await t.engine.resume(slow.id);
    const removed = Array.from({ length: 15 }, () => assert.rejects(t.engine.ready(slow.id), { code: 'not_found' }));
    await t.engine.remove(slow.id);
    await Promise.all(removed);
  } finally {
    await t.close();
  }
});
