// WebTorrent baja cosas de direcciones que vienen dentro del magnet o del torrent (xs= y semillas
// web), o sea, elegidas por un desconocido. Acá se aceptan solo por HTTPS y a nombres públicos,
// también después de cada redirección: así un enlace no puede hacer que la PC le hable al router u
// otros equipos de la casa. Hay que importarlo antes que webtorrent, que se queda con fetch al cargar.

const LOCAL_NAMES = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|home\.arpa)$/;

export function safeWebUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  // Sin direcciones numéricas (URL ya convierte formas raras como 0x7f000001 a 127.0.0.1).
  return url.protocol === 'https:' && !url.username && !url.password
    && host.includes('.') && !host.startsWith('[') && !/^[\d.]+$/.test(host) && !LOCAL_NAMES.test(host);
}

export async function guardedFetch(fetch, url, init) {
  for (let hop = 0; hop < 5; hop++) {
    // Con HTTPS, un nombre público que apunte a la red de casa falla en el certificado, sin enviar nada.
    if (!safeWebUrl(url)) throw new Error(`Dirección web no permitida: ${url}`);
    const res = await fetch(url, { ...init, redirect: 'manual' });
    if (res.status < 300 || res.status > 399) return res;
    await res.body?.cancel();
    url = new URL(res.headers.get('location'), url).href;
  }
  throw new Error('Demasiadas redirecciones');
}

const original = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const agent = String(init?.headers?.['user-agent'] ?? '');
  const url = String(input?.url ?? input);
  // Los anuncios a trackers (llevan info_hash) quedan como estaban: sirven también en la red local.
  if (!agent.startsWith('WebTorrent/') || /[?&]info_hash=/.test(url)) return original(input, init);
  return guardedFetch(original, url, init);
};
