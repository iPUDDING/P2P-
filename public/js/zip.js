// ZIP sin compresión para "Descargar todo". No copia los archivos en memoria:
// el resultado es un Blob armado con las cabeceras y los propios archivos.
import { textEncoder, cleanRelativePath } from './util.js';

// Ocho tablas ("slice-by-8"): el CRC se calcula de a 8 bytes, varias veces más rápido
// que de a uno. Importa porque se calcula a medida que llega cada archivo.
const TABLES = Array.from({ length: 8 }, () => new Uint32Array(256));
const [T0, T1, T2, T3, T4, T5, T6, T7] = TABLES;
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  T0[n] = c >>> 0;
}
for (let t = 1; t < 8; t++) {
  for (let n = 0; n < 256; n++) TABLES[t][n] = (TABLES[t - 1][n] >>> 8) ^ T0[TABLES[t - 1][n] & 0xff];
}

/** CRC32 que se puede ir calculando por partes: crc32(parte2, crc32(parte1)). */
export function crc32(bytes, previous = 0) {
  let c = ~previous;
  let i = 0;
  for (const last = bytes.length - 8; i <= last; i += 8) {
    c ^= bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
    c =
      T7[c & 0xff] ^ T6[(c >>> 8) & 0xff] ^ T5[(c >>> 16) & 0xff] ^ T4[c >>> 24] ^
      T3[bytes[i + 4]] ^ T2[bytes[i + 5]] ^ T1[bytes[i + 6]] ^ T0[bytes[i + 7]];
  }
  for (; i < bytes.length; i++) c = T0[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

const MAX_ENTRIES = 0xffff;
const MAX_BYTES = 0xffffffff; // límite del formato ZIP clásico (4 GB)
const UTF8_FLAG = 0x0800;

/** ¿Entra todo en un ZIP clásico? */
export function zipFits(entries) {
  if (entries.length >= MAX_ENTRIES) return false;
  let total = 22;
  for (const { path, size } of entries) total += 30 + 46 + 2 * (textEncoder.encode(path).length + 8) + size;
  return total < MAX_BYTES;
}

function uniquePath(used, path) {
  let candidate = path;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) {
    const slash = path.lastIndexOf('/');
    const dot = path.lastIndexOf('.');
    const cut = dot > slash + 1 ? dot : path.length;
    candidate = `${path.slice(0, cut)} (${n})${path.slice(cut)}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function dosDateTime(date) {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    day: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function record(size, fields) {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (const [width, value] of fields) {
    if (width === 2) view.setUint16(offset, value, true);
    else view.setUint32(offset, value, true);
    offset += width;
  }
  return bytes;
}

/**
 * @param {{path: string, blob: Blob, size: number, crc: number}[]} entries
 * @returns {Blob}
 */
export function buildZip(entries, date = new Date()) {
  if (!zipFits(entries)) throw new Error('demasiado grande para un ZIP');
  const { time, day } = dosDateTime(date);
  const used = new Set();
  const body = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;
  for (const { path, blob, size, crc } of entries) {
    const name = textEncoder.encode(uniquePath(used, cleanRelativePath(path)));
    const common = [[2, 20], [2, UTF8_FLAG], [2, 0], [2, time], [2, day], [4, crc], [4, size], [4, size], [2, name.length], [2, 0]];
    body.push(record(30, [[4, 0x04034b50], ...common]), name, blob);
    directory.push(
      record(46, [[4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]),
      name,
    );
    offset += 30 + name.length + size;
    directorySize += 46 + name.length;
  }
  const end = record(22, [
    [4, 0x06054b50], [2, 0], [2, 0], [2, entries.length], [2, entries.length],
    [4, directorySize], [4, offset], [2, 0],
  ]);
  return new Blob([...body, ...directory, end], { type: 'application/zip' });
}
