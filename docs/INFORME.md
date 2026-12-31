# Informe: motor de distribución y video (engine 0.1.0)

Rama `claude/motor-torrent`. `main` no se tocó y la versión de la aplicación sigue en 3.0.0.

## Se conserva de la versión original
Salas, invitaciones, QR, WebRTC, cifrado de extremo a extremo, envío privado de archivos, mensajes,
pausa y reanudación, reconexión y verificación de integridad. El motor está aparte, en `engine/`, y no
modifica ese código. Las 60 pruebas originales pasan.

## Nuevo
- Magnet, infohash y `.torrent`; DHT, trackers y varios peers (biblioteca WebTorrent 3.0.21).
- Video por HTTP local con `GET`, `HEAD` y `Range`, mientras se descarga.
- Prioridad a lo que se está mirando, saltos, elección de archivos, pausa, reanudación y borrado.
- API local `/v1` con token. Ver [INTEGRATION.md](INTEGRATION.md).
- Estado del búfer, límite de subida, opción de no compartir, control de espacio en disco.
- Lanzadores de Windows para ver y compartir.

## Rendimiento medido
`node scripts/bench.mjs 200`: 200 MB, 2 seeders, 2 CPU, todo en una máquina. **No representa internet.**

| Caso | Velocidad |
|---|---|
| Ver por HTTP con el motor | 63–65 MB/s, primer byte en ~215 ms |
| Descargar un archivo con el motor | 47–48 MB/s |
| Descargar con WebTorrent sin nada encima | 108 MB/s |

Una primera versión del motor daba entre 4 y 14 MB/s al ver por HTTP: la elección de "la pieza más
rara" de WebTorrent revisaba una y otra vez las piezas ya bajadas. Está corregido. No hay una mejora
porcentual frente a P2P Share 3.0: son usos distintos y no se compararon.

## Pruebas que pasan
- 11 pruebas del motor con peers, tracker y DHT locales: contenido idéntico, saltos, red lenta, pausa
  y reinicio, no compartir, sin fuentes, control de acceso, prioridades, disco lleno, nombres de
  archivo maliciosos y los lanzadores de punta a punta.
- 60 pruebas originales.
- Intercambio en ambos sentidos con libtorrent 2.1.3 (`scripts/interop.mjs`), repetido con el
  código final.

En GitHub Actions las pruebas del motor pasan en Ubuntu y en Windows (11 de 11; en Windows la prueba
de punta a punta ejecuta los `.bat`).

## Pruebas pendientes
- Internet real: DHT pública, routers, peers ajenos, conexiones lentas de verdad.
- Reproductores: VLC, Stremio, Nuvio, Vetro+. Ninguno está probado.
- Los lanzadores en la computadora de una persona (doble clic y arrastrar el archivo).
- macOS, sesiones de muchas horas, torrents muy grandes o con miles de archivos.

## Límites conocidos
- No hay instalador: hace falta Node.js 22 o más nuevo y conexión la primera vez.
- Sin BitTorrent v2, sin conversión de formatos, no corre en teléfonos.
- Sin interfaz gráfica propia: se usa con los lanzadores, o desde otra aplicación por la API.
- El motor usa funciones internas de WebTorrent, por eso su versión está fijada.
- `npm audit` marca 4 avisos altos por la dependencia `ip`, que llega a través de la parte de servidor
  de tracker; el motor no abre ese servidor. Ver [TECHNICAL_AUDIT.md](TECHNICAL_AUDIT.md).
