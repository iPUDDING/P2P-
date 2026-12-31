@echo off
rem Revisa que este Node.js e instala lo necesario la primera vez.
where node >nul 2>nul
if errorlevel 1 goto sin_node
node -e "process.exit(process.versions.node.split('.')[0] >= 20 ? 0 : 1)"
if errorlevel 1 goto node_viejo
if exist "node_modules\ws\package.json" exit /b 0
echo Instalando lo necesario, solo la primera vez...
call npm ci --omit=dev --no-audit --no-fund
if errorlevel 1 goto sin_red
exit /b 0

:sin_node
echo.
echo  Falta instalar Node.js, que es gratis.
echo  1. Se va a abrir nodejs.org: descarga la version "LTS".
echo  2. Instalala apretando "Siguiente" en todo.
echo  3. Volve a abrir este archivo.
start "" https://nodejs.org/es/download
exit /b 1

:node_viejo
echo.
echo  Tu Node.js es muy viejo. Instala la version "LTS" desde nodejs.org y volve a abrir este archivo.
start "" https://nodejs.org/es/download
exit /b 1

:sin_red
echo.
echo  No se pudo instalar. Revisa tu conexion a internet y volve a intentar.
exit /b 1
