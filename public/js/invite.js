// Enlaces de invitación: #r=<código>&k=<secreto>
// El secreto va después del "#", así que el navegador nunca se lo manda al servidor.
import { fromBase64Url, toBase64Url } from './util.js';
import { ROOM_CODE_RE } from './words.js';

export function inviteHash(room, secret) {
  return secret ? `#r=${room}&k=${toBase64Url(secret)}` : `#r=${room}`;
}

/** Acepta un código ("tigre faro nube 42"), un enlace completo o solo su "#…". */
export function parseInvite(input) {
  let code = String(input ?? '').trim();
  let secret = null;
  const hash = code.indexOf('#');
  if (hash >= 0) {
    const params = new URLSearchParams(code.slice(hash + 1));
    code = params.get('r') ?? '';
    try {
      const bytes = fromBase64Url(params.get('k') ?? '');
      if (bytes.length === 16) secret = bytes;
    } catch {
      // enlace cortado o mal copiado: se pedirá comparar el número
    }
  }
  const room = code.trim().toLowerCase().replace(/\s+/g, '-');
  return ROOM_CODE_RE.test(room) ? { room, secret } : null;
}
