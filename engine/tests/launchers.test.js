// Los lanzadores de verdad: se comparte en un proceso y se mira en otro.
// En Windows se ejecutan los .bat; en el resto, lo mismo que hacen ellos (node cli.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Server as Tracker } from 'bittorrent-tracker';

const engineDir = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Con PORTABLE_DIR se prueba la carpeta armada por scripts/portable.mjs, sin Node en el PATH.
const portable = process.env.PORTABLE_DIR;

function spawnApp(command, env) {
  if (!windows) return spawn(process.execPath, ['cli.js', command], { cwd: engineDir, env });
  if (!portable) {
    const bat = command === 'seed' ? 'torrent-compartir-windows.bat' : 'torrent-ver-windows.bat';
    return spawn('cmd.exe', ['/d', '/c', bat], { cwd: path.join(engineDir, '..'), env });
  }
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'path'));
  clean.Path = `${process.env.SystemRoot}\\System32`;
  return spawn('cmd.exe', ['/d', '/c', command === 'seed' ? 'Compartir.bat' : 'Ver.bat'], { cwd: portable, env: clean });
}

function launch(command, env) {
  const child = spawnApp(command, env);
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const ended = () => child.exitCode !== null || child.signalCode !== null;
  return {
    write: (line) => child.stdin.write(`${line}\n`),
    async waitFor(regex) {
      const limit = Date.now() + 60000;
      let found;
      while (!(found = output.match(regex))) {
        if (ended() || Date.now() > limit) throw new Error(`No apareció ${regex}. Salida:\n${output}`);
        await sleep(100);
      }
      return found;
    },
    async kill() {
      if (ended()) return;
      const exit = once(child, 'exit');
      if (windows) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
      else child.kill('SIGINT');
      await exit;
    },
  };
}

test('un Enter en blanco o una ruta que no existe no comparten nada', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vacio-'));
  const run = (command, input, target) => spawnSync(process.execPath, ['cli.js', command, ...(target ? [target] : [])], {
    cwd: engineDir, input, encoding: 'utf8', timeout: 30000, env: { ...process.env, P2P_DIR: path.join(tmp, 'datos') },
  });
  for (const [command, input, target, message] of [
    ['seed', '\n', null, /No escribiste nada/],
    ['play', '\n', null, /No escribiste nada/],
    ['seed', '', path.join(tmp, 'no-existe'), /No encuentro/],
    ['seed', '', os.homedir(), /Por seguridad/],
    ['seed', '', tmp, /Por seguridad/],
    ['play', 'hola\n', null, /no es un magnet/],
  ]) {
    const result = run(command, input, target);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, message);
  }
});

test('compartir un archivo con un lanzador y verlo con el otro', { timeout: 150000 }, async () => {
  const tracker = new Tracker({ udp: false, ws: false, stats: false });
  tracker.listen(0, '127.0.0.1');
  await once(tracker, 'listening');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lanzador-'));
  const file = path.join(tmp, 'Mi video de prueba.mp4');
  const data = crypto.randomBytes(3 * 1024 * 1024);
  fs.writeFileSync(file, data);
  const modified = fs.statSync(file).mtimeMs;
  const env = (name) => ({
    ...process.env, P2P_DIR: path.join(tmp, name), P2P_PORT: '0',
    P2P_TRACKERS: `http://127.0.0.1:${tracker.http.address().port}/announce`,
  });
  const seeder = launch('seed', env('comparte'));
  let viewer;
  try {
    // Como llega al arrastrar el archivo: entre comillas en Windows, con "\ " en Mac y Linux.
    seeder.write(windows ? `"${file}"` : file.replaceAll(' ', '\\ '));
    const [, magnet] = await seeder.waitFor(/(magnet:\?\S+)/);
    viewer = launch('play', env('mira'));
    viewer.write(magnet);
    const [url] = await viewer.waitFor(/http:\/\/127\.0\.0\.1:\d+\/v1\/stream\/\S+/);
    const res = await fetch(url, { headers: { Range: 'bytes=1000-200999' } });
    assert.equal(res.status, 206);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), data.subarray(1000, 201000));
    assert.equal(fs.statSync(file).mtimeMs, modified, 'compartir no toca el original');
    assert.deepEqual(fs.readFileSync(file), data);
    assert.equal(fs.existsSync(path.join(tmp, 'mira', '.estado', 'sessions.json')), false);
  } finally {
    await viewer?.kill();
    await seeder.kill();
    await new Promise((r) => tracker.close(r));
  }
});
