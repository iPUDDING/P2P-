// Arma la carpeta de Windows que no necesita instalar nada. Va sin node.exe para que pese poco:
// la primera vez, programa/preparar.bat baja el oficial y comprueba que sea exactamente ese.
// Uso: node scripts/portable.mjs <carpeta de salida>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [out] = process.argv.slice(2);
if (!out) {
  console.log('Uso: node scripts/portable.mjs <carpeta de salida>');
  process.exit(1);
}
const NODE = 'v24.24.0';
// SHA-256 del node.exe oficial para Windows x64 de esa versión (SHASUMS256.txt de nodejs.org).
const NODE_SHA256 = '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e';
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
fs.copyFileSync(path.join(engine, '..', 'LICENSE'), path.join(app, 'LICENSE.txt'));

const write = (name, lines) => fs.writeFileSync(path.join(app, name), lines.join('\r\n') + '\r\n');
// Sin acentos: la consola de Windows no siempre los muestra bien desde un .bat.
write('programa/preparar.bat', String.raw`@echo off
setlocal
set "NODO=%~dp0node.exe"
if exist "%NODO%" exit /b 0
set "S=%SystemRoot%\System32"
set "TMPD=%~dp0descarga-%RANDOM%%RANDOM%"
echo Es la primera vez: bajando Node.js desde nodejs.org (unos 35 MB)...
mkdir "%TMPD%" || goto no_escribe
pushd "%TMPD%"
"%S%\curl.exe" -fL --retry 3 -o node.zip "https://nodejs.org/dist/VERSION/node-VERSION-win-x64.zip"
if errorlevel 1 goto sin_descarga
"%S%\tar.exe" -xf node.zip --strip-components=1 node-VERSION-win-x64/node.exe
if errorlevel 1 goto no_coincide
"%S%\certutil.exe" -hashfile node.exe SHA256 | "%S%\findstr.exe" /i /c:"HASH" >nul
if errorlevel 1 goto no_coincide
move /y node.exe "%NODO%" >nul 2>nul
popd
rmdir /s /q "%TMPD%"
if not exist "%NODO%" goto no_escribe
exit /b 0
:sin_descarga
echo No se pudo bajar. Fijate que tengas internet y abrilo de nuevo.
goto limpiar
:no_coincide
echo El archivo bajado no es el oficial y no se va a usar. Abrilo de nuevo.
:limpiar
popd
rmdir /s /q "%TMPD%" 2>nul
exit /b 1
:no_escribe
echo No se puede escribir en esta carpeta. Extraela en Documentos y abrilo de nuevo.
exit /b 1`.replaceAll('VERSION', NODE).replace('HASH', NODE_SHA256).split('\n'));
for (const [name, title, command] of [['Ver.bat', 'ver un video', 'play'], ['Compartir.bat', 'compartir', 'seed'], ['Biblioteca.bat', 'biblioteca', 'serve']]) {
  write(name, [
    '@echo off',
    `title P2P Share - ${title}`,
    'cd /d "%~dp0"',
    'if not exist "programa\\cli.js" goto sin_extraer',
    'call "programa\\preparar.bat"',
    'if errorlevel 1 goto fin',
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
  `La primera vez baja Node.js ${NODE} desde nodejs.org (unos 35 MB) y lo guarda en la carpeta`,
  '"programa". No instala nada en Windows. Las veces siguientes abre directo.',
  '',
  'VER UN VIDEO',
  '  1. Doble clic en Ver.bat.',
  '  2. Pegá el enlace magnet y apretá Enter.',
  '  3. Abrí en VLC la dirección que aparece (Medio > Abrir ubicación de red).',
  '',
  'VER TUS VIDEOS DENTRO DE STREMIO O NUVIO (en esta misma PC)',
  '  1. Doble clic en Biblioteca.bat.',
  '  2. Copiá la dirección que aparece y pegala en la app, donde pide la URL del complemento.',
  '  3. Pegá en la ventana los magnets que quieras sumar. Dejala abierta mientras miran.',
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
