#!/usr/bin/env node
// Uso: cli.js serve | play <magnet|.torrent> | seed <archivo o carpeta>
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Engine } from './src/engine.js';
import { createBridge } from './src/bridge.js';

const env = process.env;
const dir = path.resolve(env.P2P_DIR ?? path.join(os.homedir(), 'P2PShare-motor'));
let [command = 'serve', target] = process.argv.slice(2);
if (!['serve', 'play', 'seed'].includes(command)) {
  console.log('Uso: node cli.js serve | play <magnet o .torrent> | seed <archivo o carpeta>');
  process.exit(1);
}
if (command !== 'serve' && !target) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const question = command === 'play' ? 'Pegá el enlace magnet (o la ruta del .torrent) y apretá Enter:\n> ' : 'Arrastrá acá el archivo que querés compartir y apretá Enter:\n> ';
  target = (await rl.question(question)).trim().replace(/^["']|["']$/g, '');
  rl.close();
  // Al arrastrar un archivo en Mac y Linux, los espacios llegan como "\ ".
  if (process.platform !== 'win32' && !target.startsWith('magnet:')) target = target.replace(/\\(.)/g, '$1');
}

const engine = new Engine({
  dir,
  share: env.P2P_SHARE !== '0',
  uploadLimit: env.P2P_UPLOAD_KBPS ? Number(env.P2P_UPLOAD_KBPS) * 1024 : -1,
  maxConns: Number(env.P2P_MAX_CONNS) || 55,
  trackers: (env.P2P_TRACKERS ?? '').split(',').filter(Boolean),
  persist: command === 'serve', // ver un video no toca la lista guardada del motor
});
engine.on('warning', (error) => env.P2P_DEBUG && console.error('aviso:', error.message));
const stop = async () => {
  setTimeout(() => process.exit(0), 3000).unref();
  await engine.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

if (command === 'seed') {
  // Se comparte el original donde está: no se copia ni se expone por la API.
  const torrent = engine.client.seed(path.resolve(target), { announce: engine.trackers }, (t) => {
    const out = path.join(dir, `${t.name.replace(/[^\p{L}\p{N} ._-]/gu, '_')}.torrent`);
    fs.writeFileSync(out, t.torrentFile);
    console.log(`\nCompartiendo "${t.name}". Dejá esta ventana abierta.\n\nMagnet:\n${t.magnetURI}\n\nArchivo .torrent: ${out}\n`);
    setInterval(() => process.stdout.write(`\rpeers: ${t.numPeers}  subida: ${(t.uploadSpeed / 1e6).toFixed(1)} MB/s   `), 1000);
  });
  torrent.on('error', (error) => {
    console.error(`No se pudo compartir: ${error.message}`);
    process.exit(1);
  });
} else {
  // El token se guarda para que las apps integradas no tengan que volver a configurarse.
  const tokenFile = path.join(engine.stateDir, 'token');
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  const token = env.P2P_TOKEN ?? fs.readFileSync(tokenFile, 'utf8').trim();
  const server = createBridge(engine, { token, origins: (env.P2P_ORIGINS ?? '').split(',').filter(Boolean) });
  // Para ver un video sirve cualquier puerto libre; así no choca con un motor ya abierto.
  const port = Number(env.P2P_PORT ?? (command === 'serve' ? 3900 : 0));
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? `El puerto ${port} ya está en uso: ¿el motor ya está abierto?` : error.message);
    process.exit(1);
  });
  if (command === 'serve') await engine.restore();
  server.listen(port, '127.0.0.1', async () => {
    const api = `http://127.0.0.1:${server.address().port}/v1`;
    if (command === 'serve') {
      console.log(`\nMotor P2P listo.\nAPI:   ${api}\nToken: el que está en ${tokenFile}\n\nPara salir: Ctrl+C`);
      return;
    }
    const call = async (route, body) => {
      const res = await fetch(api + route, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error.message);
      return json;
    };
    try {
      const source = /^(magnet:|[0-9a-f]{40}$)/i.test(target) ? { magnet: target } : { torrent: fs.readFileSync(target).toString('base64') };
      console.log('\nBuscando el contenido… (puede tardar unos minutos)');
      const { id } = await call('/sessions', source);
      await engine.ready(id, 10 * 60 * 1000);
      const { files } = await call(`/sessions/${id}/files`);
      const video = files.filter((f) => f.media).sort((a, b) => b.size - a.size)[0];
      if (!video) throw new Error('Ese torrent no tiene video ni audio.');
      const { url } = await call(`/sessions/${id}/stream`, { file: video.index });
      console.log(`\n${video.name}\n\nAbrí esta dirección en VLC (Medio → Abrir ubicación de red):\n\n${url}\n\nLo que se va bajando queda en:\n${path.join(dir, id)}\n\nDejá esta ventana abierta. Para salir: Ctrl+C\n`);
      setInterval(() => {
        const s = engine.status(id);
        process.stdout.write(`\rpeers: ${s.peers}  bajada: ${(s.downloadSpeed / 1e6).toFixed(1)} MB/s  búfer: ${s.buffer.state} ${Math.round(s.buffer.seconds ?? 0)} s      `);
      }, 1000);
    } catch (error) {
      console.error(`\n${error.message}`);
      await engine.close();
      process.exit(1);
    }
  });
}
