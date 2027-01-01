// El complemento (Stremio, Nuvio) y las protecciones de red del motor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Engine } from '../src/engine.js'; // primero, como en cli.js: instala la protección de red
import { createBridge } from '../src/bridge.js';
import { safeWebUrl, guardedFetch } from '../src/net-guard.js';
import { fetch as libraryFetch } from 'cross-fetch-ponyfill';
import createTorrent from 'create-torrent';
import WebTorrent from 'webtorrent';
import { Server as Tracker } from 'bittorrent-tracker';

const TOKEN = 'token-de-prueba-123456';
const offline = { dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'complemento-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bridge(engine) {
  const server = createBridge(engine, { token: TOKEN });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    server.closeAllConnections();
    server.close();
    await engine.close();
  };
  return { server, url, close };
}

test('solo se aceptan direcciones web públicas por HTTPS', () => {
  for (const url of ['https://archive.org/video.mp4', 'https://webtorrent.io/torrents/']) assert.equal(safeWebUrl(url), true, url);
  for (const url of [
    'http://archive.org/x', 'https://192.168.1.1/reboot', 'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/',
    'https://[::1]/', 'https://[fe80::1]/', 'https://localhost/', 'https://localhost./', 'https://router/', 'https://nas.local/',
    'https://pc.lan/', 'https://casa.home.arpa/', 'https://usuario:clave@example.com/', 'ftp://example.com/', 'no es una url',
  ]) assert.equal(safeWebUrl(url), false, url);
});

test('una redirección no puede llevar a la red de casa', async () => {
  const visited = [];
  const fake = (responses) => async (url, init) => {
    visited.push(url);
    assert.equal(init.redirect, 'manual');
    const location = responses[url];
    return location ? new Response(null, { status: 302, headers: { location } }) : new Response('ok');
  };
  assert.equal(await (await guardedFetch(fake({ 'https://a.example.com/': 'https://b.example.com/v' }), 'https://a.example.com/', {})).text(), 'ok');
  visited.length = 0;
  await assert.rejects(guardedFetch(fake({ 'https://a.example.com/': 'http://192.168.1.1/reboot' }), 'https://a.example.com/', {}), /no permitida/);
  assert.deepEqual(visited, ['https://a.example.com/']);
});

test('una semilla web que apunta a la propia PC no recibe ningún pedido', async () => {
  let hits = 0;
  const victim = http.createServer((req, res) => {
    hits++;
    res.end('x');
  });
  victim.listen(0, '127.0.0.1');
  await once(victim, 'listening');
  const file = path.join(tmp(), 'video.mp4');
  fs.writeFileSync(file, crypto.randomBytes(200000));
  const torrent = await new Promise((resolve, reject) => createTorrent(file, {
    urlList: [`http://127.0.0.1:${victim.address().port}/video.mp4`], announceList: [],
  }, (error, data) => (error ? reject(error) : resolve(Buffer.from(data)))));
  const engine = new Engine({ dir: tmp(), client: offline, persist: false });
  try {
    const session = await engine.add(torrent);
    await engine.ready(session.id);
    await engine.select(session.id, 0);
    await sleep(1500);
    assert.equal(hits, 0);
  } finally {
    await engine.close();
    victim.close();
  }
});

test('el fetch que usa WebTorrent tiene la protección', async () => {
  await assert.rejects(libraryFetch('http://127.0.0.1:9/x', { headers: { 'user-agent': 'WebTorrent/9' } }), /no permitida/);
});

test('un xs= que apunta a la red de casa se descarta', async () => {
  let hits = 0;
  const victim = http.createServer((req, res) => {
    hits++;
    res.end('x');
  });
  victim.listen(0, '127.0.0.1');
  await once(victim, 'listening');
  const engine = new Engine({ dir: tmp(), client: offline, persist: false });
  try {
    const xs = encodeURIComponent(`http://127.0.0.1:${victim.address().port}/router`);
    const session = await engine.add(`magnet:?xt=urn:btih:${'3'.repeat(40)}&xs=${xs}&dn=ok`);
    assert.equal(session.source.includes('xs='), false);
    assert.match(session.source, /dn=ok/);
    await sleep(800);
    assert.equal(hits, 0);
  } finally {
    await engine.close();
    victim.close();
  }
});

