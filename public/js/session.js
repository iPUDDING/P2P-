// Sesión segura sobre un canal de datos WebRTC.
//
// Hace el acuerdo de claves, verifica quién está del otro lado, y a partir de ahí
// cifra y descifra todo lo que pasa por el canal. No sabe nada de la pantalla ni
// de WebRTC: recibe un canal y avisa lo que ocurre, así se puede probar con Node.
//
// Formato de cada mensaje cifrado: [IV 12 bytes][AES-GCM( [tipo 1 byte][contenido] )]
import { textEncoder, textDecoder, concatBytes, randomBytes } from './util.js';
import { Handshake, HandshakeError, makeProof, checkProof } from './handshake.js';

export const KIND_CONTROL = 0; // contenido: JSON
export const KIND_CHUNK = 1; //   contenido: un bloque de archivo

const IV_BYTES = 12;
const HIGH_WATER = 4 * 1024 * 1024; // por encima de esto, esperar a que se vacíe
const LOW_WATER = 1024 * 1024;
const URGENT_LIMIT = 8 * 1024 * 1024; // los avisos cortos casi no esperan
const INBOX_LIMIT = 96 * 1024 * 1024; // más que esto sin procesar es un abuso

export class SessionClosedError extends Error {
  constructor(reason) {
    super(`sesión cerrada (${reason})`);
    this.name = 'SessionClosedError';
    this.reason = reason;
  }
}

export async function seal(key, kind, ...parts) {
  const iv = randomBytes(IV_BYTES);
  const plain = concatBytes(Uint8Array.of(kind), ...parts);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  return concatBytes(iv, cipher);
}

export async function open(key, bytes) {
  if (bytes.length < IV_BYTES + 17) throw new Error('mensaje demasiado corto');
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES) }, key, bytes.subarray(IV_BYTES)),
  );
  return { kind: plain[0], body: plain.subarray(1) };
}

const otherRole = (role) => (role === 'initiator' ? 'responder' : 'initiator');

export class Session {
  #channel;
  #role;
  #handshake;
  #linkSecret;
  #previousSecret;
  #handlers;
  #handshakeTimeout;
  #timer = null;
  #keys = null;
  #keysReady;
  #resolveKeys;
  #rejectKeys;
  #authSeen = false;
  #localMethod = null; // cómo verificamos nosotros: 'link', 'resume' o 'sas'
  #peerVerified = false;
  #peerGzip = false;
  #continuity = false;
  #ready = false;
  #closedReason = null;
  #inbox = Promise.resolve();
  #inboxBytes = 0;
  #drainWaiters = new Set();
  bytesSent = 0;

