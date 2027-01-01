# Informe: motor de distribución y video (engine 0.1.0)

Rama `claude/motor-torrent`. La versión de la aplicación sigue en 3.0.0.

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

## Errores encontrados en la revisión y corregidos
La primera entrega (subida como v0.0.2) tenía estos errores:

- Un torrent dañado o malicioso podía cerrar el motor por falta de memoria; otros inválidos se aceptaban.
- Al compartir, apretar Enter sin escribir nada publicaba la carpeta actual.
- Con npm 12, que bloquea un paso de instalación necesario, el motor no arrancaba.
- Con varios receptores a la vez tardaba más que bajando cada uno directo del origen.
- Al pausar o borrar una sesión, los pedidos que la esperaban quedaban colgados hasta un minuto.
- Una instalación a medias no se repetía, y algunos errores de uso daban mensajes confusos.

## Prueba con internet real
`node scripts/internet.mjs` en máquinas de GitHub, con la película libre Sintel (129 MB), su magnet
público y npm 12. Son servidores con muy buena conexión: en una casa será más lento.

| | Windows (Node 26, con el `.bat`) | Ubuntu (Node 24) |
|---|---|---|
| Primer MB | 0,6 s | 0,4 s |
| Salto al final | 1,2 s | 0,3 s |
| VLC desde el comienzo y saltando al minuto 8 | Bien | Bien |
| mpv desde el minuto 5 | No probado | Bien |
| Película entera: piezas idénticas | 985 de 985 | 985 de 985 |
| Solo DHT y trackers (sin servidor de respaldo): primer MB | 3,6 s | 4,9 s |

## Varios receptores a la vez
`node scripts/swarm.mjs [receptores] [MB] [MB/s del origen]`, todo en una máquina de 2 CPU,
16 MB y el origen limitado a 4 MB/s.

| Receptores | Resultado |
|---|---|
| 10 | 27 s (antes de corregir: 73 a 97 s; bajando solo del origen serían 40 s). Los receptores aportaron el 83%. |
| 25 | Las 25 copias idénticas, en 154 a 198 s. El procesador se satura, así que el tiempo no sirve como medida. |
| 50 | Las 50 copias idénticas en 226 s (solo desde el origen serían 200 s en teoría). El origen subió 50 de 800 MB. El procesador se satura, así que el tiempo no sirve como medida. |

Para repartir mejor, el grueso del archivo se pide en tramos con un orden al azar propio de cada
receptor. No se usa "la pieza más rara primero": en WebTorrent 3.0.21 resultó muy lento.

## Rendimiento local
`node scripts/bench.mjs 200`: 200 MB, 2 seeders, 2 CPU. **No representa internet.**

| Caso | Velocidad |
|---|---|
| Ver por HTTP con el motor | 58 MB/s, primer byte en 233 ms |
| Descargar un archivo con el motor | 103 MB/s |
| Descargar con WebTorrent sin nada encima | 94 MB/s |

No se compara con P2P Share 3.0: son usos distintos.

## Otras pruebas que pasan
- 13 pruebas del motor con peers, tracker y DHT locales, en Ubuntu y Windows (GitHub Actions).
- Intercambio en ambos sentidos con libtorrent 2.1.3 (`scripts/interop.mjs`), con el código final.

## Pruebas pendientes
- Una conexión de casa, detrás de un router (NAT), y peers ajenos desde ahí.
- Nuvio, Stremio y Vetro+.
- El doble clic y el arrastrar archivos hechos por una persona.
- macOS, más de 50 receptores, computadoras separadas, sesiones de muchas horas.

## Límites conocidos
- No hay instalador. En Windows de 64 bits existe un paquete (`P2P-Share-Windows`) que se extrae
  y se usa: la primera vez baja Node.js desde nodejs.org y comprueba su SHA-256. No tiene firma digital. En los demás casos hace falta Node.js 22 o más nuevo y conexión
  la primera vez.
- El paquete se probó en Windows de GitHub sin Node disponible (compartir y pedir un tramo del video,
  con un tracker local). No se probó con internet real, con VLC ni con doble clic de una persona.
- Sin BitTorrent v2, sin conversión de formatos, no corre en teléfonos.
- Sin interfaz gráfica propia: se usa con los lanzadores, o desde otra aplicación por la API.
- El motor usa funciones internas de WebTorrent, por eso su versión está fijada.
- `npm audit` marca 4 avisos altos por la dependencia `ip`, que llega a través de la parte de servidor
  de tracker; el motor no abre ese servidor. Ver [TECHNICAL_AUDIT.md](TECHNICAL_AUDIT.md).
