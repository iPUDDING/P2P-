// Un par de canales de datos simulados (misma interfaz que RTCDataChannel) para
// probar el código real de la app sin navegador, incluso con red lenta o cortada.
import { Session } from '../public/js/session.js';
import { TransferManager } from '../public/js/transfer.js';
import { MemoryStore } from '../public/js/storage.js';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeChannel extends EventTarget {
  binaryType = 'arraybuffer';
  bufferedAmountLowThreshold = 0;
  bufferedAmount = 0;
  readyState = 'open';
  peer = null;
  #queue = [];
  #sending = false;

  constructor(rate) {
    super();
    this.rate = rate; // bytes por segundo
    this.tamper = null;
    this.sentFrames = [];
  }

  send(data) {
    if (this.readyState !== 'open') throw new Error('canal cerrado');
    const copy = typeof data === 'string' ? data : new Uint8Array(data).slice().buffer;
    const size = typeof data === 'string' ? data.length : data.byteLength;
    if (this.bufferedAmount + size > 16 * 1024 * 1024) throw new Error('send queue is full');
    this.bufferedAmount += size;
    this.#queue.push({ copy, size });
    this.#pump();
  }

  async #pump() {
    if (this.#sending) return;
    this.#sending = true;
    let owed = 0;
    while (this.#queue.length && this.readyState !== 'closed') {
      const item = this.#queue[0];
      if (this.rate === Infinity) await new Promise((resolve) => setImmediate(resolve));
      else {
        owed += (item.size / this.rate) * 1000;
        if (owed >= 2) {
          const started = performance.now();
          await sleep(owed);
          owed -= performance.now() - started;
        }
      }
      if (this.readyState === 'closed' || this.#queue[0] !== item) continue;
      this.#queue.shift();
      const before = this.bufferedAmount;
      this.bufferedAmount -= item.size;
      if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
        this.dispatchEvent(new Event('bufferedamountlow'));
      }
      const data = this.tamper ? this.tamper(item.copy) : item.copy;
      this.sentFrames.push(item.size);
      if (this.peer.readyState !== 'closed') this.peer.dispatchEvent(new MessageEvent('message', { data }));
    }
    this.#sending = false;
    if (this.readyState === 'closing') this.#shutBoth();
  }

  close() {
    if (this.readyState !== 'open') return;
    // Como WebRTC: lo que ya estaba en camino se entrega antes del cierre.
    this.readyState = 'closing';
    if (!this.#sending) queueMicrotask(() => this.#shutBoth());
  }

  /** Corte brusco: se pierde todo lo que estaba en camino. */
  cut() {
    this.#shutBoth();
  }

  #shutBoth() {
    this.#queue.length = 0;
    this.peer.#queue.length = 0;
    this.#shut();
    this.peer.#shut();
  }

  #shut() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

export function channelPair({ rate = Infinity } = {}) {
  const a = new FakeChannel(rate);
  const b = new FakeChannel(rate);
  a.peer = b;
  b.peer = a;
  return [a, b];
}

export function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export async function until(condition, { timeout = 10000, step = 5 } = {}) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error(`tiempo agotado esperando: ${condition}`);
    await sleep(step);
  }
}

/** Un participante completo: administrador de transferencias + sesión sobre un canal. */
export function createPeer(options = {}) {
  const peer = {
    store: options.store ?? new MemoryStore(),
    texts: [],
    removed: [],
    session: null,
    events: { sas: null, verify: null, ready: null, closed: null },
  };
  peer.manager = new TransferManager({
    store: peer.store,
    compression: options.compression ?? 'auto',
    windowBytes: options.windowBytes,
    events: {
      text: (message) => peer.texts.push(message),
      removed: (item) => peer.removed.push(item),
    },
  });
  peer.connect = (channel, role, { room = 'sala-de-prueba', linkSecret = null, previousSecret = null, chunkSize } = {}) => {
    peer.events = { sas: null, verify: null, ready: null, closed: null };
    const session = new Session({
      channel,
      role,
      room,
      linkSecret,
      previousSecret,
      handlers: {
        sas: (sas) => (peer.events.sas = sas),
        verify: (info) => (peer.events.verify = info),
        ready: (info) => {
          peer.events.ready = info;
          peer.manager.attach(session, { continuity: info.continuity, chunkSize, gzip: info.gzip });
        },
        control: (message) => peer.manager.handleControl(message),
        chunk: (body) => peer.manager.handleChunk(body),
        closed: (reason) => {
          peer.events.closed = reason;
          peer.manager.detach();
        },
      },
    });
    peer.session = session;
    session.start();
    return session;
  };
  return peer;
}

/** Conecta dos participantes con el secreto del enlace y espera a que estén listos. */
export async function connectPeers(a, b, { rate, linkSecret, previous = [null, null], chunkSize } = {}) {
  const [channelA, channelB] = channelPair({ rate });
  const secret = linkSecret ?? crypto.getRandomValues(new Uint8Array(16));
  a.connect(channelA, 'initiator', { linkSecret: secret, previousSecret: previous[0], chunkSize });
  b.connect(channelB, 'responder', { linkSecret: secret, previousSecret: previous[1], chunkSize });
  await until(() => a.events.ready && b.events.ready);
  return [channelA, channelB];
}

export function fileFrom(bytes, name, type = '') {
  return new File([bytes], name, { type });
}

export function randomData(length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(length, i + 65536)));
  return out;
}

export function textData(length) {
  const line = 'fecha;cliente;importe;detalle repetido para que comprima bien\n';
  return new TextEncoder().encode(line.repeat(Math.ceil(length / line.length))).subarray(0, length);
}

export async function sameContent(blob, expected) {
  const actual = Buffer.from(await blob.arrayBuffer());
  return actual.equals(Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength));
}

export const items = (map) => [...map.values()];
