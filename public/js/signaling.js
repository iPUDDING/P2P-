// Conexión con el servidor, que solo presenta a los dos navegadores.
// Si se corta, vuelve a intentar sola.

const DELAYS = [500, 1000, 2000, 4000, 8000];
const FATAL = new Set(['room-full', 'bad-room']);

export class Signaling {
  #url;
  #room;
  #id;
  #onMessage;
  #onOnline;
  #socket = null;
  #attempts = 0;
  #timer = null;
  #closed = false;

  constructor({ url, room, id, onMessage, onOnline }) {
    this.#url = url;
    this.#room = room;
    this.#id = id;
    this.#onMessage = onMessage;
    this.#onOnline = onOnline;
  }

  get online() {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  connect() {
    if (this.#closed) return;
    clearTimeout(this.#timer);
    const socket = new WebSocket(this.#url);
    this.#socket = socket;
    socket.onopen = () => {
      this.#attempts = 0;
      this.send({ type: 'join', room: this.#room, id: this.#id });
      this.#onOnline(true);
    };
    socket.onmessage = (event) => {
      if (socket !== this.#socket) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type === 'error' && FATAL.has(message.code)) this.#closed = true;
      this.#onMessage(message);
    };
    socket.onclose = () => {
      if (socket !== this.#socket || this.#closed) return;
      this.#onOnline(false);
      const delay = DELAYS[Math.min(this.#attempts++, DELAYS.length - 1)];
      this.#timer = setTimeout(() => this.connect(), delay);
    };
  }

  /** Al volver a la pestaña o recuperar internet, no esperar el próximo intento. */
  wake() {
    if (this.#closed || !this.#socket || this.#socket.readyState !== WebSocket.CLOSED) return;
    this.#attempts = 0;
    this.connect();
  }

  send(message) {
    if (!this.online) return false;
    this.#socket.send(JSON.stringify(message));
    return true;
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#socket?.close();
  }
}