  /**
   * @param {object} options
   * @param {RTCDataChannel} options.channel
   * @param {'initiator'|'responder'} options.role
   * @param {string} options.room
   * @param {Uint8Array|null} [options.linkSecret]     secreto que viaja en el enlace o QR
   * @param {Uint8Array|null} [options.previousSecret] secreto de la sesión anterior
   * @param {{sas?:Function, verify?:Function, ready?:Function, control?:Function, chunk?:Function, closed?:Function}} options.handlers
   */
  constructor({ channel, role, room, linkSecret = null, previousSecret = null, handlers = {}, handshakeTimeout = 20000 }) {
    this.#channel = channel;
    this.#role = role;
    this.#linkSecret = linkSecret;
    this.#previousSecret = previousSecret;
    this.#handlers = handlers;
    this.#handshakeTimeout = handshakeTimeout;
    this.#handshake = new Handshake({ role, room });
    this.#keysReady = new Promise((resolve, reject) => {
      this.#resolveKeys = resolve;
      this.#rejectKeys = reject;
    });
    this.#keysReady.catch(() => {});

    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.addEventListener('message', (event) => this.#onMessage(event.data));
    channel.addEventListener('close', () => this.#onChannelClose());
  }

  get isOpen() {
    return this.#closedReason === null;
  }

  get isReady() {
    return this.#ready && this.isOpen;
  }

  get sas() {
    return this.#keys?.sas ?? null;
  }

  get bufferedAmount() {
    return this.#channel.bufferedAmount;
  }

  /** Empieza el acuerdo de claves (espera a que el canal esté abierto). */
  async start() {
    try {
      if (this.#channel.readyState === 'connecting') {
        await new Promise((resolve) => this.#channel.addEventListener('open', resolve, { once: true }));
      }
      if (!this.isOpen) return;
      this.#timer = setTimeout(() => this.close('handshake-timeout'), this.#handshakeTimeout);
      const first = await this.#handshake.start();
      if (first && this.isOpen) this.#channel.send(JSON.stringify(first));
    } catch (error) {
      this.#fail(error);
    }
  }

  /** La persona confirma que los códigos de 6 dígitos coinciden. */
  async confirmSas() {
    if (!this.#authSeen || !this.isOpen) return;
    try {
      await this.#setVerified('sas');
    } catch (error) {
      this.#fail(error);
    }
  }

  /** Los códigos no coinciden: avisar y cortar. */
  async rejectSas() {
    try {
      await this.sendControl({ c: 'rejected' });
    } catch {
      // si ya no hay conexión, no hay a quién avisar
    }
    this.close('rejected');
  }

  async seal(kind, ...parts) {
    if (!this.#keys) throw new SessionClosedError('sin claves');
    return seal(this.#keys.sendKey, kind, ...parts);
  }

  /** Envía un mensaje ya cifrado respetando la velocidad real de la red. */
  async sendFrame(frame, { urgent = false } = {}) {
    const limit = urgent ? URGENT_LIMIT : HIGH_WATER;
    while (this.isOpen && this.#channel.readyState === 'open' && this.#channel.bufferedAmount > limit) {
      await this.#waitForDrain();
    }
    if (!this.isOpen || this.#channel.readyState !== 'open') {
      throw new SessionClosedError(this.#closedReason ?? 'channel-closed');
    }
    this.#channel.send(frame);
    this.bytesSent += frame.byteLength;
  }

  async sendControl(message) {
    const frame = await this.seal(KIND_CONTROL, textEncoder.encode(JSON.stringify(message)));
    await this.sendFrame(frame, { urgent: true });
  }

  close(reason = 'closed') {
    if (this.#closedReason !== null) return;
    this.#closedReason = reason;
    clearTimeout(this.#timer);
    this.#rejectKeys(new SessionClosedError(reason));
    for (const wake of [...this.#drainWaiters]) wake();
    try {
      this.#channel.close();
    } catch {
      // ya estaba cerrado
    }
    this.#handlers.closed?.(reason);
  }

  #onChannelClose() {
    for (const wake of [...this.#drainWaiters]) wake();
    // Lo que alcanzó a llegar se procesa antes de dar la sesión por cerrada.
    if (this.#keys) this.#enqueue(() => this.close('channel-closed'), 0);
    else this.close('channel-closed');
  }

  #waitForDrain() {
    return new Promise((resolve) => {
      let poll = null;
      const wake = () => {
        clearInterval(poll);
        this.#drainWaiters.delete(wake);
        this.#channel.removeEventListener('bufferedamountlow', wake);
        resolve();
      };
      this.#drainWaiters.add(wake);
      this.#channel.addEventListener('bufferedamountlow', wake);
      // Red de seguridad por si algún navegador no emite el evento: solo vuelve a
      // mirar; nunca envía si el búfer sigue lleno.
      poll = setInterval(() => {
        if (this.#channel.bufferedAmount <= LOW_WATER || this.#channel.readyState !== 'open') wake();
      }, 200);
    });
  }

  #onMessage(data) {
    if (!this.isOpen) return;
    if (typeof data === 'string') {
      this.#enqueue(() => this.#onPlainText(data), 0);
      return;
    }
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.#inboxBytes += bytes.length;
    if (this.#inboxBytes > INBOX_LIMIT) {
      this.close('flood');
      return;
    }
    // Se descifra en paralelo, pero se procesa estrictamente en el orden de llegada.
    const opened = this.#keysReady.then((keys) => open(keys.receiveKey, bytes));
    opened.catch(() => {});
    this.#enqueue(async () => this.#dispatch(await opened), bytes.length);
  }

  #enqueue(task, size) {
    this.#inbox = this.#inbox
      .then(() => (this.isOpen ? task() : undefined))
      .catch((error) => this.#fail(error))
      .finally(() => {
        this.#inboxBytes -= size;
      });
  }

  async #onPlainText(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      throw new HandshakeError('mensaje ilegible');
    }
    if (message?.type === 'e2ee-pub') {
      this.close('old-version');
      return;
    }
    if (this.#keys) return;
    const { reply, result } = await this.#handshake.receive(message);
    if (!this.isOpen) return;
    if (reply) this.#channel.send(JSON.stringify(reply));
    if (result) await this.#onKeys(result);
  }

  async #onKeys(keys) {
    this.#keys = keys;
    clearTimeout(this.#timer);
    this.#resolveKeys(keys);
    const proof = async (secret, kind) => (secret ? makeProof(secret, kind, this.#role, keys.transcript) : null);
    await this.sendControl({
      c: 'auth',
      link: await proof(this.#linkSecret, 'link'),
      resume: await proof(this.#previousSecret, 'resume'),
      // Para no mandarle bloques comprimidos a un navegador que no sabe abrirlos.
      gzip: typeof DecompressionStream === 'function',
    });
    this.#handlers.sas?.(keys.sas);
  }

  async #dispatch({ kind, body }) {
    if (kind === KIND_CHUNK) {
      if (this.#localMethod) await this.#handlers.chunk?.(body);
      return;
    }
    if (kind !== KIND_CONTROL) throw new Error('tipo de mensaje desconocido');
    const message = JSON.parse(textDecoder.decode(body));
    switch (message?.c) {
      case 'auth':
        await this.#onAuth(message);
        break;
      case 'verified':
        this.#peerVerified = true;
        this.#checkReady();
        break;
      case 'rejected':
        this.close('rejected-by-peer');
        break;
      case 'bye':
        this.close('bye');
        break;
      default:
        // Nada más se atiende hasta que nosotros hayamos verificado al otro lado.
        if (this.#localMethod) await this.#handlers.control?.(message);
    }
  }

  async #onAuth(message) {
    if (this.#authSeen) return;
    const peer = otherRole(this.#role);
    const { transcript, sas } = this.#keys;
    const resumed = this.#previousSecret
      ? await checkProof(this.#previousSecret, 'resume', peer, transcript, message.resume)
      : false;
    const linked = this.#linkSecret
      ? await checkProof(this.#linkSecret, 'link', peer, transcript, message.link)
      : false;
    this.#authSeen = true;
    this.#continuity = resumed;
    this.#peerGzip = message.gzip === true;
    if (resumed || linked) {
      await this.#setVerified(resumed ? 'resume' : 'link');
    } else {
      // "mismatch": el otro dice tener el enlace pero la firma no cuadra.
      this.#handlers.verify?.({ sas, mismatch: Boolean(this.#linkSecret && message.link) });
    }
  }

  async #setVerified(method) {
    if (this.#localMethod) return;
    // Primero sale el aviso y recién después nos damos por verificados: así nada
    // que mandemos a continuación puede llegar antes que el aviso.
    await this.sendControl({ c: 'verified' });
    this.#localMethod = method;
    this.#checkReady();
  }

  #checkReady() {
    if (this.#ready || !this.#localMethod || !this.#peerVerified || !this.isOpen) return;
    this.#ready = true;
    this.#handlers.ready?.({
      method: this.#localMethod,
      continuity: this.#continuity,
      resumeSecret: this.#keys.resumeSecret,
      gzip: this.#peerGzip,
    });
  }

  #fail(error) {
    if (!this.isOpen) return;
    if (!(error instanceof SessionClosedError)) console.warn('Sesión interrumpida:', error?.message ?? error);
    const reason =
      error instanceof HandshakeError ? 'handshake' : error?.name === 'OperationError' ? 'decrypt' : 'protocol';
    this.close(error instanceof SessionClosedError ? error.reason : reason);
  }
}
