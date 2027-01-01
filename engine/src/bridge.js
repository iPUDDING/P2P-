// API local /v1 y entrega de video por rangos. Solo escucha en 127.0.0.1.
import http from 'node:http';
import crypto from 'node:crypto';
import { EngineError, contentType } from './engine.js';
import { addonKey, addonResponse } from './addon.js';

const MAX_BODY = 8 * 1024 * 1024;
const equal = (a, b) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** "bytes=a-b" → {start, end}; null = archivo entero; false = rango imposible (416). */
export function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!match || (!match[1] && !match[2])) return null; // ausente, múltiple o mal escrito: se ignora
  let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!match[1] && Number(match[2]) === 0) return false;
  return start >= size || start > end ? false : { start, end };
}

export function createBridge(engine, { token, origins = [], stallMs = 60000 }) {
  if (!token || token.length < 16) throw new Error('El token tiene que tener al menos 16 caracteres');
  const streamToken = (id, index) => crypto.createHmac('sha256', token).update(`${id}/${index}`).digest('hex').slice(0, 32);
  const secret = addonKey(token);
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      const status = error instanceof EngineError ? error.status : 500;
      if (status === 500) engine.emit('warning', error);
      send(res, status, { error: { code: error.code ?? 'internal', message: status === 500 ? 'Error interno' : error.message } });
    });
  });
  const base = () => `http://127.0.0.1:${server.address().port}`;
  // Termina con el nombre del archivo: así los reproductores reconocen el formato.
  const streamUrl = (id, index, name) => `${base()}/v1/stream/${id}/${index}/${encodeURIComponent(name)}?token=${streamToken(id, index)}`;
  server.addonUrl = () => `${base()}/addon/${secret}/manifest.json`;

  function send(res, status, body) {
    const data = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  }

  async function body(req) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new EngineError(415, 'json_required', 'Se espera Content-Type: application/json');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > MAX_BODY) throw new EngineError(413, 'too_large', 'Pedido demasiado grande');
      chunks.push(chunk);
    }
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (value && typeof value === 'object') return value;
    } catch {}
    throw new EngineError(400, 'bad_json', 'JSON no válido');
  }

  async function handle(req, res) {
    // Contra DNS rebinding: una web ajena no puede usar otro nombre para llegar acá.
    const port = server.address().port;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) throw new EngineError(403, 'bad_host', 'Host no permitido');
    const url = new URL(req.url, base());
    const parts = url.pathname.split('/').filter(Boolean);
    const isStream = parts[0] === 'v1' && parts[1] === 'stream' && (parts.length === 4 || parts.length === 5);
    const isAddon = parts[0] === 'addon';
    const origin = req.headers.origin;
    // El video y el complemento los piden apps con cualquier origen (Stremio); los protege la
    // clave que va en la dirección. El resto de la API, solo los orígenes que se hayan autorizado.
    if (origin) {
      const open = isStream || isAddon;
      if (!open && !origins.includes(origin)) throw new EngineError(403, 'bad_origin', 'Origen no permitido');
      res.setHeader('Access-Control-Allow-Origin', open ? '*' : origin);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': open ? 'GET, HEAD' : 'GET, HEAD, POST, DELETE',
          'Access-Control-Allow-Headers': open ? 'Range' : 'Authorization, Content-Type, Range',
          ...(open && { 'Access-Control-Allow-Private-Network': 'true' }),
        });
        return res.end();
      }
    }

    if (isAddon) {
      if (!['GET', 'HEAD'].includes(req.method)) throw new EngineError(405, 'method', 'Método no permitido');
      if (!equal(parts[1] ?? '', secret)) throw new EngineError(401, 'unauthorized', 'Dirección no válida');
      const answer = addonResponse(engine, secret, parts.slice(2), (id, file) => streamUrl(id, file.index, file.name));
      if (!answer) throw new EngineError(404, 'not_found', 'No existe');
      return send(res, 200, answer);
    }
    if (parts[0] !== 'v1') throw new EngineError(404, 'not_found', 'No existe');

    if (isStream) {
      if (!['GET', 'HEAD'].includes(req.method)) throw new EngineError(405, 'method', 'Método no permitido');
      const [, , id, n] = parts;
      if (!equal(url.searchParams.get('token') ?? '', streamToken(id, Number(n)))) throw new EngineError(401, 'unauthorized', 'Token no válido');
      return stream(req, res, id, Number(n));
    }

    if (!equal(req.headers.authorization ?? '', `Bearer ${token}`)) throw new EngineError(401, 'unauthorized', 'Falta el token');
    const [, resource, id, action] = parts;
    const route = `${req.method} ${[resource, id && ':id', action].filter(Boolean).join('/')}`;
    const index = (value) => {
      if (!Number.isInteger(value) || value < 0) throw new EngineError(400, 'bad_request', '"file" tiene que ser un número de archivo');
      return value;
    };

    switch (route) {
      case 'GET status': return send(res, 200, { api: 1, sessions: engine.sessions.size, sharing: engine.share });
      case 'GET sessions': return send(res, 200, { sessions: engine.list() });
      case 'POST sessions': {
        const b = await body(req);
        const source = b.torrent ? Buffer.from(String(b.torrent), 'base64') : String(b.magnet ?? b.infoHash ?? '');
        const trackers = Array.isArray(b.trackers) ? b.trackers.filter((t) => /^(udp|https?|wss?):\/\//.test(t)).slice(0, 20) : [];
        const session = await engine.add(source, { trackers });
        return send(res, 201, engine.status(session.id));
      }
      case 'GET sessions/:id': return send(res, 200, engine.status(id));
      case 'DELETE sessions/:id':
        await engine.remove(id, { deleteData: url.searchParams.get('data') === 'true' });
        return send(res, 204);
      case 'GET sessions/:id/files': {
        await engine.ready(id);
        return send(res, 200, { files: engine.files(id) });
      }
      case 'GET sessions/:id/peers': return send(res, 200, { peers: engine.peers(id) });
      case 'GET sessions/:id/buffer': return send(res, 200, engine.status(id).buffer);
      case 'POST sessions/:id/stream': {
        const b = await body(req);
        await engine.ready(id);
        const n = index(b.file);
        await engine.checkSpace(engine.get(id), n);
        engine.setMedia(id, n, b);
        engine.seek(id, n, { byte: 0 });
        const { name } = engine.file(engine.get(id), n);
        return send(res, 200, { url: streamUrl(id, n, name) });
      }
      case 'POST sessions/:id/seek': {
        const b = await body(req);
        engine.seek(id, index(b.file), b);
        return send(res, 200, engine.status(id).buffer);
      }
      case 'POST sessions/:id/download': {
        const b = await body(req);
        await engine.ready(id);
        await engine.select(id, index(b.file), b.enabled !== false);
        return send(res, 200, { files: engine.files(id) });
      }
      case 'POST sessions/:id/pause': await engine.pause(id); return send(res, 200, engine.status(id));
      case 'POST sessions/:id/resume': await engine.resume(id); return send(res, 200, engine.status(id));
      default: throw new EngineError(404, 'not_found', 'No existe');
    }
  }

  // Espera lugar para seguir escribiendo, sin dejar oyentes colgados en cada vuelta.
  const drained = (res) => new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });

  async function stream(req, res, id, n) {
    await engine.ready(id);
    await engine.checkSpace(engine.get(id), n);
    const session = await engine.ready(id); // por si se pausó o borró mientras tanto
    if (req.socket.destroyed) return; // el reproductor se fue mientras esperábamos
    const file = engine.file(session, n);
    const range = parseRange(req.headers.range, file.length);
    if (range === false) {
      res.writeHead(416, { 'Content-Range': `bytes */${file.length}`, 'Content-Length': 0 });
      return res.end();
    }
    const { start, end } = range ?? { start: 0, end: file.length - 1 };
    const headers = { 'Content-Type': contentType(file.name), 'Content-Length': file.length ? end - start + 1 : 0, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${file.length}`;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD' || !file.length) return res.end();
    res.flushHeaders();

    const reader = engine.reader(session, n, start, () => res.destroy());
    const source = file.createReadStream({ start, end });
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => res.destroy(), stallMs); // sin fuentes: se corta, nunca se inventan datos
    };
    res.once('close', () => {
      clearTimeout(timer);
      source.destroy();
      reader.done();
    });
    source.on('error', () => res.destroy());
    arm();
    for await (const chunk of source) {
      if (res.destroyed) break;
      clearTimeout(timer); // si el reproductor está en pausa no es falta de fuentes
      if (!res.write(chunk)) await drained(res);
      if (res.destroyed) break;
      reader.advance(chunk.length);
      arm();
    }
    if (!res.destroyed) res.end();
  }

  return server;
}
