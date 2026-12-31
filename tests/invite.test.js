import test from 'node:test';
import assert from 'node:assert/strict';
import { inviteHash, parseInvite } from '../public/js/invite.js';
import { generateRoomCode, ROOM_CODE_RE, WORDS } from '../public/js/words.js';

const secret = Uint8Array.from({ length: 16 }, (_, i) => i);

test('el enlace lleva el código y el secreto, y se vuelven a leer', () => {
  const hash = inviteHash('tigre-faro-nube-42', secret);
  for (const input of [hash, `https://ejemplo.org/${hash}`, `  http://localhost:3000/${hash}  `]) {
    const invite = parseInvite(input);
    assert.equal(invite.room, 'tigre-faro-nube-42');
    assert.deepEqual([...invite.secret], [...secret]);
  }
});

test('un código escrito a mano vale con espacios y mayúsculas, sin secreto', () => {
  assert.deepEqual(parseInvite(' Tigre faro  nube 42 '), { room: 'tigre-faro-nube-42', secret: null });
});

test('un enlace mal copiado no se toma como secreto válido', () => {
  assert.equal(parseInvite('#r=tigre-faro-nube-42&k=AAAA').secret, null);
  assert.equal(parseInvite('#r=tigre-faro-nube-42&k=%%%').secret, null);
});

test('lo que no es un código se rechaza', () => {
  for (const input of ['', null, 'ab', '#otra-cosa', 'https://ejemplo.org/', 'código con ñ']) {
    assert.equal(parseInvite(input), null, String(input));
  }
});

test('los códigos generados son válidos y variados', () => {
  const codes = new Set(Array.from({ length: 200 }, generateRoomCode));
  assert.ok(codes.size > 190);
  for (const code of codes) assert.match(code, ROOM_CODE_RE);
  assert.equal(new Set(WORDS).size, WORDS.length, 'no hay palabras repetidas');
});
