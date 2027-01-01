// Complemento compatible con Stremio (sirve en Stremio y Nuvio): muestra como catálogo los
// videos que están en el motor. Su dirección lleva una clave secreta.
import crypto from 'node:crypto';

const PREFIX = 'p2pshare:';
const BROWSER_VIDEO = /\.(mp4|m4v|webm)$/i; // el resto se abre mejor en VLC o mpv

const hmac = (key, text, length) => crypto.createHmac('sha256', key).update(text).digest('hex').slice(0, length);
export const addonKey = (token) => hmac(token, 'addon', 32);

export const manifest = {
  id: 'app.p2pshare.biblioteca',
  version: '1.0.0',
  name: 'P2P Share',
  description: 'Los videos de tu motor P2P Share en esta computadora',
  types: ['movie'],
  resources: ['catalog', 'meta', 'stream', 'subtitles'],
  idPrefixes: [PREFIX],
  catalogs: [{ type: 'movie', id: 'p2pshare', name: 'P2P Share', extra: [{ name: 'search' }] }],
};

const gigabytes = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

// Lo que tiene datos y al menos un video. El id no revela el infohash: las apps a veces preguntan
// por el mismo id a otros complementos.
function library(engine, key) {
  return engine.list()
    .filter((s) => s.state === 'active' || s.state === 'complete')
    .map((s) => {
      const files = engine.files(s.id);
      return {
        id: PREFIX + hmac(key, s.id, 24), session: s.id, name: s.name,
        videos: files.filter((f) => f.type.startsWith('video/')).sort((a, b) => b.size - a.size),
        subtitles: files.filter((f) => /\.(srt|vtt)$/i.test(f.name)),
      };
    })
    .filter((item) => item.videos.length);
}

const meta = (item) => ({
  id: item.id, type: 'movie', name: item.name,
  description: `${item.videos.length === 1 ? '1 video' : `${item.videos.length} videos`} · ${gigabytes(item.videos.reduce((n, f) => n + f.size, 0))}`,
});

const subtitlesOf = (item, urlFor) => item.subtitles.map((f) => ({
  id: `${item.id}-${f.index}`,
  url: urlFor(item.session, f),
  lang: /[._ -]([a-z]{2,3})\.(srt|vtt)$/i.exec(f.name)?.[1].toLowerCase() ?? 'und',
}));

/**
 * path: partes de la URL después de la clave, por ejemplo ['stream', 'movie', 'p2pshare:ab12.json'].
 * urlFor(sesión, archivo) devuelve la dirección de video. null = no existe.
 */
export function addonResponse(engine, key, path, urlFor) {
  if (path.length === 1 && path[0] === 'manifest.json') return manifest;
  if (path.length < 3 || !path.at(-1).endsWith('.json')) return null;
  const parts = [...path.slice(0, -1), path.at(-1).slice(0, -5)];
  let id;
  try {
    id = decodeURIComponent(parts[2]);
  } catch {
    return null;
  }
  const [resource, type] = parts;
  if (type !== 'movie') return null;
  if (resource === 'catalog') {
    if (id !== 'p2pshare') return null;
    const search = new URLSearchParams(parts[3] ?? '').get('search')?.toLowerCase();
    return { metas: library(engine, key).filter((item) => !search || item.name.toLowerCase().includes(search)).map(meta) };
  }
  const item = library(engine, key).find((candidate) => candidate.id === id);
  if (resource === 'meta') return item ? { meta: meta(item) } : null;
  if (resource === 'subtitles') return { subtitles: item ? subtitlesOf(item, urlFor) : [] };
  if (resource !== 'stream') return null;
  return {
    streams: (item?.videos ?? []).map((f) => ({
      url: urlFor(item.session, f),
      name: 'P2P Share',
      title: `${f.name} · ${gigabytes(f.size)}`,
      subtitles: subtitlesOf(item, urlFor),
      behaviorHints: { notWebReady: !BROWSER_VIDEO.test(f.name), filename: f.name, videoSize: f.size },
    })),
  };
}
