import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Handshake, HandshakeError, makeProof, checkProof } from '../public/js/handshake.js';
import { toBase64Url, randomBytes, sha256 } from '../public/js/util.js';

async function run(a = new Handshake({ role: 'initiator', room: 'sala-uno' }), b = new Handshake({ role: 'responder', room: 'sala-uno' })) {
  const hs1 = await a.start();
  await b.start();
  const { reply: hs2 } = await b.receive(hs1);
  const { reply: hs3, result: resultA } = await a.receive(hs2);
  const { result: resultB } = await b.receive(hs3);
  return { resultA, resultB, hs1, hs2, hs3 };
}

test('los dos lados obtienen el mismo código y claves cruzadas que funcionan', async () => {
  const { resultA, resultB } = await run();
  assert.match(resultA.sas, /^\d{6}$/);
  assert.equal(resultA.sas, resultB.sas);
  assert.deepEqual(resultA.resumeSecret, resultB.resumeSecret);
  const iv = randomBytes(12);
  const data = new TextEncoder().encode('hola');
  for (const [from, to] of [[resultA, resultB], [resultB, resultA]]) {
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, from.sendKey, data);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, to.receiveKey, cipher);
    assert.equal(new TextDecoder().decode(plain), 'hola');
  }
  // Cada sentido usa su propia clave: un mensaje no se puede reflejar a quien lo envió.
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, resultA.sendKey, data);
  await assert.rejects(crypto.subtle.decrypt({ name: 'AES-GCM', iv }, resultA.receiveKey, cipher));
});

test('el primer mensaje solo lleva el compromiso, no la clave', async () => {
  const { hs1 } = await run();
  assert.deepEqual(Object.keys(hs1).sort(), ['commit', 't', 'v']);
});

test('si la clave revelada no es la comprometida, se rechaza', async () => {
  const a = new Handshake({ role: 'initiator', room: 'x-sala' });
  const b = new Handshake({ role: 'responder', room: 'x-sala' });
  const hs1 = await a.start();
  await b.start();
  await b.receive(hs1);
  const other = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', other.publicKey)));
  await assert.rejects(b.receive({ t: 'hs3', pub }), HandshakeError);
});

test('mensajes fuera de orden o de otra versión se rechazan', async () => {
  const b = new Handshake({ role: 'responder', room: 'x-sala' });
  await assert.rejects(b.receive({ t: 'hs3', pub: 'AAAA' }), HandshakeError);
  const c = new Handshake({ role: 'responder', room: 'x-sala' });
  await assert.rejects(c.receive({ t: 'hs1', v: 2, commit: 'AAAA' }), /versión/);
});

test('las firmas solo valen para su secreto, su papel y su conexión', async () => {
  const secret = randomBytes(16);
  const transcript = await sha256(randomBytes(8));
  const proof = await makeProof(secret, 'link', 'initiator', transcript);
  assert.ok(await checkProof(secret, 'link', 'initiator', transcript, proof));
  assert.ok(!(await checkProof(randomBytes(16), 'link', 'initiator', transcript, proof)));
  assert.ok(!(await checkProof(secret, 'link', 'responder', transcript, proof)));
  assert.ok(!(await checkProof(secret, 'resume', 'initiator', transcript, proof)));
  assert.ok(!(await checkProof(secret, 'link', 'initiator', await sha256(randomBytes(8)), proof)));
  assert.ok(!(await checkProof(secret, 'link', 'initiator', transcript, null)));
  assert.ok(!(await checkProof(secret, 'link', 'initiator', transcript, '***')));
});

test('un intermediario queda al descubierto: los dos lados ven códigos y firmas distintas', async () => {
  // El intermediario hace un acuerdo con cada lado por separado.
  const left = await run(new Handshake({ role: 'initiator', room: 'sala-uno' }), new Handshake({ role: 'responder', room: 'sala-uno' }));
  const right = await run(new Handshake({ role: 'initiator', room: 'sala-uno' }), new Handshake({ role: 'responder', room: 'sala-uno' }));
  assert.notEqual(left.resultA.sas, right.resultB.sas);
  const secret = randomBytes(16);
  const proof = await makeProof(secret, 'link', 'initiator', left.resultA.transcript);
  assert.ok(!(await checkProof(secret, 'link', 'initiator', right.resultB.transcript, proof)));
});
