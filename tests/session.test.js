import { test } from 'node:test';
import assert from 'node:assert/strict';
import { channelPair, createPeer, until, sleep } from './helpers.js';

function pair(options = {}) {
  const a = createPeer();
  const b = createPeer();
  const [channelA, channelB] = channelPair();
  a.connect(channelA, 'initiator', options.a);
  b.connect(channelB, 'responder', options.b);
  return { a, b, channelA, channelB };
}
const secret = () => crypto.getRandomValues(new Uint8Array(16));

test('con el enlace o QR quedan verificados solos', async () => {
  const linkSecret = secret();
  const { a, b } = pair({ a: { linkSecret }, b: { linkSecret } });
  await until(() => a.events.ready && b.events.ready);
  assert.equal(a.events.ready.method, 'link');
  assert.equal(b.events.ready.method, 'link');
  assert.equal(a.events.verify, null);
  assert.equal(a.events.sas, b.events.sas);
});

test('escribiendo el código a mano hay que confirmar los 6 números en los dos lados', async () => {
  const { a, b } = pair({ a: { linkSecret: secret() } });
  await until(() => a.events.verify && b.events.verify);
  assert.equal(a.events.verify.sas, b.events.verify.sas);
  assert.equal(a.events.verify.mismatch, false);
  await a.session.confirmSas();
  await sleep(30);
  assert.equal(a.events.ready, null, 'con una sola confirmación no alcanza');
  await b.session.confirmSas();
  await until(() => a.events.ready && b.events.ready);
  assert.equal(a.events.ready.method, 'sas');
});

test('un enlace que no corresponde avisa que algo no cuadra', async () => {
  const { a, b } = pair({ a: { linkSecret: secret() }, b: { linkSecret: secret() } });
  await until(() => a.events.verify && b.events.verify);
  assert.equal(a.events.verify.mismatch, true);
  assert.equal(b.events.verify.mismatch, true);
});

test('si alguien dice que los números no coinciden, se corta en los dos lados', async () => {
  const { a, b } = pair();
  await until(() => a.events.verify && b.events.verify);
  await a.session.rejectSas();
  await until(() => b.events.closed);
  assert.equal(a.events.closed, 'rejected');
  assert.equal(b.events.closed, 'rejected-by-peer');
});

test('la misma persona que se reconecta se reconoce sin volver a preguntar', async () => {
  const first = pair();
  await until(() => first.a.events.verify && first.b.events.verify);
  await first.a.session.confirmSas();
  await first.b.session.confirmSas();
  await until(() => first.a.events.ready && first.b.events.ready);
  const previousA = first.a.events.ready.resumeSecret;
  const previousB = first.b.events.ready.resumeSecret;
  first.channelA.cut();

  const second = pair({ a: { previousSecret: previousA }, b: { previousSecret: previousB } });
  await until(() => second.a.events.ready && second.b.events.ready);
  assert.equal(second.a.events.ready.method, 'resume');
  assert.equal(second.a.events.ready.continuity, true);
  assert.equal(second.a.events.verify, null);
});

test('un desconocido no pasa por reconexión', async () => {
  const { a, b } = pair({ a: { previousSecret: secret() } });
  await until(() => a.events.verify && b.events.verify);
  assert.equal(a.events.ready, null);
});

test('una pestaña con la versión anterior se detecta', async () => {
  const b = createPeer();
  const [channelA, channelB] = channelPair();
  b.connect(channelB, 'responder');
  channelA.send(JSON.stringify({ type: 'e2ee-pub', key: 'x' }));
  await until(() => b.events.closed);
  assert.equal(b.events.closed, 'old-version');
});

test('un mensaje alterado en el camino corta la sesión', async () => {
  const linkSecret = secret();
  const { a, b, channelA } = pair({ a: { linkSecret }, b: { linkSecret } });
  await until(() => a.events.ready && b.events.ready);
  channelA.tamper = (data) => {
    const bytes = new Uint8Array(data.slice(0));
    bytes[bytes.length - 1] ^= 1;
    return bytes.buffer;
  };
  await a.manager.sendText('hola');
  await until(() => b.events.closed);
  assert.equal(b.events.closed, 'decrypt');
  assert.equal(b.texts.length, 0);
});

test('antes de verificar no se atiende ningún pedido del otro lado', async () => {
  const { a, b } = pair();
  await until(() => a.events.verify && b.events.verify);
  await a.session.sendControl({ c: 'text', text: 'todavía no' });
  await a.session.sendControl({ c: 'offer', id: 1, size: 3, chunkSize: 1024, name: 'x' });
  await sleep(50);
  assert.equal(b.texts.length, 0);
  assert.equal(b.manager.receives.size, 0);
  assert.equal(b.events.closed, null);
});

test('el texto llega cifrado de un lado al otro', async () => {
  const linkSecret = secret();
  const { a, b, channelA } = pair({ a: { linkSecret }, b: { linkSecret } });
  await until(() => a.events.ready && b.events.ready);
  const seen = [];
  channelA.tamper = (data) => (seen.push(Buffer.from(data).toString('latin1')), data);
  await a.manager.sendText('clave del zip: patito123');
  await until(() => b.texts.length === 1);
  assert.equal(b.texts[0].text, 'clave del zip: patito123');
  assert.ok(seen.every((frame) => !frame.includes('patito123')));
});
