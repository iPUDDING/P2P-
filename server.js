#!/usr/bin/env node
// Servidor de P2P Share: entrega la página y presenta a los dos navegadores.
// Nunca ve archivos, mensajes ni claves: eso viaja directo entre los navegadores.
//
// Opciones:  --https  (HTTPS con certificado propio, para tu red local)
//            --open   (abrir el navegador al arrancar)
// Variables: PORT, HOST, ICE_SERVERS, TRUST_PROXY=1 (detrás de un proxy)
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { createSelfSignedCert } from './server/certificate.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const ROOM_RE = /^[a-z0-9-]{4,80}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

export function parseIceServers(text) {
  if (!text) return DEFAULT_ICE;
  const example = '[{"urls":"stun:stun.l.google.com:19302"}]';
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    throw new Error(`ICE_SERVERS no es un JSON válido. Ejemplo: ${example}`);
  }
  const valid = Array.isArray(list) && list.every((s) => typeof s?.urls === 'string' || Array.isArray(s?.urls));
  if (!valid) throw new Error(`ICE_SERVERS debe ser una lista de objetos con "urls". Ejemplo: ${example}`);
  return list;
}

export function lanAddresses(interfaces = os.networkInterfaces()) {
  // El QR usa la primera: van antes las redes de casa y al final los adaptadores
  // virtuales (VirtualBox, VMware, Hyper-V, WSL, Docker), a los que el celular no llega.
  const virtual = /virtualbox|vmware|vethernet|hyper-v|wsl|docker|^veth|^br-|^virbr|^vbox|^vmnet/i;
  const rank = ({ name, address }) =>
    (virtual.test(name) || address.startsWith('192.168.56.') ? 10 : 0) +
    (address.startsWith('192.168.') ? 0 : address.startsWith('10.') ? 1 : 2);
  return Object.entries(interfaces)
    .flatMap(([name, list]) => list.map((entry) => ({ name, ...entry })))
    .filter((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
    .sort((a, b) => rank(a) - rank(b))
    .map((i) => i.address);
}

/** Ruta dentro de public/ para una URL, o null si es inválida o intenta salirse. */
export function resolveFile(root, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const file = path.join(root, decoded === '/' ? '/index.html' : decoded);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return file;
}

function securityHeaders(req) {
  const host = req.headers.host ?? '';
  const sockets = /^([\w.-]+|\[[0-9a-f:]+\])(:\d+)?$/i.test(host) ? ` ws://${host} wss://${host}` : '';
  return {
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      `connect-src 'self'${sockets}`,
      "worker-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cache-Control': 'no-cache',
  };
}

export function createApp({
  iceServers = DEFAULT_ICE,
  tls = null,
  trustProxy = false,
  joinsPerMinute = 30,
  heartbeatMs = 25000,
} = {}) {
  const rooms = new Map(); // código → Map(id de pestaña → socket), máximo 2
  const joins = new Map(); // ip → { count, reset }

  function serve(req, res) {
    const reply = (status, type, body) => {
      res.writeHead(status, { ...securityHeaders(req), 'Content-Type': type });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const text = 'text/plain; charset=utf-8';
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405, text, 'Método no permitido');
    const urlPath = req.url.split('?')[0];
    if (urlPath === '/health') return reply(200, text, 'ok');
    if (urlPath === '/config.json') {
      const lanUrls = tls ? lanAddresses().map((ip) => `https://${ip}:${server.address().port}`) : [];
      return reply(200, MIME['.json'], JSON.stringify({ version: VERSION, iceServers, lanUrls }));
    }
    const file = resolveFile(PUBLIC_DIR, urlPath);
    if (!file) return reply(400, text, 'Pedido inválido');
    fs.readFile(file, (error, data) => {
      if (error) reply(404, text, 'No encontrado');
      else reply(200, MIME[path.extname(file)] ?? 'application/octet-stream', data);
    });
  }

  const handler = (req, res) => {
    try {
      serve(req, res);
    } catch (error) {
      console.error('Error al atender un pedido:', error.message);
      res.destroy();
    }
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  const wss = new WebSocketServer({ server, path: '/signal', maxPayload: 64 * 1024 });
  wss.on('error', () => {}); // los errores de arranque se atienden en listen()

  const send = (ws, message) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };
  const refuse = (ws, code, message) => {
    send(ws, { type: 'error', code, message });
    ws.close(1008, code);
  };

  function leave(ws) {
    const members = rooms.get(ws.room);
    if (members?.get(ws.clientId) === ws) {
      members.delete(ws.clientId);
      if (!members.size) rooms.delete(ws.room);
      for (const other of members.values()) send(other, { type: 'peer-left', peer: ws.clientId });
    }
    ws.room = null;
  }

  function allowJoin(ip) {
    const now = Date.now();
    let entry = joins.get(ip);
    if (!entry || now > entry.reset) joins.set(ip, (entry = { count: 0, reset: now + 60000 }));
    entry.count += 1;
    return entry.count <= joinsPerMinute;
  }

  function join(ws, { room, id }) {
    if (typeof room !== 'string' || !ROOM_RE.test(room) || typeof id !== 'string' || !ID_RE.test(id)) {
      return refuse(ws, 'bad-room', 'Código de sala inválido');
    }
    if (!allowJoin(ws.ip)) return refuse(ws, 'rate-limited', 'Demasiados intentos. Esperá un minuto.');
    leave(ws); // una conexión solo puede estar en una sala
    let members = rooms.get(room);
    // La misma pestaña volvió antes de que notáramos que su conexión anterior murió.
    const ghost = members?.get(id);
    if (ghost) {
      members.delete(id);
      ghost.room = null;
      ghost.terminate();
    }
    if (members && members.size >= 2) return refuse(ws, 'room-full', 'Sala llena');
    if (!members) rooms.set(room, (members = new Map()));
    const [existing] = members.keys();
    members.set(id, ws);
    ws.room = room;
    ws.clientId = id;
    send(ws, { type: 'joined', peer: existing ?? null });
    if (existing) send(members.get(existing), { type: 'peer-joined', peer: id });
    return undefined;
  }

  function relay(ws, data) {
    const members = rooms.get(ws.room);
    if (!members || typeof data !== 'object' || data === null) return;
    for (const [id, other] of members) if (id !== ws.clientId) send(other, { type: 'signal', from: ws.clientId, data });
  }

  wss.on('connection', (ws, req) => {
    const forwarded = req.headers['cf-connecting-ip'] ?? req.headers['x-forwarded-for']?.split(',').pop().trim();
    ws.ip = (trustProxy && forwarded) || req.socket.remoteAddress || '';
    ws.room = null;
    ws.alive = true;
    ws.on('pong', () => {
      ws.alive = true;
    });
    ws.on('error', () => {});
    ws.on('close', () => leave(ws));
    ws.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message?.type === 'join') join(ws, message);
      else if (message?.type === 'signal') relay(ws, message.data);
      else if (message?.type === 'leave') leave(ws);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
    for (const [ip, entry] of joins) if (Date.now() > entry.reset) joins.delete(ip);
  }, heartbeatMs);
  heartbeat.unref();

  return {
    server,
    rooms,
    listen: (port, host) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address().port);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        clearInterval(heartbeat);
        for (const ws of wss.clients) ws.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Reutiliza el certificado guardado mientras siga vigente y cubra las direcciones actuales. */
export function loadCertificate(directory, hosts) {
  const certFile = path.join(directory, 'cert.pem');
  const keyFile = path.join(directory, 'key.pem');
  try {
    const cert = fs.readFileSync(certFile, 'utf8');
    const key = fs.readFileSync(keyFile, 'utf8');
    const parsed = new crypto.X509Certificate(cert);
    const current = Date.parse(parsed.validTo) > Date.now() + 24 * 3600 * 1000;
    if (current && hosts.every((h) => (net.isIP(h) ? parsed.checkIP(h) : parsed.checkHost(h)))) return { cert, key };
  } catch {
    // no hay certificado o no sirve: se crea otro
  }
  const fresh = createSelfSignedCert(hosts);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(certFile, fresh.cert);
  fs.writeFileSync(keyFile, fresh.key, { mode: 0o600 });
  return fresh;
}

export function openBrowser(url) {
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(command, args, { stdio: 'ignore', detached: true })
    .on('error', () => console.log(`Abrí esta dirección en tu navegador: ${url}`))
    .unref();
}

async function main() {
  const flags = new Set(process.argv.slice(2));
  const port = Number(process.env.PORT ?? 3000);
  const useHttps = flags.has('--https') || process.env.HTTPS === '1';
  const lan = lanAddresses();
  let app;
  let actualPort;
  try {
    app = createApp({
      iceServers: parseIceServers(process.env.ICE_SERVERS),
      tls: useHttps ? loadCertificate(path.join(ROOT, '.cert'), ['localhost', '127.0.0.1', ...lan]) : null,
      trustProxy: process.env.TRUST_PROXY === '1',
    });
    actualPort = await app.listen(port, process.env.HOST || '0.0.0.0');
  } catch (error) {
    console.error(
      error.code === 'EADDRINUSE'
        ? `El puerto ${port} ya está en uso. ¿Quedó otra ventana de P2P Share abierta?`
        : `No se pudo arrancar: ${error.message}`,
    );
    process.exit(1);
  }
  const scheme = useHttps ? 'https' : 'http';
  const local = `${scheme}://localhost:${actualPort}`;
  console.log(`\n  P2P Share ${VERSION} listo\n`);
  console.log(`  En esta computadora:  ${local}`);
  if (useHttps) {
    for (const ip of lan) console.log(`  En tu red (wifi):     https://${ip}:${actualPort}`);
    console.log('\n  El navegador va a avisar que el certificado es propio: elegí');
    console.log('  "Configuración avanzada" y "Continuar". En iPhone puede no funcionar:');
    console.log('  ahí usá el modo internet (npm run share).');
  } else {
    console.log('\n  Para usarlo desde el celular u otra computadora: npm run share');
    console.log('  (o el archivo "compartir-por-internet").');
  }
  console.log('\n  Para cerrar: Ctrl+C\n');
  if (flags.has('--open')) openBrowser(local);
}

// Arranca solo si se ejecutó este archivo (no cuando lo importan). Se comparan las
// rutas reales: si la carpeta está detrás de un enlace del sistema, sin esto el
// programa terminaba sin hacer ni decir nada.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    const real = (file) => fs.realpathSync(path.resolve(file));
    const entry = real(process.argv[1]);
    const self = real(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
  } catch {
    return false;
  }
}

if (isEntryPoint()) main();
