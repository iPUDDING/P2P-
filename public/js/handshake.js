// Acuerdo de claves entre los dos navegadores.
//
// 1. Quien inicia envía solo un "compromiso" (el hash de su clave pública).
// 2. El otro responde con su clave pública.
// 3. Quien inicia revela su clave, y el otro comprueba que coincide con el compromiso.
//
// El compromiso evita que un intermediario pruebe claves hasta lograr que los dos
// códigos de seguridad de 6 dígitos coincidan: tiene que elegir la suya a ciegas.
//
// De ECDH P-256 salen (con HKDF) una clave AES-256-GCM distinta para cada sentido,
// el código de seguridad y un secreto para reconocer a la misma persona si se
// corta la conexión.
import { textEncoder, concatBytes, toBase64Url, fromBase64Url, equalBytes, sha256 } from './util.js';

export const PROTOCOL_VERSION = 3;
const LABEL = 'p2pshare/3';
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const PUBLIC_KEY_BYTES = 65;

export class HandshakeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HandshakeError';
  }
}

const commitmentFor = (publicKey) => sha256(concatBytes(textEncoder.encode(`${LABEL} commit`), publicKey));

function readPublicKey(value) {
  let bytes;
  try {
    bytes = fromBase64Url(value);
  } catch {
    throw new HandshakeError('clave pública ilegible');
  }
  if (bytes.length !== PUBLIC_KEY_BYTES) throw new HandshakeError('clave pública con tamaño incorrecto');
  return bytes;
}

export class Handshake {
  #role;
  #room;
  #keys;
  #publicKey;
  #commitment = null;
  #step = 'new';
  #ready;

  /** @param {{role: 'initiator'|'responder', room: string}} options */
  constructor({ role, room }) {
    if (role !== 'initiator' && role !== 'responder') throw new HandshakeError('rol inválido');
    this.#role = role;
    this.#room = room;
    this.#ready = (async () => {
      this.#keys = await crypto.subtle.generateKey(ECDH, false, ['deriveBits']);
      this.#publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', this.#keys.publicKey));
    })();
  }

  /** Devuelve el primer mensaje a enviar (solo lo tiene quien inicia). */
  async start() {
    await this.#ready;
    if (this.#role !== 'initiator') {
      this.#step = this.#step === 'new' ? 'await-commit' : this.#step;
      return null;
    }
    this.#step = 'await-public';
    return { t: 'hs1', v: PROTOCOL_VERSION, commit: toBase64Url(await commitmentFor(this.#publicKey)) };
  }

  /**
   * Procesa un mensaje del otro lado.
   * @returns {Promise<{reply?: object, result?: object}>}
   */
  async receive(message) {
    await this.#ready;
    if (this.#role === 'responder' && this.#step === 'new') this.#step = 'await-commit';

    if (message?.t === 'hs1' && this.#step === 'await-commit') {
      if (message.v !== PROTOCOL_VERSION) throw new HandshakeError('versión distinta');
      try {
        this.#commitment = fromBase64Url(message.commit);
      } catch {
        throw new HandshakeError('compromiso ilegible');
      }
      this.#step = 'await-reveal';
      return { reply: { t: 'hs2', v: PROTOCOL_VERSION, pub: toBase64Url(this.#publicKey) } };
    }

    if (message?.t === 'hs2' && this.#step === 'await-public') {
      if (message.v !== PROTOCOL_VERSION) throw new HandshakeError('versión distinta');
      const peerKey = readPublicKey(message.pub);
      this.#step = 'done';
      const result = await this.#derive(this.#publicKey, peerKey, peerKey);
      return { reply: { t: 'hs3', pub: toBase64Url(this.#publicKey) }, result };
    }

    if (message?.t === 'hs3' && this.#step === 'await-reveal') {
      const peerKey = readPublicKey(message.pub);
      if (!equalBytes(await commitmentFor(peerKey), this.#commitment)) {
        throw new HandshakeError('la clave no coincide con lo prometido');
      }
      this.#step = 'done';
      return { result: await this.#derive(peerKey, this.#publicKey, peerKey) };
    }

    throw new HandshakeError('mensaje fuera de orden');
  }

  async #derive(initiatorKey, responderKey, peerKey) {
    let peer;
    try {
      peer = await crypto.subtle.importKey('raw', peerKey, ECDH, false, []);
    } catch {
      throw new HandshakeError('clave pública inválida');
    }
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, this.#keys.privateKey, 256);
    const room = textEncoder.encode(this.#room);
    const transcript = await sha256(
      concatBytes(textEncoder.encode(`${LABEL} transcript`), Uint8Array.of(room.length), room, initiatorKey, responderKey),
    );
    const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey', 'deriveBits']);
    const hkdf = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: transcript, info: textEncoder.encode(`${LABEL} ${info}`) });
    const aesKey = (info) =>
      crypto.subtle.deriveKey(hkdf(info), material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const bits = async (info, length) =>
      new Uint8Array(await crypto.subtle.deriveBits(hkdf(info), material, length * 8));

    const [toResponder, toInitiator, sasBits, resumeSecret] = await Promise.all([
      aesKey('to-responder'),
      aesKey('to-initiator'),
      bits('sas', 4),
      bits('resume', 32),
    ]);
    const number = new DataView(sasBits.buffer).getUint32(0) % 1_000_000;
    const initiator = this.#role === 'initiator';
    return {
      sendKey: initiator ? toResponder : toInitiator,
      receiveKey: initiator ? toInitiator : toResponder,
      sas: String(number).padStart(6, '0'),
      resumeSecret,
      transcript,
    };
  }
}

async function hmac(secret, kind, role, transcript) {
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const data = concatBytes(textEncoder.encode(`${LABEL} ${kind} ${role}`), transcript);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

/**
 * Firma que demuestra conocer un secreto (el del enlace o el de la sesión anterior),
 * ligada a ESTA conexión y a quien la envía: no sirve para otra ni se puede reflejar.
 */
export async function makeProof(secret, kind, role, transcript) {
  return toBase64Url(await hmac(secret, kind, role, transcript));
}

export async function checkProof(secret, kind, role, transcript, proof) {
  if (typeof proof !== 'string') return false;
  let received;
  try {
    received = fromBase64Url(proof);
  } catch {
    return false;
  }
  return equalBytes(received, await hmac(secret, kind, role, transcript));
}
