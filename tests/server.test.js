import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp, parseIceServers, loadCertificate, resolveFile, lanAddresses } from '../server.js';
import { createSelfSignedCert } from '../server/certificate.js';
import { sleep } from './helpers.js';

let app;
let port;
before(async () => {
  app = createApp({ joinsPerMinute: 1000 });
  port = await app.listen(0, '127.0.0.1');
});
after(() => app.close());

// fetch() normaliza las rutas; http.request las manda tal cual.
function get(rawPath, options = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: rawPath, ...options }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

async function client(target = port, options) {
  const socket = new WebSocket(`ws://127.0.0.1:${target}/signal`, options);
  const inbox = [];
  const waiting = [];
  socket.on('message', (data) => {
    const message = JSON.parse(data);
    if (waiting.length) waiting.shift()(message);
    else inbox.push(message);
  });
  await once(socket, 'open');
  return {
    socket,
    send: (message) => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
    next: () => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise((resolve) => waiting.push(resolve))),
    join(room, id) {
      this.send({ type: 'join', room, id });
      return this.next();
    },
    close: () => socket.terminate(),
  };
}

test('entrega la página con cabeceras de seguridad', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.match(page.headers['content-security-policy'], new RegExp(`ws://127.0.0.1:${port}`));
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.match((await get('/js/app.js')).headers['content-type'], /javascript/);
  assert.match((await get('/vendor/qrcode.mjs')).headers['content-type'], /javascript/);
  assert.equal((await get('/health')).body, 'ok');
  const config = JSON.parse((await get('/config.json')).body);
  assert.ok(config.iceServers[0].urls.startsWith('stun:'));
  assert.equal(config.version, '3.0.0');
});

test('las rutas raras no tiran el servidor ni leen fuera de public/', async () => {
  for (const bad of ['/%', '/%00', '/..%2fpackage.json', '/../../server.js', '/%2e%2e/%2e%2e/etc/passwd', '/js', '/nada', '//etc/passwd']) {
    const response = await get(bad);
    assert.ok([400, 404].includes(response.status), `${bad} → ${response.status}`);
    assert.ok(!response.body.includes('createApp'), bad);
  }
  assert.equal((await get('/', { method: 'POST' })).status, 405);
  assert.equal((await get('/health')).status, 200);
  assert.equal(resolveFile('/srv/public', '/../secreto'), null);
  assert.equal(resolveFile('/srv/public', '/a/b.js'), path.join('/srv/public', 'a/b.js'));
});

test('presenta a dos personas, reenvía señales y avisa cuando una se va', async () => {
  const a = await client();
  const b = await client();
  assert.deepEqual(await a.join('sala-prueba-1', 'aaaaaaaa'), { type: 'joined', peer: null });
  assert.deepEqual(await b.join('sala-prueba-1', 'bbbbbbbb'), { type: 'joined', peer: 'aaaaaaaa' });
  assert.deepEqual(await a.next(), { type: 'peer-joined', peer: 'bbbbbbbb' });
  b.send({ type: 'signal', data: { sid: 1, candidate: 'x' } });
  assert.deepEqual(await a.next(), { type: 'signal', from: 'bbbbbbbb', data: { sid: 1, candidate: 'x' } });

  const c = await client();
  const full = await c.join('sala-prueba-1', 'cccccccc');
  assert.equal(full.code, 'room-full');

  a.send({ type: 'leave' });
  assert.deepEqual(await b.next(), { type: 'peer-left', peer: 'aaaaaaaa' });
  b.close();
  a.close();
  await sleep(30);
  assert.equal(app.rooms.has('sala-prueba-1'), false);
});

test('mensajes basura no rompen nada', async () => {
  const a = await client();
  for (const junk of ['null', '5', '"hola"', '[]', '{', '{"type":"signal","data":null}', '{"type":"join"}']) a.send(junk);
  assert.equal((await a.next()).code, 'bad-room');
  const b = await client();
  b.send('null');
  b.send(Buffer.from([0, 1, 2]));
  assert.equal((await b.join('sala-prueba-2', 'bbbbbbbb')).type, 'joined');
  assert.equal((await get('/health')).status, 200);
  b.close();
});

test('códigos o identificadores inválidos se rechazan', async () => {
  for (const [room, id] of [['AB', 'aaaaaaaa'], ['../x', 'aaaaaaaa'], ['sala-valida', 'x y'], [['sala-valida'], 'aaaaaaaa']]) {
    const a = await client();
    assert.equal((await a.join(room, id)).code, 'bad-room');
    a.close();
  }
});

test('un mensaje gigante corta solo esa conexión', async () => {
  const a = await client();
  a.send(JSON.stringify({ type: 'signal', data: 'x'.repeat(100_000) }));
  const [code] = await once(a.socket, 'close');
  assert.equal(code, 1009);
  assert.equal((await get('/health')).status, 200);
});

