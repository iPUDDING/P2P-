@echo off
title P2P Share - compartir un video
cd /d "%~dp0"
if not exist "engine\cli.js" goto sin_extraer
where node >nul 2>nul
if errorlevel 1 goto sin_node
node -e "process.exit(process.versions.node.split('.')[0] >= 22 ? 0 : 1)"
if errorlevel 1 goto sin_node
cd engine
if exist "node_modules\.package-lock.json" if exist "node_modules\node-datachannel\build\Release\node_datachannel.node" goto listo
echo Instalando el motor por primera vez. Puede tardar unos minutos...
call npm ci --omit=dev --no-audit --no-fund
if errorlevel 1 goto sin_red
:listo
node cli.js seed
goto fin
:sin_extraer
echo Primero hay que extraer el ZIP: clic derecho, "Extraer todo".
goto fin
:sin_node
echo Falta Node.js 22 o mas nuevo. Instala la version "LTS" y volve a abrir este archivo.
start "" https://nodejs.org/es/download
goto fin
:sin_red
echo No se pudo instalar el motor. Revisa tu conexion a internet.
:fin
pause
