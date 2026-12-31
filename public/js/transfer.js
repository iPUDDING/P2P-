// Envío y recepción de archivos y mensajes sobre una Session ya verificada.
//
// El administrador sobrevive a las sesiones: si la conexión se corta y vuelve con
// la misma persona, los envíos continúan desde el último bloque recibido.
//
// Bloque de archivo: [id 4 bytes][número 4 bytes][banderas 1 byte][datos]
// Mensajes de control (JSON):
//   quien envía  → offer, end, paused, cancel(by:'sender'), text
//   quien recibe → accept, ack, done, cancel(by:'receiver')
import { toBase64Url, sha256, randomUint32 } from './util.js';
import { KIND_CHUNK, SessionClosedError } from './session.js';
import { crc32 } from './zip.js';

export const MAX_CHUNK = 256 * 1024;
export const MAX_TEXT = 2000;
const FRAME_OVERHEAD = 64;
const CHUNK_HEADER = 9;
const PIPELINE = 6; //                  bloques que se preparan por adelantado
const ACK_EVERY = 1024 * 1024; //       cada cuánto confirma quien recibe
const WINDOW_BYTES = 32 * 1024 * 1024; // máximo enviado y sin confirmar
const MAX_FILES_IN_FLIGHT = 64;
const WRITE_AHEAD = 8 * 1024 * 1024; //  recibido que puede estar esperando al disco
const COMPRESS_BELOW = 12 * 1024 * 1024; // comprimir solo si la red va más lenta que esto (bytes/s)
const COMPRESSED_NAMES =
  /\.(jpe?g|png|gif|webp|heic|heif|avif|mp4|m4v|mov|mkv|webm|avi|mp3|m4a|aac|ogg|oga|opus|flac|zip|gz|tgz|bz2|xz|zst|7z|rar|apk|aab|ipa|jar|docx|xlsx|pptx|odt|ods|odp|epub)$/i;
const FINISHED = new Set(['done', 'cancelled', 'error', 'interrupted']);

export const isFinished = (item) => FINISHED.has(item.state);

/** Tamaño de bloque según el mensaje más grande que admite la conexión. */
export function chunkSizeFor(maxMessageSize) {
  const max = maxMessageSize > 0 ? maxMessageSize : 65536;
  return Math.max(1024, Math.min(MAX_CHUNK, max) - FRAME_OVERHEAD);
}

export async function gzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Descomprime sin dejar que un bloque malicioso ocupe más de "limit" bytes. */
export async function gunzip(bytes, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const out = new Uint8Array(limit);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out.subarray(0, length);
    if (length + value.length > limit) {
      await reader.cancel();
      throw new Error('bloque comprimido demasiado grande');
    }
    out.set(value, length);
    length += value.length;
  }
}

