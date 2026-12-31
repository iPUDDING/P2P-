@echo off
title P2P Share - solo en mi wifi
cd /d "%~dp0"
if not exist "server.js" goto sin_extraer
if not exist "scripts\preparar-windows.bat" goto sin_extraer
call "scripts\preparar-windows.bat"
if errorlevel 1 goto fin
node server.js --https --open
goto fin

:sin_extraer
echo.
echo  Primero hay que extraer el ZIP: clic derecho sobre el archivo, "Extraer todo".
echo  Despues abri este archivo desde la carpeta extraida.

:fin
echo.
pause