test('un magnet sin trackers usa los de respaldo; uno que ya trae, no', async () => {
  const engine = new Engine({ dir: tmp(), client: offline, persist: false, fallbackTrackers: ['http://127.0.0.1:9/announce'] });
  try {
    const bare = await engine.add(`magnet:?xt=urn:btih:${'1'.repeat(40)}`);
    const own = await engine.add(`magnet:?xt=urn:btih:${'2'.repeat(40)}&tr=${encodeURIComponent('http://127.0.0.1:10/announce')}`);
    assert.deepEqual(bare.trackers, ['http://127.0.0.1:9/announce']);
    assert.deepEqual(own.trackers, []);
  } finally {
    await engine.close();
  }
});

test('complemento: catálogo, fuentes y video, con la clave en la dirección', async () => {
  const tracker = new Tracker({ udp: false, ws: false, stats: false });
  tracker.listen(0, '127.0.0.1');
  await once(tracker, 'listening');
  const announce = [`http://127.0.0.1:${tracker.http.address().port}/announce`];
  const source = path.join(tmp(), 'Mi corto');
  fs.mkdirSync(source);
  const video = crypto.randomBytes(1024 * 1024);
  fs.writeFileSync(path.join(source, 'Mi corto.mp4'), video);
  fs.writeFileSync(path.join(source, 'Mi corto.es.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHola\n');
  const seeder = new WebTorrent(offline);
  const seeded = await new Promise((r) => seeder.seed(source, { announce }, r));
  const engine = new Engine({ dir: tmp(), client: offline, persist: false });
  const { server, url, close } = await bridge(engine);
  const app = 'https://app.strem.io'; // un origen cualquiera, como el de Stremio web
  const get = async (route) => {
    const res = await fetch(route, { headers: { Origin: app } });
    return { status: res.status, cors: res.headers.get('access-control-allow-origin'), body: await res.json() };
  };
  try {
    const session = await engine.add(seeded.magnetURI);
    await engine.ready(session.id);
    const root = server.addonUrl().replace('/manifest.json', '');
    const manifest = await get(server.addonUrl());
    assert.equal(manifest.status, 200);
    assert.equal(manifest.cors, '*');
    assert.deepEqual(manifest.body.idPrefixes, ['p2pshare:']);
    const { metas } = (await get(`${root}/catalog/movie/p2pshare.json`)).body;
    assert.equal(metas.length, 1);
    assert.equal(metas[0].name, 'Mi corto');
    assert.equal(metas[0].id.includes(session.id), false, 'el id no revela el infohash');
    assert.deepEqual((await get(`${root}/catalog/movie/p2pshare/search=nada.json`)).body.metas, []);
    const id = encodeURIComponent(metas[0].id);
    assert.equal((await get(`${root}/meta/movie/${id}.json`)).body.meta.name, 'Mi corto');
    const { streams } = (await get(`${root}/stream/movie/${id}.json`)).body;
    assert.equal(streams.length, 1);
    assert.match(new URL(streams[0].url).pathname, /\.mp4$/);
    assert.equal(streams[0].behaviorHints.notWebReady, false);
    assert.equal(streams[0].subtitles[0].lang, 'es');
    assert.equal((await get(`${root}/subtitles/movie/${id}/videoSize=1.json`)).body.subtitles.length, 1);

    const part = await fetch(streams[0].url, { headers: { Origin: app, Range: 'bytes=1000-5999' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), video.subarray(1000, 6000));

    const preflight = await fetch(streams[0].url, { method: 'OPTIONS', headers: { Origin: app, 'Access-Control-Request-Headers': 'range' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'Range');

    // Sin la clave no hay nada, y el resto de la API sigue cerrado para orígenes ajenos.
    assert.equal((await fetch(`${url}/addon/${'0'.repeat(32)}/manifest.json`)).status, 401);
    assert.equal((await fetch(`${url}/addon/manifest.json`)).status, 401);
    assert.equal((await fetch(`${root}/stream/movie/otra.json`)).status, 200);
    assert.equal((await fetch(`${root}/nada.json`)).status, 404);
    assert.equal((await fetch(`${url}/v1/sessions`, { headers: { Origin: app, Authorization: `Bearer ${TOKEN}` } })).status, 403);
    // Una clave con letras raras responde "no autorizado", no un error interno.
    assert.equal((await fetch(`${url}/v1/sessions`, { headers: { Authorization: `Bearer ${'ñ'.repeat(TOKEN.length)}` } })).status, 401);
  } finally {
    await close();
    await new Promise((r) => seeder.destroy(r));
    await new Promise((r) => tracker.close(r));
  }
});
