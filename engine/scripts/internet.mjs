// Prueba con internet real: usa el lanzador como una persona, con la película libre Sintel.
// Uso: node scripts/internet.mjs   (VLC=ruta y MPV=ruta para probar además esos reproductores)
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const engineDir = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';
const magnet = 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=udp%3A%2F%2Fexplodie.org%3A6969&tr=wss%3A%2F%2Ftracker.btorrent.xyz&tr=wss%3A%2F%2Ftracker.openwebtorrent.com&ws=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2F&xs=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2Fsintel.torrent';
// Solo con lo que encuentre por DHT y trackers: sin servidor web de respaldo.
const onlyPeers = magnet.replace(/&(ws|xs)=[^&]*/g, '');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'internet-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const report = (ok, text) => {
  if (!ok) failed++;
  console.log(`${ok ? 'BIEN' : 'FALLA'}: ${text}`);
};

async function view(source, name) {
  const start = Date.now();
  const env = { ...process.env, P2P_DIR: path.join(data, name) };
  const child = windows
    ? spawn('cmd.exe', ['/d', '/c', 'torrent-ver-windows.bat'], { cwd: path.join(engineDir, '..'), env })
    : spawn(process.execPath, ['cli.js', 'play'], { cwd: engineDir, env });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  child.stdin.write(`${source}\n`);
  const kill = () => (windows ? spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']) : child.kill('SIGKILL'));
  let url;
  while (!(url = output.match(/http:\/\/127\.0\.0\.1:\d+\/v1\/stream\/\S+/)?.[0])) {
    if (child.exitCode !== null || Date.now() - start > 8 * 60000) {
      kill();
      throw new Error(`no apareció la dirección:\n${output.slice(-1500)}`);
    }
    await sleep(200);
  }
  return { url, kill, alive: () => child.exitCode === null, seconds: (Date.now() - start) / 1000, output: () => output, dir: path.join(data, name) };
}

async function get(url, range) {
  const start = Date.now();
  const res = await fetch(url, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(5 * 60000) });
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, body, seconds: (Date.now() - start) / 1000, headers: res.headers };
}

// Sin spawnSync: bloquearía este proceso y las conexiones abiertas quedarían viejas.
async function player(label, exe, args, expected) {
  if (!exe) return;
  const child = spawn(exe, args, { timeout: 3 * 60000 });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const code = await new Promise((resolve) => child.on('close', (c, signal) => resolve(c ?? signal)));
  const file = args.find((a) => a.startsWith('--logfile='))?.slice(10);
  if (file && fs.existsSync(file)) log += fs.readFileSync(file, 'utf8');
  report(expected.test(log), `${label} (salida ${code})`);
  console.log(log.split('\n').filter((l) => /first picture|AV:|VO:|AO:|error/i.test(l)).slice(0, 8).join('\n') || log.slice(-800));
}

for (const [source, name] of [[magnet, 'completo'], [onlyPeers, 'solo-peers']]) {
  let app;
  try {
    app = await view(source, name);
    report(true, `[${name}] dirección de video lista en ${app.seconds.toFixed(0)} s`);
    const first = await get(app.url, 'bytes=0-1048575');
    report(first.status === 206 && first.body.length === 1048576, `[${name}] primer MB en ${first.seconds.toFixed(1)} s`);
    const last = await get(app.url, 'bytes=-1048576');
    report(last.status === 206 && last.body.length === 1048576, `[${name}] salto al final en ${last.seconds.toFixed(1)} s`);
    if (name === 'completo') {
      const vlc = (at) => ['-I', 'dummy', '--vout=dummy', '--aout=dummy', '--play-and-exit', `--start-time=${at}`, '--run-time=8', '-vv',
        ...(windows ? ['--file-logging', `--logfile=${path.join(data, `vlc${at}.log`)}`] : []), app.url];
      await player('VLC reproduce desde el comienzo', process.env.VLC, vlc(0), /Received first picture/);
      await player('VLC salta al minuto 8', process.env.VLC, vlc(480), /Received first picture/);
      await player('mpv reproduce desde el minuto 5', process.env.MPV, ['--vo=null', '--ao=null', '--start=300', '--length=8', app.url], /AV: 00:05:0[5-9]/);
      const all = await get(app.url);
      const id = app.url.split('/').at(-2);
      const { default: parseTorrent } = await import('parse-torrent');
      const meta = await parseTorrent(fs.readFileSync(path.join(app.dir, '.estado', `${id}.torrent`)));
      const file = meta.files[Number(app.url.split('/').at(-1).split('?')[0])];
      // Solo las piezas que caen enteras dentro del video se pueden comprobar desde afuera.
      let checked = 0;
      let good = 0;
      for (let i = Math.ceil(file.offset / meta.pieceLength); (i + 1) * meta.pieceLength <= file.offset + file.length; i++) {
        const from = i * meta.pieceLength - file.offset;
        checked++;
        if (crypto.createHash('sha1').update(all.body.subarray(from, from + meta.pieceLength)).digest('hex') === meta.pieces[i]) good++;
      }
      report(all.body.length === file.length && checked > 0 && good === checked,
        `película entera (${(file.length / 1e6).toFixed(0)} MB) en ${all.seconds.toFixed(0)} s más; ${good}/${checked} piezas idénticas al original`);
    }
    report(app.alive(), `[${name}] el motor sigue abierto`);
    console.log(app.output().split('\r').at(-1).trim());
  } catch (error) {
    report(false, `[${name}] ${error.message}${error.cause ? ` (${error.cause.code ?? error.cause.message})` : ''}`);
    if (app) console.log(app.output().slice(-800));
  } finally {
    app?.kill();
  }
}
process.exit(failed ? 1 : 0);
