import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../public/js/storage.js';
import { KIND_CHUNK } from '../public/js/session.js';
import { chunkSizeFor, gzip, isFinished } from '../public/js/transfer.js';
import {
  connectPeers, createPeer, until, sleep, fileFrom, randomData, textData, sameContent, items,
} from './helpers.js';

async function connected(options = {}) {
  const a = createPeer(options);
  const b = createPeer(options);
  const channels = await connectPeers(a, b, options);
  return { a, b, channels };
}
const received = (peer) => items(peer.manager.receives);
const sent = (peer) => items(peer.manager.sends);
const allDone = (a, b, count) => () =>
  sent(a).length === count && sent(a).every((i) => i.state === 'done') &&
  received(b).length === count && received(b).every((i) => i.state === 'done');

test('archivos de todos los tamaños llegan idénticos (incluido el de 0 bytes)', async () => {
  const chunk = chunkSizeFor(65536);
  const { a, b } = await connected({ chunkSize: chunk });
  const sizes = [0, 1, chunk - 1, chunk, chunk + 1, 5 * chunk, 3_000_000];
  const data = sizes.map((size) => randomData(size));
  a.manager.addFiles(data.map((bytes, i) => ({ file: fileFrom(bytes, `f${i}.bin`) })));
  await until(allDone(a, b, sizes.length));
  for (let i = 0; i < sizes.length; i++) {
    assert.ok(await sameContent(received(b)[i].blob, data[i]), `archivo de ${sizes[i]} bytes`);
    assert.equal(received(b)[i].name, `f${i}.bin`);
  }
});

test('funciona en los dos sentidos a la vez', async () => {
  const { a, b } = await connected();
  const one = randomData(4_000_000);
  const two = randomData(3_000_000);
  a.manager.addFiles([{ file: fileFrom(one, 'uno.bin') }]);
  b.manager.addFiles([{ file: fileFrom(two, 'dos.bin') }]);
  await until(() => sent(a)[0]?.state === 'done' && sent(b)[0]?.state === 'done');
  assert.ok(await sameContent(received(b)[0].blob, one));
  assert.ok(await sameContent(received(a)[0].blob, two));
});

test('conserva la ruta de la carpeta', async () => {
  const { a, b } = await connected();
  a.manager.addFiles([{ file: fileFrom('x', 'a.txt'), path: 'fotos/2024/a.txt' }]);
  await until(allDone(a, b, 1));
  assert.equal(received(b)[0].path, 'fotos/2024/a.txt');
});

test('con compresión, un texto llega idéntico y viaja mucho menos', async () => {
  const { a, b, channels } = await connected({ compression: 'always' });
  const data = textData(2_000_000);
  a.manager.addFiles([{ file: fileFrom(data, 'notas.txt', 'text/plain') }]);
  await until(allDone(a, b, 1));
  assert.ok(await sameContent(received(b)[0].blob, data));
  const wire = channels[0].sentFrames.reduce((total, size) => total + size, 0);
  assert.ok(wire < data.length / 5, `viajaron ${wire} bytes`);
});

test('datos que no se comprimen van tal cual aunque se llamen .txt', async () => {
  const { a, b, channels } = await connected({ compression: 'always' });
  const data = randomData(2_000_000);
  a.manager.addFiles([{ file: fileFrom(data, 'ruido.txt', 'text/plain') }]);
  await until(allDone(a, b, 1));
  assert.ok(await sameContent(received(b)[0].blob, data));
  assert.equal(sent(a)[0].compressedChunks, 0);
  assert.equal(sent(a)[0].compressible, false, 'deja de intentarlo');
  assert.ok(channels[0].sentFrames.every((size) => size <= 262144));
});

test('en automático comprime solo cuando la red es lenta', async () => {
  const slow = await connected({ rate: 3 * 1024 * 1024 });
  const data = textData(12_000_000);
  slow.a.manager.addFiles([{ file: fileFrom(data, 'datos.csv') }]);
  await until(allDone(slow.a, slow.b, 1), { timeout: 20000 });
  assert.ok(sent(slow.a)[0].compressedChunks > 0, 'comprimió en la red lenta');
  assert.ok(await sameContent(received(slow.b)[0].blob, data));

  const fast = await connected();
  fast.a.manager.addFiles([{ file: fileFrom(data, 'datos.csv') }]);
  await until(allDone(fast.a, fast.b, 1), { timeout: 20000 });
  assert.equal(sent(fast.a)[0].compressedChunks, 0, 'no comprimió en la red rápida');
});

test('cancelar un envío a mitad de camino no frena a los siguientes', async () => {
  const { a, b } = await connected({ rate: 8 * 1024 * 1024 });
  const big = randomData(6_000_000);
  const small = randomData(100_000);
  const [first] = a.manager.addFiles([{ file: fileFrom(big, 'grande.bin') }, { file: fileFrom(small, 'chico.bin') }]);
  await until(() => received(b)[0]?.transferred > 500_000);
  a.manager.cancel(first.key);
  await until(() => sent(a)[1].state === 'done');
  assert.equal(first.state, 'cancelled');
  assert.equal(received(b)[0].state, 'cancelled');
  assert.equal(received(b)[0].blob, null);
  assert.ok(await sameContent(received(b)[1].blob, small));
});