test('una conexión que cambia de sala no deja un fantasma', async () => {
  const a = await client();
  await a.join('sala-vieja', 'aaaaaaaa');
  await a.join('sala-nueva', 'aaaaaaaa');
  await a.join('sala-nueva', 'aaaaaaaa');
  const b = await client();
  const c = await client();
  assert.equal((await b.join('sala-vieja', 'bbbbbbbb')).peer, null);
  assert.equal((await c.join('sala-vieja', 'cccccccc')).peer, 'bbbbbbbb');
  const d = await client();
  assert.equal((await d.join('sala-nueva', 'dddddddd')).peer, 'aaaaaaaa');
  for (const each of [a, b, c, d]) each.close();
});

test('la misma pestaña que reconecta reemplaza a su conexión anterior', async () => {
  const a = await client();
  const b = await client();
  await a.join('sala-reconexion', 'aaaaaaaa');
  await b.join('sala-reconexion', 'bbbbbbbb');
  const again = await client();
  assert.deepEqual(await again.join('sala-reconexion', 'bbbbbbbb'), { type: 'joined', peer: 'aaaaaaaa' });
  await a.next(); // peer-joined de la primera vez
  assert.deepEqual(await a.next(), { type: 'peer-joined', peer: 'bbbbbbbb' });
  for (const each of [a, b, again]) each.close();
});

test('limita los intentos de entrar a salas', async () => {
  const limited = createApp({ joinsPerMinute: 3 });
  const limitedPort = await limited.listen(0, '127.0.0.1');
  const answers = [];
  for (let i = 0; i < 4; i++) {
    const a = await client(limitedPort);
    answers.push((await a.join(`sala-${i}-abc`, 'aaaaaaaa')).type);
    a.close();
  }
  assert.deepEqual(answers, ['joined', 'joined', 'joined', 'error']);
  await limited.close();
});

test('una conexión muerta se detecta y se libera el lugar', async () => {
  const quick = createApp({ heartbeatMs: 60 });
  const quickPort = await quick.listen(0, '127.0.0.1');
  const a = await client(quickPort);
  const silent = await client(quickPort, { autoPong: false });
  await a.join('sala-latido', 'aaaaaaaa');
  await silent.join('sala-latido', 'bbbbbbbb');
  await a.next();
  assert.deepEqual(await a.next(), { type: 'peer-left', peer: 'bbbbbbbb' });
  a.close();
  await quick.close();
});

test('ICE_SERVERS mal escrito da un error claro', () => {
  assert.throws(() => parseIceServers('{oops'), /JSON válido/);
  assert.throws(() => parseIceServers('{"urls":"stun:x"}'), /lista/);
  assert.deepEqual(parseIceServers('[{"urls":"stun:x:1"}]'), [{ urls: 'stun:x:1' }]);
});

test('el certificado propio es válido y sirve para HTTPS', async () => {
  const { cert, key } = createSelfSignedCert(['localhost', '127.0.0.1', '192.168.1.50', '::1']);
  const parsed = new crypto.X509Certificate(cert);
  assert.ok(parsed.verify(parsed.publicKey));
  assert.equal(parsed.checkHost('localhost'), 'localhost');
  assert.equal(parsed.checkIP('192.168.1.50'), '192.168.1.50');
  assert.equal(parsed.checkIP('::1'), '::1');
  assert.equal(parsed.checkIP('10.0.0.1'), undefined);

  const secure = createApp({ tls: { cert, key } });
  const securePort = await secure.listen(0, '127.0.0.1');
  const status = await new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port: securePort, path: '/health', ca: cert }, (r) => resolve(r.statusCode)).on('error', reject);
  });
  assert.equal(status, 200);
  await secure.close();
});

test('el certificado se reutiliza y se rehace si cambia la dirección', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-cert-'));
  try {
    const first = loadCertificate(folder, ['localhost', '192.168.1.2']);
    assert.equal(loadCertificate(folder, ['localhost', '192.168.1.2']).cert, first.cert);
    assert.notEqual(loadCertificate(folder, ['localhost', '192.168.1.3']).cert, first.cert);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('el QR usa la red de casa y no un adaptador virtual', () => {
  const v4 = (address) => ({ family: 'IPv4', internal: false, address });
  const interfaces = {
    'VirtualBox Host-Only Network': [v4('192.168.56.1')],
    'vEthernet (WSL)': [v4('172.20.0.1')],
    'Ethernet 3': [v4('169.254.10.2')],
    'Wi-Fi': [v4('192.168.1.34')],
  };
  assert.deepEqual(lanAddresses(interfaces), ['192.168.1.34', '192.168.56.1', '172.20.0.1']);
});