function joinBytes(list) {
  const out = new Uint8Array(list.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of list) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Velocidad real de salida (lo entregado a la red) en los últimos segundos. */
class RateMeter {
  #samples = [];

  add(total, time = performance.now()) {
    this.#samples.push([time, total]);
    while (this.#samples.length > 2 && time - this.#samples[0][0] > 2000) this.#samples.shift();
  }

  get bytesPerSecond() {
    if (this.#samples.length < 2) return null;
    const [startTime, startTotal] = this.#samples[0];
    const [endTime, endTotal] = this.#samples.at(-1);
    return endTime - startTime < 250 ? null : ((endTotal - startTotal) * 1000) / (endTime - startTime);
  }
}

const ignore = () => {};
const storageError = (error) => (error?.name === 'QuotaExceededError' ? 'space' : 'write');

export class TransferManager {
  sends = new Map();
  receives = new Map();
  #store;
  #events;
  #compression;
  #window;
  #link = null;
  #sendsByWire = new Map();
  #receivesByWire = new Map();
  #wakers = new Set();
  #pendingCancels = [];
  #counter = 0;

  /**
   * @param {object} options
   * @param {{create:Function, ensureSpace?:Function}} options.store dónde guardar lo recibido
   * @param {{change?:Function, removed?:Function, text?:Function}} [options.events]
   * @param {'auto'|'always'|'never'} [options.compression]
   */
  constructor({ store, events = {}, compression = 'auto', windowBytes = WINDOW_BYTES }) {
    this.#store = store;
    this.#events = events;
    this.#compression = compression;
    this.#window = Math.max(windowBytes, 2 * ACK_EVERY);
  }

  get online() {
    return this.#link !== null;
  }

  get busy() {
    return [...this.sends.values(), ...this.receives.values()].some((item) => !isFinished(item));
  }

  // ───────────── conexión ─────────────

  /** Llamar cuando la sesión está lista. continuity = es la misma persona que antes. */
  attach(session, { continuity = false, chunkSize = chunkSizeFor(), gzip: peerGzip = true } = {}) {
    this.detach();
    // Solo se comprime si el navegador de este lado sabe comprimir y el otro descomprimir.
    const compresses = peerGzip && typeof CompressionStream === 'function';
    const link = { session, chunkSize, compresses, rate: new RateMeter(), inFlight: new Set(), pumping: false };
    this.#link = link;
    if (continuity) {
      for (const item of this.sends.values()) {
        if (isFinished(item) || !item.offered) continue;
        item.needsResume = true;
        item.state = 'queued';
      }
      for (const message of this.#pendingCancels.splice(0)) this.#reply(link, message);
      for (const item of this.sends.values()) {
        if (!isFinished(item) && item.offered && item.paused) {
          this.#reply(link, { c: 'paused', id: item.wireId, paused: true });
        }
      }
    } else {
      // Otra persona (o una que recargó la página): nada pendiente se le manda solo.
      this.#abandon();
    }
    this.#emitAll();
    this.#pump(link);
  }

  detach() {
    if (!this.#link) return;
    this.#link = null;
    this.#wake();
    this.#emitAll();
  }

  /** La otra persona se fue: lo que quedó a medias ya no se va a completar. */
  interrupt() {
    this.detach();
    this.#abandon();
    this.#emitAll();
  }

  #abandon() {
    this.#pendingCancels.length = 0;
    for (const item of this.sends.values()) if (!isFinished(item)) this.#finish(item, 'interrupted');
    for (const item of this.receives.values()) {
      if (!isFinished(item)) this.#finish(item, 'interrupted');
      item.wireId = null;
    }
    this.#receivesByWire.clear();
  }

  // ───────────── acciones de quien usa la página ─────────────

  /** @param {{file: File|Blob, path?: string}[]} entries */
  addFiles(entries) {
    if (!this.#link) return [];
    const items = entries.map(({ file, path }) => this.#addSend(file, path || file.name));
    this.#pump(this.#link);
    return items;
  }

  pause(key) {
    this.#setPaused(key, true);
  }

  resume(key) {
    this.#setPaused(key, false);
  }

  cancel(key) {
    const item = this.sends.get(key) ?? this.receives.get(key);
    if (!item) return;
    if (isFinished(item)) {
      this.remove(key);
      return;
    }
    const by = item.direction === 'send' ? 'sender' : 'receiver';
    const announce = item.direction === 'send' ? item.offered : item.wireId !== null;
    this.#finish(item, 'cancelled');
    if (announce) {
      const message = { c: 'cancel', id: item.wireId, by };
      if (this.#link) this.#reply(this.#link, message);
      else this.#pendingCancels.push(message);
    }
    this.#wake();
    this.#emit(item);
  }

  /** Quita de la lista algo ya terminado (si era recibido, borra la copia guardada). */
  remove(key) {
    const item = this.sends.get(key) ?? this.receives.get(key);
    if (!item || !isFinished(item)) return;
    if (item.direction === 'send') {
      this.sends.delete(key);
      this.#sendsByWire.delete(item.wireId);
    } else {
      this.receives.delete(key);
      if (this.#receivesByWire.get(item.wireId) === item) this.#receivesByWire.delete(item.wireId);
      item.sink?.abort().catch(ignore);
      item.sink = null;
      item.blob = null;
    }
    this.#events.removed?.(item);
  }

  /** Volver a enviar desde cero algo que se canceló, falló o quedó a medias. */
  retry(key) {
    const item = this.sends.get(key);
    if (!this.#link || !item || !isFinished(item) || item.state === 'done') return;
    this.remove(key);
    this.addFiles([{ file: item.file, path: item.path }]);
  }

  async sendText(text) {
    const link = this.#link;
    const clean = String(text).slice(0, MAX_TEXT);
    if (!link || !clean) return false;
    await link.session.sendControl({ c: 'text', text: clean });
    this.#events.text?.({ text: clean, mine: true, time: Date.now() });
    return true;
  }

  // ───────────── mensajes que llegan ─────────────

  async handleControl(message) {
    const link = this.#link;
    if (!link) return;
    switch (message.c) {
      case 'offer':
        await this.#onOffer(link, message);
        break;
      case 'end':
        await this.#onEnd(link, message);
        break;
      case 'cancel':
        this.#onCancel(message);
        break;
      case 'paused': {
        const item = this.#receivesByWire.get(message.id);
        if (item?.state === 'receiving') {
          item.peerPaused = Boolean(message.paused);
          this.#emit(item);
        }
        break;
      }
      case 'accept': {
        const item = this.#sendsByWire.get(message.id);
        if (item && Number.isInteger(message.from) && message.from >= 0 && message.from <= item.chunks) {
          item.acceptedFrom = message.from;
          this.#wake();
        }
        break;
      }
      case 'ack': {
        const item = this.#sendsByWire.get(message.id);
        if (item && !isFinished(item) && Number.isSafeInteger(message.bytes)) {
          item.transferred = Math.max(item.transferred, Math.min(message.bytes, item.size));
          this.#wake();
          this.#emit(item);
        }
        break;
      }
      case 'done': {
        const item = this.#sendsByWire.get(message.id);
        if (!item || isFinished(item)) break;
        if (message.ok === true) {
          this.#finish(item, 'done');
          item.transferred = item.size;
        } else {
          this.#finish(item, 'error', 'integrity');
        }
        this.#wake();
        this.#emit(item);
        break;
      }
      case 'text':
        if (typeof message.text === 'string' && message.text) {
          this.#events.text?.({ text: message.text.slice(0, MAX_TEXT), mine: false, time: Date.now() });
        }
        break;
      default:
    }
  }

  async handleChunk(body) {
    const link = this.#link;
    if (!link) return;
    if (body.length < CHUNK_HEADER) throw new Error('bloque inválido');
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const id = view.getUint32(0);
    const index = view.getUint32(4);
    const item = this.#receivesByWire.get(id);
    // Lo cancelado puede seguir llegando un instante: se descarta.
    if (!item || item.state !== 'receiving') return;
    if (index !== item.next || index >= item.chunks) throw new Error('bloque fuera de orden');
    const expected = Math.min(item.chunkSize, item.size - index * item.chunkSize);
    let data = body.subarray(CHUNK_HEADER);
    if (body[8] & 1) data = await gunzip(data, expected);
    if (data.length !== expected) throw new Error('bloque con tamaño incorrecto');
    const digest = await sha256(data);
    if (item.state !== 'receiving') return;
    item.crc = crc32(data, item.crc);
    await this.#write(item, data);
    if (item.state !== 'receiving') return;
    if (item.writeError) {
      await this.#reject(link, item, storageError(item.writeError));
      return;
    }
    item.digests[index] = digest;
    item.next += 1;
    item.transferred += expected;
    if (item.next === item.chunks || item.transferred - item.acked >= ACK_EVERY) {
      item.acked = item.transferred;
      this.#reply(link, { c: 'ack', id, bytes: item.transferred });
    }
    this.#emit(item);
  }

  // ───────────── recepción ─────────────

  async #onOffer(link, message) {
    const { id, size, chunkSize } = message;
    const valid =
      Number.isInteger(id) && id >= 0 && id <= 0xffffffff &&
      Number.isSafeInteger(size) && size >= 0 &&
      Number.isInteger(chunkSize) && chunkSize >= 512 && chunkSize <= MAX_CHUNK;
    if (!valid) throw new Error('oferta de archivo inválida');

    const previous = this.#receivesByWire.get(id);
    if (previous && message.resume && previous.size === size && previous.chunkSize === chunkSize) {
      if (previous.state === 'done') return this.#reply(link, { c: 'done', id, ok: true });
      if (previous.state === 'cancelled') return this.#reply(link, { c: 'cancel', id, by: 'receiver' });
      if (previous.state === 'receiving') {
        previous.peerPaused = false;
        await this.#reply(link, { c: 'accept', id, from: previous.next });
        previous.acked = previous.transferred;
        return this.#reply(link, { c: 'ack', id, bytes: previous.transferred });
      }
    }
    if (previous) {
      if (!isFinished(previous)) this.#finish(previous, 'interrupted');
      previous.wireId = null;
      this.#emit(previous);
    }

    const name = String(message.name || 'archivo').slice(0, 1024);
    const item = {
      key: `r${++this.#counter}`,
      direction: 'receive',
      wireId: id,
      name,
      path: String(message.path || name).slice(0, 4096),
      size,
      chunkSize,
      chunks: Math.ceil(size / chunkSize),
      next: 0,
      transferred: 0,
      acked: 0,
      digests: [],
      crc: 0,
      lastWrite: null,
      unwritten: 0,
      writeError: null,
      state: 'receiving',
      error: null,
      peerPaused: false,
      sink: null,
      blob: null,
      saved: false,
    };
    this.receives.set(item.key, item);
    this.#receivesByWire.set(id, item);
    this.#emit(item);
    let sink;
    try {
      await this.#store.ensureSpace?.(size);
      sink = await this.#store.create(item.key);
    } catch (error) {
      await this.#reject(link, item, storageError(error));
      return undefined;
    }
    if (item.state !== 'receiving') return sink.abort().catch(ignore);
    item.sink = sink;
    if (message.resume) await this.#reply(link, { c: 'accept', id, from: 0 });
    return undefined;
  }

  async #onEnd(link, message) {
    const item = this.#receivesByWire.get(message.id);
    if (!item || item.state !== 'receiving') return;
    let ok = item.next === item.chunks && toBase64Url(await sha256(joinBytes(item.digests))) === message.hash;
    if (ok) {
      try {
        await item.lastWrite;
        if (item.state !== 'receiving') return;
        if (item.writeError) throw item.writeError;
        item.blob = await item.sink.close();
      } catch (error) {
        await this.#reject(link, item, storageError(error));
        return;
      }
    }
    if (item.state !== 'receiving') return;
    if (ok) item.state = 'done';
    else this.#finish(item, 'error', 'integrity');
    this.#emit(item);
    await this.#reply(link, { c: 'done', id: message.id, ok });
  }

  /**
   * Manda un bloque al disco sin esperar a que termine (el guardado los hace en orden).
   * Solo frena si el disco se atrasa demasiado. Los errores quedan en item.writeError.
   */
  #write(item, data) {
    const bytes = data.length;
    item.unwritten += bytes;
    item.lastWrite = item.sink.write(data).then(
      () => {
        item.unwritten -= bytes;
      },
      (error) => {
        item.writeError ??= error;
      },
    );
    return item.unwritten > WRITE_AHEAD ? item.lastWrite : undefined;
  }

  /** No se puede guardar: descartar y avisar a quien envía. */
  async #reject(link, item, reason) {
    if (item.state !== 'receiving') return;
    this.#finish(item, 'error', reason);
    this.#emit(item);
    await this.#reply(link, { c: 'cancel', id: item.wireId, by: 'receiver', reason });
  }

  #onCancel(message) {
    if (message.by === 'sender') {
      const item = this.#receivesByWire.get(message.id);
      // Un archivo que ya llegó completo se conserva.
      if (!item || isFinished(item)) return;
      this.#finish(item, 'cancelled', 'peer');
      this.#emit(item);
    } else if (message.by === 'receiver') {
      const item = this.#sendsByWire.get(message.id);
      if (!item || isFinished(item)) return;
      const failed = message.reason === 'space' || message.reason === 'write';
      this.#finish(item, failed ? 'error' : 'cancelled', failed ? message.reason : 'peer');
      this.#wake();
      this.#emit(item);
    }
  }

  // ───────────── envío ─────────────

  #addSend(file, path) {
    let wireId = randomUint32();
    while (this.#sendsByWire.has(wireId)) wireId = randomUint32();
    const name = file.name ?? path.split('/').pop();
    const item = {
      key: `s${++this.#counter}`,
      direction: 'send',
      wireId,
      file,
      name,
      path,
      size: file.size,
      mime: file.type || '',
      state: 'queued',
      error: null,
      paused: false,
      offered: false,
      needsResume: false,
      acceptedFrom: null,
      chunkSize: 0,
      chunks: 0,
      next: 0,
      transferred: 0,
      digests: [],
      compressible: !COMPRESSED_NAMES.test(name),
      poorChunks: 0,
      compressedChunks: 0,
    };
    this.sends.set(item.key, item);
    this.#sendsByWire.set(wireId, item);
    this.#emit(item);
    return item;
  }

  #setPaused(key, paused) {
    const item = this.sends.get(key);
    if (!item || isFinished(item) || item.paused === paused) return;
    item.paused = paused;
    if (this.#link && item.offered) this.#reply(this.#link, { c: 'paused', id: item.wireId, paused });
    this.#wake();
    this.#emit(item);
    if (this.#link) this.#pump(this.#link);
  }

  async #pump(link) {
    if (link.pumping) return;
    link.pumping = true;
    try {
      let item;
      while (this.#link === link && (item = this.#nextToSend())) {
        try {
          await this.#sendItem(link, item);
        } catch (error) {
          // Si se cayó la conexión, al reconectar se reanuda o se marca.
          if (this.#link !== link || error instanceof SessionClosedError) return;
          console.warn('No se pudo enviar', item.name, error);
          if (isFinished(item)) continue;
          this.#finish(item, 'error', 'read');
          this.#reply(link, { c: 'cancel', id: item.wireId, by: 'sender' });
          this.#emit(item);
        }
      }
    } finally {
      link.pumping = false;
    }
  }

  #nextToSend() {
    for (const item of this.sends.values()) {
      if ((item.state === 'queued' || item.state === 'sending') && !item.paused) return item;
    }
    return null;
  }

  async #sendItem(link, item) {
    const { session } = link;
    const active = () =>
      this.#link === link && !item.paused && (item.state === 'queued' || item.state === 'sending');

    if (!item.offered || item.needsResume) {
      // Al reanudar se conserva el tamaño de bloque, si entra en la conexión nueva.
      const resume = item.offered && item.chunkSize <= link.chunkSize;
      if (!resume) {
        item.chunkSize = link.chunkSize;
        item.chunks = Math.ceil(item.size / item.chunkSize);
        item.digests = [];
      }
      item.next = 0;
      item.transferred = 0;
      item.acceptedFrom = null;
      await session.sendControl({
        c: 'offer',
        id: item.wireId,
        name: item.name,
        path: item.path,
        mime: item.mime,
        size: item.size,
        chunkSize: item.chunkSize,
        resume,
      });
      item.offered = true;
      item.needsResume = false;
      if (item.paused) this.#reply(link, { c: 'paused', id: item.wireId, paused: true });
      if (resume) {
        while (item.acceptedFrom === null && this.#link === link && !isFinished(item)) await this.#sleep();
        if (item.acceptedFrom === null) return;
        item.next = item.acceptedFrom;
        item.transferred = Math.min(item.size, item.next * item.chunkSize);
      }
    }
    if (!active()) return;
    item.state = 'sending';
    link.inFlight.add(item);
    this.#emit(item);

    const pipeline = [];
    let prepared = item.next;
    while (item.next < item.chunks) {
      while (pipeline.length < PIPELINE && prepared < item.chunks) {
        const frame = this.#frameFor(link, item, prepared++);
        frame.catch(ignore);
        pipeline.push(frame);
      }
      const frame = await pipeline.shift();
      while (active() && this.#windowFull(link)) await this.#sleep();
      if (!active()) return;
      await session.sendFrame(frame);
      item.next += 1;
      link.rate.add(session.bytesSent - session.bufferedAmount);
    }

    for (let i = 0; i < item.chunks; i++) item.digests[i] ??= await sha256(await this.#read(item, i));
    if (!active()) return;
    const hash = toBase64Url(await sha256(joinBytes(item.digests)));
    await session.sendControl({ c: 'end', id: item.wireId, hash });
    if (isFinished(item)) return;
    item.state = 'verifying';
    this.#emit(item);
  }

  #windowFull(link) {
    let unacked = 0;
    let files = 0;
    for (const item of link.inFlight) {
      if (isFinished(item)) link.inFlight.delete(item);
      else if (!item.paused) {
        unacked += Math.max(0, Math.min(item.size, item.next * item.chunkSize) - item.transferred);
        files += 1;
      }
    }
    return unacked >= this.#window || files > MAX_FILES_IN_FLIGHT;
  }

  async #read(item, index) {
    const start = index * item.chunkSize;
    const end = Math.min(item.size, start + item.chunkSize);
    const data = new Uint8Array(await item.file.slice(start, end).arrayBuffer());
    if (data.length !== end - start) throw new Error('el archivo cambió mientras se enviaba');
    return data;
  }

  async #frameFor(link, item, index) {
    const data = await this.#read(item, index);
    item.digests[index] = await sha256(data);
    let payload = data;
    let flags = 0;
    if (this.#shouldCompress(link, item)) {
      const packed = await gzip(data);
      if (packed.length < data.length * 0.9) {
        payload = packed;
        flags = 1;
        item.poorChunks = 0;
        item.compressedChunks += 1;
      } else if (++item.poorChunks >= 3) {
        item.compressible = false;
      }
    }
    const header = new Uint8Array(CHUNK_HEADER);
    const view = new DataView(header.buffer);
    view.setUint32(0, item.wireId);
    view.setUint32(4, index);
    header[8] = flags;
    return link.session.seal(KIND_CHUNK, header, payload);
  }

  #shouldCompress(link, item) {
    if (!link.compresses || !item.compressible || this.#compression === 'never') return false;
    if (this.#compression === 'always') return true;
    const rate = link.rate.bytesPerSecond;
    return rate !== null && rate < COMPRESS_BELOW;
  }

  // ───────────── utilidades internas ─────────────

  #finish(item, state, error = null) {
    item.state = state;
    item.error = error;
    if (item.direction === 'receive' && state !== 'done') {
      item.sink?.abort().catch(ignore);
      item.sink = null;
      item.blob = null;
    }
  }

  #reply(link, message) {
    return link.session.sendControl(message).catch(ignore);
  }

  #sleep() {
    return new Promise((resolve) => this.#wakers.add(resolve));
  }

  #wake() {
    const wakers = [...this.#wakers];
    this.#wakers.clear();
    for (const resolve of wakers) resolve();
  }

  #emit(item) {
    this.#events.change?.(item);
  }

  #emitAll() {
    for (const item of this.sends.values()) this.#emit(item);
    for (const item of this.receives.values()) this.#emit(item);
  }
}

