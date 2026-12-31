// Utilidades compartidas. Funcionan igual en el navegador y en Node (para las pruebas).

export const textEncoder = new TextEncoder();
export const textDecoder = new TextDecoder();

export function concatBytes(...parts) {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function fromBase64Url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('base64 inválido');
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Comparación en tiempo constante (para verificar firmas HMAC). */
export function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function randomUint32() {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}

/** Entero uniforme en [0, max), sin sesgo. */
export function randomInt(max) {
  const limit = 0x100000000 - (0x100000000 % max);
  let n;
  do n = randomUint32();
  while (n >= limit);
  return n % max;
}

export async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

const decimal = (value) => value.toFixed(1).replace('.', ',');

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${decimal(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${decimal(bytes / 1024 ** 2)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2).replace('.', ',')} GB`;
}

export function formatDuration(seconds) {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/**
 * Deja un nombre de archivo seguro para guardar en cualquier sistema.
 * El nombre viene de la otra persona, así que no se confía en él: se quitan
 * caracteres de control, las marcas que invierten el texto (se usan para
 * disfrazar "virus.exe" como si fuera un .txt) y los separadores de carpeta.
 */
export function cleanFileName(name, fallback = 'archivo') {
  let clean = String(name ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  if (!clean) return fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(clean)) clean = `_${clean}`;
  if (clean.length > 180) {
    const dot = clean.lastIndexOf('.');
    const extension = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : '';
    clean = clean.slice(0, 180 - extension.length) + extension;
  }
  return clean;
}

/** Igual que cleanFileName, pero conservando las carpetas ("fotos/2024/a.jpg"). */
export function cleanRelativePath(path, fallback = 'archivo') {
  const parts = String(path ?? '')
    .split(/[\\/]+/)
    .filter((part) => part && part !== '.' && part !== '..')
    .map((part) => cleanFileName(part));
  return parts.join('/') || fallback;
}
