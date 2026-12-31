# Motor BitTorrent de P2P Share (0.1.0, en prueba)

Descarga y comparte torrents en tu computadora, y entrega el video a un reproductor **mientras se
descarga**. Usalo solo con contenido tuyo, autorizado o de libre distribución.

## Usarlo en Windows
Necesita [Node.js](https://nodejs.org/es/download) 22 o más nuevo.

En Windows de 64 bits se puede usar sin instalarlo: el paquete `P2P-Share-Windows` trae todo adentro.
Para armarlo: `node scripts/portable.mjs <node.exe> <LICENSE de Node> <carpeta de salida>`, con el
`node.exe` oficial para win-x64 y las dependencias descargadas del registro de npm.

- **Ver algo:** doble clic en `torrent-ver-windows.bat`, pegá el enlace magnet y apretá Enter. Cuando
  aparezca una dirección, abrila en [VLC](https://www.videolan.org) (Medio → Abrir ubicación de red).
- **Compartir un video tuyo:** doble clic en `torrent-compartir-windows.bat` y arrastrá el archivo a la
  ventana. Te da el enlace magnet para pasarle a otros. Dejá la ventana abierta.

En Mac o Linux, desde la carpeta `engine`: `npm ci`, y después `node cli.js play` o `node cli.js seed`.

Lo descargado queda en la carpeta `P2PShare-motor` de tu usuario. Mientras está abierto, **también
subís** a otras personas lo que vas bajando, y quienes participan del torrent ven tu dirección IP.

## Ajustes (variables de entorno)
| Variable | Para qué |
|---|---|
| `P2P_DIR` | Carpeta de descargas |
| `P2P_SHARE=0` | No subir nada a otros |
| `P2P_UPLOAD_KBPS` | Límite de subida (frena todo el tráfico saliente) |
| `P2P_MAX_CONNS` | Máximo de conexiones por torrent (55) |
| `P2P_TRACKERS` | Trackers extra, separados por comas |
| `P2P_PORT` | Puerto de la API (3900 con `serve`; al ver o compartir, uno libre) |
| `P2P_ORIGINS` | Páginas web autorizadas a usar la API |

La primera vez, Windows puede preguntar si permitís que Node.js use la red: aceptá para redes privadas.

Sin trackers, quien descarga te encuentra por la red DHT, que puede tardar unos minutos.

Para desarrollar: `npm ci`, `npm test` y `node scripts/bench.mjs 200` (medición local).

Para integrarlo con una aplicación: [../docs/INTEGRATION.md](../docs/INTEGRATION.md).

## Límites conocidos
- Sin BitTorrent v2.
- No convierte formatos: el reproductor tiene que entender el archivo.
- No funciona dentro de un teléfono.
- No está probado todavía en internet real (routers, peers públicos, DHT pública) ni en reproductores concretos.
- Si borrás o cambiás archivos descargados a mano, borrá también la sesión.
