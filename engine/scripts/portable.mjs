// Arma la carpeta de Windows que no necesita instalar nada: el motor más node.exe.
// Uso: node scripts/portable.mjs <node.exe de Windows x64> <LICENSE de Node> <carpeta de salida>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [nodeExe, license, out] = process.argv.slice(2);
if (!out) {
  console.log('Uso: node scripts/portable.mjs <node.exe> <LICENSE de Node> <carpeta de salida>');
  process.exit(1);
}
const engine = fileURLToPath(new URL('..', import.meta.url));
const app = path.resolve(out, 'P2P-Share-Windows');
const program = path.join(app, 'programa');
const windows = process.platform === 'win32';
fs.rmSync(app, { recursive: true, force: true });
fs.mkdirSync(program, { recursive: true });
for (const item of ['cli.js', 'src', 'package.json', 'package-lock.json']) {
  fs.cpSync(path.join(engine, item), path.join(program, item), { recursive: true });
}
execFileSync(windows ? 'npm.cmd' : 'npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: program, stdio: 'inherit', shell: windows });
// El único componente que no viene dentro de su paquete: se baja la versión para Windows x64.
execFileSync(process.execPath, [path.join(program, 'node_modules/prebuild-install/bin.js'), '-r', 'napi', '--platform', 'win32', '--arch', 'x64'], {
  cwd: path.join(program, 'node_modules/node-datachannel'), stdio: 'inherit',
});
// Fuera lo que en Windows x64 no se usa.
fs.rmSync(path.join(program, 'node_modules/.bin'), { recursive: true, force: true });
for (const entry of fs.readdirSync(path.join(program, 'node_modules'), { recursive: true, withFileTypes: true })) {
  if (!entry.isDirectory() || path.basename(entry.parentPath) !== 'prebuilds') continue;
  if (!entry.name.startsWith('win32-x64')) fs.rmSync(path.join(entry.parentPath, entry.name), { recursive: true, force: true });
}
fs.copyFileSync(nodeExe, path.join(program, 'node.exe'));
fs.copyFileSync(license, path.join(program, 'LICENSE-node.txt'));
fs.copyFileSync(path.join(engine, '..', 'LICENSE'), path.join(app, 'LICENSE.txt'));

const write = (name, lines) => fs.writeFileSync(path.join(app, name), lines.join('\r\n') + '\r\n');
for (const [name, title, command] of [['Ver.bat', 'ver un video', 'play'], ['Compartir.bat', 'compartir', 'seed']]) {
  write(name, [
    '@echo off',
    `title P2P Share - ${title}`,
    'cd /d "%~dp0"',
    'if not exist "programa\\node.exe" goto sin_extraer',
    `"programa\\node.exe" "programa\\cli.js" ${command}`,
    'goto fin',
    ':sin_extraer',
    'echo Primero hay que extraer el ZIP: clic derecho, "Extraer todo".',
    ':fin',
    'pause',
  ]);
}
write('LEEME.txt', [
  'P2P Share para Windows de 64 bits. No hace falta instalar nada.',
  '',
  'Antes de empezar: clic derecho en el ZIP y "Extraer todo".',
  '',
  'VER UN VIDEO',
  '  1. Doble clic en Ver.bat.',
  '  2. Pegá el enlace magnet y apretá Enter.',
  '  3. Abrí en VLC la dirección que aparece (Medio > Abrir ubicación de red).',
  '',
  'COMPARTIR UN VIDEO TUYO',
  '  1. Doble clic en Compartir.bat.',
  '  2. Arrastrá el archivo a la ventana y apretá Enter.',
  '  3. Pasale el magnet que aparece a quien quiera verlo.',
  '',
  'Windows puede avisar que el archivo viene de internet y no está firmado.',
  'Si pregunta por el acceso a la red, aceptá para redes privadas.',
  'Mientras la ventana está abierta podés estar subiendo datos a otras personas, y ellas ven tu IP.',
  'Usá solo contenido tuyo, autorizado o de libre distribución.',
]);
console.log(`\nListo: ${app}`);
