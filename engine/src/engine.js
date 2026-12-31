// Sesiones torrent sobre WebTorrent: metadatos, archivos, prioridades, persistencia y límites.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import WebTorrent from 'webtorrent';
import parseTorrent from 'parse-torrent';
import { plan, contiguousBytes, bufferState, DEFAULT_BITRATE } from './planner.js';

const MEDIA = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.mov': 'video/quicktime', '.ts': 'video/mp2t', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.srt': 'application/x-subrip', '.vtt': 'text/vtt' };
export const contentType = (name) => MEDIA[path.extname(name).toLowerCase()] ?? 'application/octet-stream';

/** Bytes verificados de un archivo. (file.progress de WebTorrent cuenta mal el borde de pieza.) */
function verifiedBytes(torrent, file) {
  let total = 0;
  const size = torrent.pieceLength;
  for (let i = Math.floor(file.offset / size); i * size < file.offset + file.length; i++) {
    if (torrent.bitfield.get(i)) total += Math.min((i + 1) * size, file.offset + file.length) - Math.max(i * size, file.offset);
  }
  return total;
}

export class EngineError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (message) => new EngineError(400, 'bad_request', message);
const INFOHASH = /^[0-9a-f]{40}$/;

export class Engine extends EventEmitter {
  /**
   * @param {object} o dir (obligatorio), share (subir a otros), uploadLimit (bytes/s, -1 sin límite),
   * maxConns, trackers (se agregan a cada torrent), client (opciones extra de WebTorrent)
   */
  constructor({ dir, share = true, uploadLimit = -1, maxConns = 55, trackers = [], client = {} }) {
    super();
    this.dir = path.resolve(dir);
    this.stateDir = path.join(this.dir, '.estado');
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this.share = share;
    this.trackers = trackers;
    // uploadLimit frena TODO lo saliente (también los pedidos): 0 trabaría la descarga.
    this.client = new WebTorrent({ maxConns, uploadLimit: uploadLimit > 0 ? uploadLimit : -1, ...client });
    this.client.on('error', (error) => this.emit('warning', error));
    this.sessions = new Map();
    this.timer = setInterval(() => this.sessions.forEach((s) => this.#replan(s)), 500);
    this.timer.unref();
  }

  async restore() {
    let saved = [];
    try {
      saved = JSON.parse(await fsp.readFile(path.join(this.stateDir, 'sessions.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') this.emit('warning', error);
    }
    for (const item of saved) {
      try {
        const torrentFile = await fsp.readFile(this.#torrentPath(item.id)).catch(() => null);
        await this.add(torrentFile ?? item.source, { ...item, restoring: true });
      } catch (error) {
        this.emit('warning', error);
      }
    }
  }

  /** source: enlace magnet, infohash (40 hex) o contenido de un .torrent (Buffer). */
  async add(source, { trackers = [], paused = false, selected = [], restoring = false } = {}) {
    if (typeof source === 'string') {
      source = source.trim();
      if (INFOHASH.test(source.toLowerCase())) source = `magnet:?xt=urn:btih:${source.toLowerCase()}`;
      if (!/^magnet:\?/i.test(source) || source.length > 8192) throw bad('Se espera un enlace magnet o un infohash');
    } else if (!Buffer.isBuffer(source)) throw bad('Fuente no válida');
    let parsed;
    try {
      parsed = await parseTorrent(source);
    } catch {
      throw bad('El magnet o el archivo .torrent no es válido (BitTorrent v2 puro no está soportado)');
    }
    const id = parsed?.infoHash;
    if (!id || !INFOHASH.test(id)) throw bad('No tiene un infohash de BitTorrent v1');
    if (this.sessions.has(id)) return this.sessions.get(id);
    const session = {
      id, source: Buffer.isBuffer(source) ? null : source, trackers, paused, name: parsed.name ?? id,
      selected: new Set(selected), torrent: null, applied: [], readers: new Set(), position: new Map(),
      bitrate: new Map(), buffer: 'initializing', error: null, torrentFile: Buffer.isBuffer(source) ? source : null,
    };
    this.sessions.set(id, session);
    if (session.torrentFile) await fsp.writeFile(this.#torrentPath(id), session.torrentFile);
    if (!paused) this.#start(session);
    if (!restoring) await this.#save();
    return session;
  }

  #torrentPath(id) {
    return path.join(this.stateDir, `${id}.torrent`);
  }

  #start(session) {
    const folder = path.join(this.dir, session.id);
    const torrent = this.client.add(session.torrentFile ?? session.source, {
      path: folder, deselect: true, announce: [...this.trackers, ...session.trackers],
    });
    session.torrent = torrent;
    session.applied = [];
    session.error = null;
    if (!this.share) {
      torrent.on('wire', (wire) => {
        wire.choke();
        wire.unchoke = () => {}; // nunca se habilita a la otra punta a pedirnos datos
      });
    }
    torrent.on('error', (error) => {
      session.error = error.message;
      session.buffer = 'error';
    });
    torrent.on('warning', (error) => this.emit('warning', error));
    torrent.on('ready', () => {
      session.name = torrent.name;
      session.torrentFile = Buffer.from(torrent.torrentFile);
      fsp.writeFile(this.#torrentPath(session.id), session.torrentFile).catch((e) => this.emit('warning', e));
      this.#replan(session);
      this.emit('ready', session);
    });
  }

  async #stop(session, destroyStore = false) {
    const { torrent } = session;
    session.torrent = null;
    session.readers.forEach((reader) => reader.close());
    session.readers.clear();
    if (torrent && !torrent.destroyed) {
      await new Promise((resolve) => torrent.destroy({ destroyStore }, resolve));
    }
  }

  get(id) {
    const session = this.sessions.get(id);
    if (!session) throw new EngineError(404, 'not_found', 'No existe esa sesión');
    return session;
  }

  /** Espera los metadatos (un magnet tarda hasta encontrar peers). */
  async ready(id, timeoutMs = 60000) {
    const session = this.get(id);
    if (!session.torrent) throw new EngineError(409, 'paused', 'La sesión está en pausa');
    if (session.torrent.ready) return session;
    await new Promise((resolve, reject) => {
      const done = (s) => {
        if (s !== session) return;
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new EngineError(504, 'no_metadata', 'No se consiguieron los metadatos: no hay fuentes disponibles'));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.off('ready', done);
      };
      this.on('ready', done);
    });
    return session;
  }

  file(session, index) {
    const file = session.torrent?.ready ? session.torrent.files[index] : undefined;
    if (!file || !Number.isInteger(index)) throw new EngineError(404, 'no_file', 'No existe ese archivo');
    return file;
  }

  files(id) {
    const session = this.get(id);
    if (!session.torrent?.ready) return [];
    const { torrent } = session;
    return torrent.files.map((file, index) => {
      const first = Math.floor(file.offset / torrent.pieceLength);
      const last = Math.floor((file.offset + Math.max(file.length, 1) - 1) / torrent.pieceLength);
      // Disponibilidad: parte de las piezas que ya tenemos o que algún peer conectado ofrece.
      let available = 0;
      for (let i = first; i <= last; i++) {
        if (torrent.bitfield.get(i) || torrent.wires.some((w) => w.peerPieces.get(i))) available++;
      }
      return {
        index, name: file.name, path: file.path.replaceAll('\\', '/'), size: file.length,
        type: contentType(file.name), media: /^(video|audio)\//.test(contentType(file.name)),
        selected: session.selected.has(index), progress: file.length ? verifiedBytes(torrent, file) / file.length : 1,
        availability: available / (last - first + 1),
      };
    });
  }

  /** Marca un archivo para descargarlo (completo). Los demás no se bajan. */
  async select(id, index, on = true) {
    const session = this.get(id);
    this.file(session, index);
    if (on) session.selected.add(index);
    else session.selected.delete(index);
    await this.#checkSpace(session);
    this.#replan(session);
    await this.#save();
  }

  async #checkSpace(session) {
    const needed = [...session.selected].reduce((sum, i) => {
      const file = session.torrent.files[i];
      return sum + file.length - verifiedBytes(session.torrent, file);
    }, 0);
    const { bavail, bsize } = await fsp.statfs(this.dir);
    if (needed > bavail * bsize) {
      session.selected.clear();
      throw new EngineError(507, 'no_space', 'No hay espacio suficiente en el disco');
    }
  }

  /** Un lector (petición HTTP) avisa por dónde va, para priorizar alrededor. */
  reader(session, index, start, close) {
    const reader = { index, position: start, close };
    session.readers.add(reader);
    session.position.set(index, start);
    this.#replan(session);
    return {
      advance: (bytes) => {
        reader.position += bytes;
        session.position.set(index, reader.position);
      },
      done: () => {
        session.readers.delete(reader);
        this.#replan(session);
      },
    };
  }

  /** Salto del reproductor, en segundos o en bytes. */
  seek(id, index, { byte, seconds }) {
    const session = this.get(id);
    const file = this.file(session, index);
    const target = byte ?? (Number.isFinite(seconds) ? seconds * (session.bitrate.get(index) ?? DEFAULT_BITRATE) : NaN);
    if (!Number.isFinite(target) || target < 0) throw bad('Indicá "byte" o "seconds"');
    session.position.set(index, Math.min(Math.floor(target), Math.max(0, file.length - 1)));
    this.#replan(session);
  }

  setMedia(id, index, { bitrate, duration }) {
    const session = this.get(id);
    const file = this.file(session, index);
    const value = bitrate ? bitrate / 8 : duration ? file.length / duration : null;
    if (value && Number.isFinite(value) && value > 0) session.bitrate.set(index, value);
  }

  // Rehace las prioridades. Usa las selecciones "de stream" de WebTorrent porque son las
  // únicas que no se fusionan entre sí (API interna: la versión está fijada).
  #replan(session) {
    const { torrent } = session;
    if (!torrent?.ready || torrent.destroyed) return;
    const wanted = new Map();
    for (const index of session.selected) wanted.set(index, []);
    for (const [index, position] of session.position) wanted.set(index, [position]);
    for (const reader of session.readers) {
      const list = wanted.get(reader.index);
      if (!list.includes(reader.position)) list.push(reader.position);
    }
    const next = [];
    for (const [index, positions] of wanted) {
      const file = torrent.files[index];
      next.push(...plan({
        fileOffset: file.offset, fileLength: file.length, pieceLength: torrent.pieceLength, positions,
        bitrate: session.bitrate.get(index), speed: torrent.downloadSpeed,
      }));
    }
    const key = (s) => `${s.from}-${s.to}-${s.priority}`;
    if (next.map(key).join() !== session.applied.map(key).join()) {
      for (const s of session.applied) torrent._deselect(s.from, s.to, true);
      for (const s of next) torrent._select(s.from, s.to, s.priority, null, true);
      session.applied = next;
    }
    // Lo urgente en orden; el resto, las piezas más raras primero (lo decide la prioridad).
    torrent.strategy = 'rarest';
  }

  bufferOf(session) {
    const { torrent } = session;
    if (session.error) return { state: 'error', error: session.error };
    if (!torrent?.ready || !session.position.size) return { state: session.buffer = 'initializing' };
    const [index, position] = [...session.position].at(-1);
    const file = torrent.files[index];
    const bitrate = session.bitrate.get(index) ?? DEFAULT_BITRATE;
    const bytes = contiguousBytes({
      fileOffset: file.offset, fileLength: file.length, pieceLength: torrent.pieceLength, position,
      has: (i) => torrent.bitfield.get(i),
    });
    const seconds = bytes / bitrate;
    session.buffer = bufferState({
      seconds, remainingSeconds: (file.length - position) / bitrate, peers: torrent.numPeers,
      complete: verifiedBytes(torrent, file) === file.length, previous: session.buffer,
    });
    return { state: session.buffer, file: index, position, bytes, seconds, bitrateEstimated: !session.bitrate.has(index) };
  }

  status(id) {
    const session = this.get(id);
    const t = session.torrent;
    return {
      id, name: session.name, state: session.error ? 'error' : session.paused ? 'paused' : !t?.ready ? 'metadata' : t.done ? 'complete' : 'active',
      size: t?.length ?? null, pieceLength: t?.pieceLength ?? null, downloaded: t?.ready ? t.downloaded : 0,
      uploaded: t?.uploaded ?? 0, downloadSpeed: t?.downloadSpeed ?? 0, uploadSpeed: t?.uploadSpeed ?? 0,
      peers: t?.numPeers ?? 0, sharing: this.share, buffer: this.bufferOf(session),
    };
  }

  list() {
    return [...this.sessions.keys()].map((id) => this.status(id));
  }

  peers(id) {
    const t = this.get(id).torrent;
    return (t?.wires ?? []).map((w) => ({
      address: w.remoteAddress ? `${w.remoteAddress}:${w.remotePort}` : null, type: w.type,
      downloadSpeed: w.downloadSpeed(), uploadSpeed: w.uploadSpeed(), pendingRequests: w.requests.length,
      choked: w.peerChoking, pieces: t.ready ? t.pieces.reduce((n, _, i) => n + (w.peerPieces.get(i) ? 1 : 0), 0) : 0,
    }));
  }

  async pause(id) {
    const session = this.get(id);
    if (session.paused) return;
    session.paused = true;
    await this.#stop(session);
    await this.#save();
  }

  async resume(id) {
    const session = this.get(id);
    if (!session.paused) return;
    session.paused = false;
    this.#start(session);
    await this.#save();
  }

  async remove(id, { deleteData = false } = {}) {
    const session = this.get(id);
    this.sessions.delete(id);
    await this.#stop(session);
    await fsp.rm(this.#torrentPath(id), { force: true });
    // Solo la carpeta de este infohash, dentro de la carpeta de descargas.
    if (deleteData && INFOHASH.test(id)) await fsp.rm(path.join(this.dir, id), { recursive: true, force: true });
    await this.#save();
  }

  #save() {
    const data = JSON.stringify([...this.sessions.values()].map((s) => ({
      id: s.id, source: s.source, trackers: s.trackers, paused: s.paused, selected: [...s.selected],
    })));
    this.saving = (this.saving ?? Promise.resolve()).then(async () => {
      const file = path.join(this.stateDir, 'sessions.json');
      const temp = `${file}.${crypto.randomBytes(4).toString('hex')}`;
      await fsp.writeFile(temp, data, { mode: 0o600 });
      await fsp.rename(temp, file);
    }).catch((error) => this.emit('warning', error));
    return this.saving;
  }

  async close() {
    clearInterval(this.timer);
    await this.#save();
    this.sessions.forEach((s) => s.readers.forEach((r) => r.close()));
    await new Promise((resolve) => this.client.destroy(() => resolve()));
  }
}