test('quien recibe también puede cancelar', async () => {
  const { a, b } = await connected({ rate: 8 * 1024 * 1024 });
  a.manager.addFiles([{ file: fileFrom(randomData(6_000_000), 'grande.bin') }]);
  await until(() => received(b)[0]?.transferred > 500_000);
  b.manager.cancel(received(b)[0].key);
  await until(() => sent(a)[0].state === 'cancelled');
  assert.equal(sent(a)[0].error, 'peer');
  assert.equal(a.session.isOpen, true);
});

test('quitar un envío terminado no borra el archivo en quien lo recibió', async () => {
  const { a, b } = await connected();
  const data = randomData(1000);
  const [item] = a.manager.addFiles([{ file: fileFrom(data, 'x.bin') }]);
  await until(allDone(a, b, 1));
  a.manager.cancel(item.key); // el botón ✕ de algo ya enviado
  await sleep(50);
  assert.equal(a.manager.sends.size, 0);
  assert.equal(received(b).length, 1);
  assert.ok(await sameContent(received(b)[0].blob, data));
});

test('pausar deja pasar a los demás y reanudar termina bien', async () => {
  const { a, b } = await connected({ rate: 8 * 1024 * 1024 });
  const big = randomData(5_000_000);
  const [first] = a.manager.addFiles([{ file: fileFrom(big, 'grande.bin') }, { file: fileFrom('hola', 'nota.txt') }]);
  await until(() => received(b)[0]?.transferred > 500_000);
  a.manager.pause(first.key);
  await until(() => sent(a)[1].state === 'done');
  await until(() => received(b)[0].peerPaused);
  await sleep(800); // lo que ya estaba en el búfer de salida todavía llega
  const frozen = received(b)[0].transferred;
  await sleep(150);
  assert.equal(received(b)[0].transferred, frozen);
  assert.equal(received(b)[0].peerPaused, true);
  assert.notEqual(first.state, 'done');
  a.manager.resume(first.key);
  await until(() => first.state === 'done');
  assert.ok(await sameContent(received(b)[0].blob, big));
});

test('si se corta y vuelve la misma persona, sigue desde donde estaba', async () => {
  const { a, b, channels } = await connected({ rate: 8 * 1024 * 1024 });
  const data = randomData(8_000_000);
  const [item] = a.manager.addFiles([{ file: fileFrom(data, 'grande.bin') }]);
  await until(() => received(b)[0]?.transferred > 3_000_000);
  const previous = [a.events.ready.resumeSecret, b.events.ready.resumeSecret];
  channels[0].cut();
  await until(() => !a.manager.online && !b.manager.online);
  const already = received(b)[0].transferred;

  const again = await connectPeers(a, b, { previous, rate: 8 * 1024 * 1024 });
  await until(() => item.state === 'done');
  assert.ok(await sameContent(received(b)[0].blob, data));
  assert.equal(received(b).length, 1);
  const resent = again[0].sentFrames.reduce((total, size) => total + size, 0);
  assert.ok(resent < data.length - already + 1_000_000, `reenvió ${resent}, ya había ${already}`);
});

test('lo cancelado sin conexión se avisa al volver', async () => {
  const { a, b, channels } = await connected({ rate: 8 * 1024 * 1024 });
  const [item] = a.manager.addFiles([{ file: fileFrom(randomData(6_000_000), 'grande.bin') }]);
  await until(() => received(b)[0]?.transferred > 500_000);
  const previous = [a.events.ready.resumeSecret, b.events.ready.resumeSecret];
  channels[0].cut();
  await until(() => !a.manager.online);
  a.manager.cancel(item.key);
  await connectPeers(a, b, { previous });
  await until(() => received(b)[0].state === 'cancelled');
});

test('si se conecta otra persona, lo pendiente no se le manda solo', async () => {
  const { a, b, channels } = await connected({ rate: 4 * 1024 * 1024 });
  const data = randomData(3_000_000);
  a.manager.addFiles([{ file: fileFrom(data, 'privado.bin') }, { file: fileFrom('2', 'en-cola.txt') }]);
  await until(() => received(b)[0]?.transferred > 500_000);
  channels[0].cut();

  const stranger = createPeer();
  await connectPeers(a, stranger);
  await sleep(100);
  assert.deepEqual(sent(a).map((i) => i.state), ['interrupted', 'interrupted']);
  assert.equal(stranger.manager.receives.size, 0);

  // Reenviar es una decisión explícita.
  a.manager.retry(sent(a)[0].key);
  await until(() => received(stranger)[0]?.state === 'done');
  assert.ok(await sameContent(received(stranger)[0].blob, data));
});

