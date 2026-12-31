// Un intento de conexión directa (WebRTC) con la otra persona.
// Cada intento tiene un número (sid) para ignorar mensajes de intentos viejos.

const CONNECT_TIMEOUT = 25000;
const DISCONNECT_GRACE = 8000;

export class PeerLink {
  #pc;
  #signal;
  #onChannel;
  #onState;
  #channel = null;
  #queue = Promise.resolve();
  #pendingCandidates = [];
  #timer = null;
  #grace = null;
  #ended = false;

  /**
   * @param {object} options
   * @param {RTCIceServer[]} options.iceServers
   * @param {boolean} options.initiator
   * @param {number} options.sid
   * @param {(data:object) => void} options.signal   enviar datos a la otra persona
   * @param {(channel:RTCDataChannel) => void} options.onChannel
   * @param {(state:'connected'|'failed') => void} options.onState
   */
  constructor({ iceServers, initiator, sid, signal, onChannel, onState }) {
    this.sid = sid;
    this.initiator = initiator;
    this.#signal = signal;
    this.#onChannel = onChannel;
    this.#onState = onState;
    const pc = new RTCPeerConnection({ iceServers });
    this.#pc = pc;
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.#signal({ sid, candidate: candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => this.#onConnectionState();
    pc.ondatachannel = ({ channel }) => this.#use(channel);
    this.#timer = setTimeout(() => this.#fail(), CONNECT_TIMEOUT);
  }

  get connected() {
    return !this.#ended && this.#channel?.readyState === 'open' && this.#pc.connectionState === 'connected';
  }

  get maxMessageSize() {
    return this.#pc.sctp?.maxMessageSize;
  }

  async start() {
    if (!this.initiator) return;
    this.#use(this.#pc.createDataChannel('p2pshare'));
    try {
      await this.#pc.setLocalDescription(await this.#pc.createOffer());
      this.#signal({ sid: this.sid, sdp: this.#pc.localDescription.toJSON() });
    } catch (error) {
      console.warn('No se pudo crear la oferta:', error.message);
      this.#fail();
    }
  }

  /** Mensajes de la otra persona: se procesan de a uno y en orden. */
  handle(data) {
    this.#queue = this.#queue.then(() => this.#apply(data)).catch((error) => {
      console.warn('Señal descartada:', error.message);
    });
  }

  async #apply({ sdp, candidate }) {
    if (this.#ended) return;
    if (sdp) {
      await this.#pc.setRemoteDescription(sdp);
      if (sdp.type === 'offer') {
        await this.#pc.setLocalDescription(await this.#pc.createAnswer());
        this.#signal({ sid: this.sid, sdp: this.#pc.localDescription.toJSON() });
      }
      for (const pending of this.#pendingCandidates.splice(0)) await this.#pc.addIceCandidate(pending);
    } else if (candidate) {
      // Los candidatos pueden llegar antes que la descripción.
      if (!this.#pc.remoteDescription) this.#pendingCandidates.push(candidate);
      else await this.#pc.addIceCandidate(candidate);
    }
  }

  /** Si la conexión va directa o por un servidor de relé, y su demora. */
  async stats() {
    const report = await this.#pc.getStats();
    let pair = null;
    for (const entry of report.values()) {
      if (entry.type === 'transport' && entry.selectedCandidatePairId) pair = report.get(entry.selectedCandidatePairId);
    }
    pair ??= [...report.values()].find((e) => e.type === 'candidate-pair' && e.nominated && e.state === 'succeeded');
    if (!pair) return null;
    const relayed = [pair.localCandidateId, pair.remoteCandidateId].some(
      (id) => report.get(id)?.candidateType === 'relay',
    );
    return { relayed, rtt: pair.currentRoundTripTime ?? null };
  }

  close() {
    this.#ended = true;
    clearTimeout(this.#timer);
    clearTimeout(this.#grace);
    this.#pc.close();
  }

  #use(channel) {
    this.#channel = channel;
    this.#onChannel(channel);
  }

  #onConnectionState() {
    const state = this.#pc.connectionState;
    clearTimeout(this.#grace);
    if (state === 'connected') {
      clearTimeout(this.#timer);
      this.#onState('connected');
    } else if (state === 'failed') {
      this.#fail();
    } else if (state === 'disconnected') {
      // Suele recuperarse solo (cambio de wifi, pantalla apagada un momento).
      this.#grace = setTimeout(() => this.#fail(), DISCONNECT_GRACE);
    }
  }

  #fail() {
    if (this.#ended) return;
    this.close();
    this.#onState('failed');
  }
}
