// Escribe en el disco privado del sitio desde un hilo aparte, sin trabar la pantalla.
'use strict';

const open = new Map(); // nombre → { access, position }
let directory = null;

async function sessionDirectory(session) {
  if (!directory) {
    const root = await navigator.storage.getDirectory();
    const parent = await root.getDirectoryHandle('p2pshare', { create: true });
    directory = await parent.getDirectoryHandle(session, { create: true });
  }
  return directory;
}

const operations = {
  async open({ session, name }) {
    const folder = await sessionDirectory(session);
    const handle = await folder.getFileHandle(name, { create: true });
    const access = await handle.createSyncAccessHandle();
    access.truncate(0);
    open.set(name, { access, position: 0 });
  },
  write({ name, buffer }) {
    const file = open.get(name);
    if (!file) throw new Error('archivo no abierto');
    const bytes = new Uint8Array(buffer);
    let written = 0;
    while (written < bytes.length) {
      const count = file.access.write(bytes.subarray(written), { at: file.position });
      if (!count) throw new DOMException('disco lleno', 'QuotaExceededError');
      written += count;
      file.position += count;
    }
  },
  close({ name }) {
    const file = open.get(name);
    if (!file) return;
    file.access.flush();
    file.access.close();
    open.delete(name);
  },
  async remove({ session, name }) {
    operations.close({ name });
    const folder = await sessionDirectory(session);
    await folder.removeEntry(name).catch(() => {});
  },
};

// Las órdenes se atienden de a una y en orden.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      await operations[data.op](data);
      self.postMessage({ request: data.request, ok: true });
    } catch (error) {
      self.postMessage({ request: data.request, ok: false, name: error.name, message: error.message });
    }
  });
};
