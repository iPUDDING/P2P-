// Decide qué piezas urgen. Funciones puras: no tocan la red.

export const DEFAULT_BITRATE = 8_000_000 / 8; // bytes/s cuando no se conoce el real
const URGENT_STEPS = 8;

/** Segundos que conviene tener por delante según cómo viene la descarga. */
export function targetSeconds(speed, bitrate) {
  if (speed >= bitrate * 3) return 20;
  if (speed >= bitrate * 1.5) return 40;
  return 90;
}

/**
 * Selecciones de piezas para un archivo.
 * positions: bytes (dentro del archivo) que se están reproduciendo ahora.
 * Devuelve [{from, to, priority}]: lo urgente en escalones de prioridad descendente
 * (así llega en orden) y el archivo entero con prioridad 0 (rarest-first).
 */
export function plan({ fileOffset, fileLength, pieceLength, positions, bitrate = DEFAULT_BITRATE, speed = 0, maxWindow = 256 * 1024 * 1024 }) {
  if (!fileLength) return [];
  const piece = (byte) => Math.floor((fileOffset + byte) / pieceLength);
  const last = piece(fileLength - 1);
  const windowBytes = Math.min(maxWindow, Math.max(pieceLength * URGENT_STEPS, bitrate * targetSeconds(speed, bitrate)));
  const out = [{ from: piece(0), to: last, priority: 0 }];
  for (const position of positions) {
    const start = piece(Math.min(Math.max(position, 0), fileLength - 1));
    const end = piece(Math.min(fileLength - 1, position + windowBytes));
    const size = Math.max(1, Math.ceil((end - start + 1) / URGENT_STEPS));
    for (let from = start, step = 0; from <= end; from += size, step++) {
      out.push({ from, to: Math.min(end, from + size - 1), priority: 100 - step });
    }
  }
  return out;
}

/** Bytes seguidos ya verificados a partir de `position`. */
export function contiguousBytes({ fileOffset, fileLength, pieceLength, position, has }) {
  if (position >= fileLength) return 0;
  let index = Math.floor((fileOffset + position) / pieceLength);
  const last = Math.floor((fileOffset + fileLength - 1) / pieceLength);
  while (index <= last && has(index)) index++;
  return Math.max(0, Math.min(fileLength, index * pieceLength - fileOffset) - position);
}

/** Estado del búfer. `previous` permite distinguir recuperación de arranque. */
export function bufferState({ seconds, remainingSeconds, peers, complete, previous, startSeconds = 5, lowSeconds = 3, stableSeconds = 15 }) {
  if (complete || seconds >= remainingSeconds) return 'stable';
  const started = ['ready', 'stable', 'low', 'recovering', 'no_sources'].includes(previous);
  if (seconds < lowSeconds && peers === 0) return 'no_sources';
  if (!started) return seconds >= startSeconds ? 'ready' : 'preparing';
  if (seconds < lowSeconds) return 'low';
  if (seconds >= stableSeconds) return 'stable';
  return previous === 'low' || previous === 'recovering' || previous === 'no_sources' ? 'recovering' : 'ready';
}
