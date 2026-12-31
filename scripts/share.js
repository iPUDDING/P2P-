#!/usr/bin/env node
// Arranca P2P Share y lo publica en internet con un túnel rápido de Cloudflare
// (gratis y sin cuenta). La primera vez descarga el programa "cloudflared".
//
// Los archivos siguen viajando directo entre los navegadores: por el túnel solo
// pasan la página y el aviso inicial para encontrarse.
import { spawn, spawnSync } from 'node:child_process';
import { createApp, openBrowser, parseIceServers } from '../server.js';

const TUNNEL_URL = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/;

const port = Number(process.env.PORT ?? 3000);
const app = createApp({ iceServers: parseIceServers(process.env.ICE_SERVERS), trustProxy: true });
let local;
try {
  local = await app.listen(port, '127.0.0.1');
} catch (error) {
  console.error(
    error.code === 'EADDRINUSE'
      ? `El puerto ${port} ya está en uso. ¿Quedó otra ventana de P2P Share abierta?`
      : `No se pudo arrancar: ${error.message}`,
  );
  process.exit(1);
}

console.log('\n  Preparando el enlace de internet…');
console.log('  (la primera vez descarga un programa de Cloudflare y puede tardar un poco)\n');

const args = ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${local}`];
const installed = !spawnSync('cloudflared', ['--version'], { stdio: 'ignore' }).error;
let tunnel;
if (installed) tunnel = spawn('cloudflared', args);
// En Windows "npx" es un .cmd y necesita la consola; los argumentos son fijos.
else if (process.platform === 'win32') tunnel = spawn(`npx --yes cloudflared@0.9.0 ${args.join(' ')}`, { shell: true });
else tunnel = spawn('npx', ['--yes', 'cloudflared@0.9.0', ...args]);

const log = [];
let announced = false;
let url = null;

function announce() {
  if (announced || !url) return;
  announced = true;
  console.log('  ┌──────────────────────────────────────────────────────────────');
  console.log(`  │ Tu enlace:  ${url}`);
  console.log('  └──────────────────────────────────────────────────────────────');
  console.log('\n  Abrilo, creá una sala y pasale a la otra persona el enlace de la sala.');
  console.log('  Funciona mientras esta ventana siga abierta. Para cerrar: Ctrl+C\n');
  if (!process.env.NO_OPEN) openBrowser(url);
}

function read(chunk) {
  for (const line of chunk.toString().split(/\r?\n/)) {
    if (!line) continue;
    log.push(line);
    if (log.length > 40) log.shift();
    const found = line.match(TUNNEL_URL);
    if (found && !url) {
      url = found[0];
      // El nombre nuevo tarda unos segundos en funcionar.
      setTimeout(announce, 8000);
    }
    if (url && /Registered tunnel connection/i.test(line)) setTimeout(announce, 1500);
  }
}
tunnel.stdout.on('data', read);
tunnel.stderr.on('data', read);

async function stop(code) {
  tunnel.kill();
  await app.close();
  process.exit(code);
}

tunnel.on('error', (error) => {
  console.error(`No se pudo iniciar el túnel: ${error.message}`);
  stop(1);
});
tunnel.on('close', (code) => {
  console.error(announced ? '\n  El enlace de internet se cerró.' : '\n  No se pudo crear el enlace de internet. Detalle:\n');
  if (!announced) console.error(log.slice(-15).join('\n'));
  stop(code || 1);
});
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