test('si quien recibe no puede guardar, quien envía se entera y puede seguir', async () => {
  class FullStore extends MemoryStore {
    async create(name) {
      const sink = await super.create(name);
      let total = 0;
      return {
        ...sink,
        write: async (bytes) => {
          total += bytes.length;
          if (total > 1_000_000) throw new DOMException('lleno', 'QuotaExceededError');
          return sink.write(bytes);
        },
      };
    }
  }
  const a = createPeer();
  const b = createPeer({ store: new FullStore() });
  await connectPeers(a, b);
  a.manager.addFiles([{ file: fileFrom(randomData(3_000_000), 'no-entra.bin') }, { file: fileFrom('si', 'si.txt') }]);
  await until(() => sent(a)[1]?.state === 'done');
  assert.equal(sent(a)[0].state, 'error');
  assert.equal(sent(a)[0].error, 'space');
  assert.equal(received(b)[0].state, 'error');
});

/** Almacén cuyo disco tarda: escribe en orden, con demora, y puede fallar en un bloque. */
function slowStore({ failAt = Infinity, delay = 1 } = {}) {
  const store = new MemoryStore();
  const stats = { queued: 0, maxQueued: 0 };
  return {
    stats,
    create: async (name) => {
      const sink = await store.create(name);
      let chain = Promise.resolve();
      let count = 0;
      return {
        write: (bytes) => {
          const copy = bytes.slice();
          const index = count++;
          stats.queued += copy.length;
          stats.maxQueued = Math.max(stats.maxQueued, stats.queued);
          const done = chain.then(async () => {
            await sleep(delay);
            stats.queued -= copy.length;
            if (index === failAt) throw new Error('el disco falló');
            await sink.write(copy);
          });
          chain = done.catch(() => {});
          return done;
        },
        close: async () => {
          await chain;
          return sink.close();
        },
        abort: () => sink.abort(),
      };
    },
  };
}

test('con un disco lento llega entero y no se acumula todo en memoria', async () => {
  const store = slowStore({ delay: 2 });
  const a = createPeer();
  const b = createPeer({ store });
  await connectPeers(a, b);
  const data = randomData(24_000_000);
  a.manager.addFiles([{ file: fileFrom(data, 'grande.bin') }]);
  await until(() => sent(a)[0]?.state === 'done', { timeout: 30000 });
  assert.ok(await sameContent(received(b)[0].blob, data));
  assert.ok(store.stats.maxQueued > 1_000_000, 'escribe por adelantado');
  assert.ok(store.stats.maxQueued <= 9 * 1024 * 1024, `demasiado en espera: ${store.stats.maxQueued}`);
});

test('un fallo al guardar el último bloque no se da por recibido', async () => {
  const data = randomData(200_000);
  const a = createPeer();
  const b = createPeer({ store: slowStore({ failAt: 3, delay: 20 }) });
  await connectPeers(a, b, { chunkSize: 60_000 });
  a.manager.addFiles([{ file: fileFrom(data, 'casi.bin') }]);
  await until(() => isFinished(sent(a)[0] ?? {}));
  assert.equal(sent(a)[0].state, 'error');
  assert.equal(sent(a)[0].error, 'write');
  assert.equal(received(b)[0].state, 'error');
  assert.equal(received(b)[0].blob, null);
});

test('si el archivo no se puede leer, se marca y sigue con el resto', async () => {
  const { a, b } = await connected();
  const broken = {
    name: 'movido.bin',
    size: 1000,
    type: '',
    slice: () => ({ arrayBuffer: async () => { throw new DOMException('no', 'NotReadableError'); } }),
  };
  a.manager.addFiles([{ file: broken }, { file: fileFrom('ok', 'ok.txt') }]);
  await until(() => sent(a)[1]?.state === 'done');
  assert.equal(sent(a)[0].state, 'error');
  assert.equal(sent(a)[0].error, 'read');
  await until(() => isFinished(received(b)[0]));
  assert.equal(received(b)[0].state, 'cancelled');
});

test('un bloque comprimido que se expande de más corta la sesión', async () => {
  const { a, b } = await connected({ chunkSize: 4096 });
  await a.session.sendControl({ c: 'offer', id: 7, name: 'bomba', size: 4096, chunkSize: 4096 });
  await until(() => received(b).length === 1);
  const header = new Uint8Array(9);
  new DataView(header.buffer).setUint32(0, 7);
  header[8] = 1;
  const bomb = await gzip(new Uint8Array(20_000_000));
  await a.session.sendFrame(await a.session.seal(KIND_CHUNK, header, bomb));
  await until(() => b.events.closed);
  assert.equal(b.events.closed, 'protocol');
});

test('cientos de archivos chicos', async () => {
  const { a, b } = await connected();
  const files = Array.from({ length: 300 }, (_, i) => ({ file: fileFrom(`contenido ${i}`, `n${i}.txt`), path: `d/n${i}.txt` }));
  a.manager.addFiles(files);
  await until(allDone(a, b, 300), { timeout: 20000 });
  assert.equal(await received(b)[299].blob.text(), 'contenido 299');
});

test('el mensaje de texto aparece en los dos lados', async () => {
  const { a, b } = await connected();
  await a.manager.sendText('hola');
  await until(() => b.texts.length === 1);
  assert.equal(a.texts[0].mine, true);
  assert.equal(b.texts[0].mine, false);
});
