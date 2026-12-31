import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { buildZip, crc32, zipFits } from '../public/js/zip.js';
import { cleanFileName, cleanRelativePath, formatBytes } from '../public/js/util.js';
import { randomData, textData } from './helpers.js';

// Lector mínimo de ZIP: recorre el directorio central y devuelve nombre → datos.
function readZip(buffer) {
  const end = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(end), 0x06054b50, 'falta el final del ZIP');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50);
    const crc = buffer.readUInt32LE(at + 16);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(buffer.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, start + size);
    assert.equal(crc32(data), crc, `CRC de ${name}`);
    files.set(name, data);
    at += 46 + nameLength;
  }
  return files;
}

test('CRC32 coincide con los valores conocidos, también por partes', () => {
  const bytes = new TextEncoder().encode('123456789');
  assert.equal(crc32(bytes), 0xcbf43926);
  assert.equal(crc32(bytes.subarray(4), crc32(bytes.subarray(0, 4))), 0xcbf43926);
  if (zlib.crc32) {
    const big = randomData(100_000);
    assert.equal(crc32(big), zlib.crc32(big));
  }
});

test('el ZIP conserva carpetas, tildes y contenidos', async () => {
  const contents = [
    ['fotos/2024/playa ñandú.jpg', randomData(70_000)],
    ['notas.txt', textData(5000)],
    ['notas.txt', textData(10)],
    ['vacío', new Uint8Array(0)],
  ];
  const entries = contents.map(([path, data]) => ({ path, blob: new Blob([data]), size: data.length, crc: crc32(data) }));
  const files = readZip(Buffer.from(await buildZip(entries).arrayBuffer()));
  assert.deepEqual([...files.keys()], ['fotos/2024/playa ñandú.jpg', 'notas.txt', 'notas (2).txt', 'vacío']);
  assert.deepEqual(new Uint8Array(files.get('fotos/2024/playa ñandú.jpg')), contents[0][1]);
});

test('las rutas peligrosas no pueden salirse de la carpeta', async () => {
  const data = new TextEncoder().encode('x');
  const entry = (path) => ({ path, blob: new Blob([data]), size: 1, crc: crc32(data) });
  const files = readZip(Buffer.from(await buildZip([entry('../../etc/passwd'), entry('C:\\Windows\\a.dll'), entry('/raiz')]).arrayBuffer()));
  assert.deepEqual([...files.keys()], ['etc/passwd', 'C_/Windows/a.dll', 'raiz']);
});

test('rechaza lo que no entra en un ZIP clásico', () => {
  assert.equal(zipFits([{ path: 'a', size: 5 * 1024 ** 3 }]), false);
  assert.equal(zipFits([{ path: 'a', size: 100 }]), true);
});

test('los nombres de archivo que llegan se limpian', () => {
  assert.equal(cleanFileName('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
  assert.equal(cleanFileName('factura\u202egpj.exe'), 'facturagpj.exe');
  assert.equal(cleanFileName('..'), 'archivo');
  assert.equal(cleanFileName('CON.txt'), '_CON.txt');
  assert.equal(cleanFileName('a'.repeat(300) + '.pdf').length, 180);
  assert.ok(cleanFileName('a'.repeat(300) + '.pdf').endsWith('.pdf'));
  assert.equal(cleanRelativePath('a//./b/../c'), 'a/b/c');
  assert.equal(formatBytes(1536), '1,5 KB');
});
