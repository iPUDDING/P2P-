// Dónde se guarda lo que llega.
//
// Si el navegador lo permite, se escribe directo al disco (almacenamiento privado
// del sitio, "OPFS"), así un archivo de varios GB no llena la memoria. Si no, se
// guarda en memoria.

const ROOT = 'p2pshare';
const MARGIN = 50 * 1024 * 1024;

export class MemoryStore {
  kind = 'memory';

  async create() {
    let chunks = [];
    return {
      write: async (bytes) => {
        chunks.push(bytes.slice());
      },
      close: async () => new Blob(chunks, { type: 'application/octet-stream' }),
      abort: async () => {
        chunks = [];
      },
    };
  }

  async dispose() {}
}

class DiskStore {
  kind = 'disk';
  #worker;
  #session;
  #directory;
  #requests = new Map();
  #nextRequest = 0;

  constructor(worker, session, directory) {
    this.#worker = worker;
    this.#session = session;
    this.#directory = directory;
    worker.onmessage = ({ data }) => {
      const request = this.#requests.get(data.request);
      if (!request) return;
      this.#requests.delete(data.request);
      if (data.ok) request.resolve();
      else request.reject(Object.assign(new Error(data.message), { name: data.name }));
    };
    worker.onerror = () => {
      for (const request of this.#requests.values()) request.reject(new Error('falló el guardado en disco'));
      this.#requests.clear();
    };
  }

  #call(message, transfer = []) {
    return new Promise((resolve, reject) => {
      const request = ++this.#nextRequest;
      this.#requests.set(request, { resolve, reject });
      this.#worker.postMessage({ ...message, request, session: this.#session }, transfer);
    });
  }

  async ensureSpace(size) {
    const { quota, usage } = (await navigator.storage.estimate?.()) ?? {};
    if (quota && size > quota - usage - MARGIN) {
      throw new DOMException('sin espacio', 'QuotaExceededError');
    }
  }

  async create(name) {
    await this.#call({ op: 'open', name });
    return {
      write: async (bytes) => {
        const copy = bytes.slice(); // se copia ya: quien llama puede reusar el original
        return this.#call({ op: 'write', name, buffer: copy.buffer }, [copy.buffer]);
      },
      close: async () => {
        await this.#call({ op: 'close', name });
        const file = await (await this.#directory.getFileHandle(name)).getFile();
        // Siempre como binario: el navegador nunca debe "abrir" lo que mandó otro.
        return file.slice(0, file.size, 'application/octet-stream');
      },
      abort: () => this.#call({ op: 'remove', name }),
    };
  }

  async dispose() {
    this.#worker.terminate();
    const root = await navigator.storage.getDirectory();
    const parent = await root.getDirectoryHandle(ROOT, { create: true });
    await parent.removeEntry(this.#session, { recursive: true }).catch(() => {});
  }
}

/** Borra lo que dejaron pestañas que ya se cerraron. */
async function removeAbandoned(parent) {
  const { held, pending } = await navigator.locks.query();
  const alive = new Set([...held, ...pending].map((lock) => lock.name));
  for await (const name of parent.keys()) {
    if (!alive.has(`${ROOT}-${name}`)) await parent.removeEntry(name, { recursive: true }).catch(() => {});
  }
}

export async function createStore() {
  try {
    if (!navigator.storage?.getDirectory || !navigator.locks || typeof Worker === 'undefined') {
      return new MemoryStore();
    }
    const session = crypto.randomUUID();
    // Mientras esta pestaña viva, mantiene tomado el nombre de su carpeta.
    await new Promise((taken) => {
      navigator.locks.request(`${ROOT}-${session}`, () => {
        taken();
        return new Promise(() => {});
      });
    });
    const root = await navigator.storage.getDirectory();
    const parent = await root.getDirectoryHandle(ROOT, { create: true });
    await removeAbandoned(parent);
    const directory = await parent.getDirectoryHandle(session, { create: true });
    const worker = new Worker(new URL('./storage-worker.js', import.meta.url));
    const store = new DiskStore(worker, session, directory);
    // Prueba completa: si algo no funciona en este navegador, se usa la memoria.
    const probe = await store.create('probe');
    await probe.write(Uint8Array.of(1));
    await probe.close();
    await probe.abort();
    return store;
  } catch (error) {
    console.warn('Sin almacenamiento en disco; se usará la memoria:', error?.message ?? error);
    return new MemoryStore();
  }
}
