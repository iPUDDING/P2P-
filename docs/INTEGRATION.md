# Integrar un reproductor (API v1)

Arrancá con `node cli.js serve` (en `engine/`). Escucha solo en `http://127.0.0.1:3900/v1`.
El token está en `P2PShare-motor/.estado/token`; mandalo como `Authorization: Bearer <token>`.
Los cuerpos son JSON (`Content-Type: application/json`). Errores: `{"error":{"code","message"}}`.

| Pedido | Cuerpo | Respuesta |
|---|---|---|
| `GET /status` | | versión de API, sesiones, si comparte |
| `POST /sessions` | `{"magnet"}`, `{"infoHash"}` o `{"torrent": base64}`; opcional `trackers: []` | estado (201) |
| `GET /sessions`, `GET /sessions/:id` | | estado, velocidades, búfer |
| `GET /sessions/:id/files` | | archivos: índice, ruta, tamaño, tipo, progreso, disponibilidad (espera metadatos) |
| `POST /sessions/:id/stream` | `{"file": 0}`; opcional `duration` (s) o `bitrate` (bits/s) | `{"url"}` para el reproductor |
| `POST /sessions/:id/seek` | `{"file": 0, "seconds": 90}` o `"byte"` | búfer |
| `GET /sessions/:id/buffer` | | `state`, `seconds`, `bytes`, `bitrateEstimated` |
| `GET /sessions/:id/peers` | | dirección, velocidades, piezas, pedidos pendientes |
| `POST /sessions/:id/download` | `{"file": 0, "enabled": true}` | descarga completa de ese archivo |
| `POST /sessions/:id/pause`, `/resume` | `{}` | estado |
| `DELETE /sessions/:id?data=true` | | 204 (con `data=true` borra lo descargado) |

La URL de video acepta `GET`, `HEAD` y `Range` (200, 206, 416). Si los datos aún no llegaron, espera;
tras 60 s sin recibir nada corta la conexión.
Si el archivo no entra en el disco, responde 507 (`no_space`) y no toca lo ya elegido.

Alrededor de lo que se está mirando las piezas se piden en orden; el resto, en tramos con un orden al azar
propio de cada receptor, para que varios se pasen partes entre ellos.

Estados del búfer: `initializing`, `preparing`, `ready`, `stable`, `low`, `recovering`, `no_sources`,
`error`. Los segundos salen de `duration` o `bitrate`; si no se indican se suponen 8 Mbit/s.
`uploaded` incluye los mensajes del protocolo, no solo datos del archivo.

Flujo mínimo: `POST /sessions` → `GET /sessions/:id/files` → `POST /sessions/:id/stream` → abrir `url`.
Los saltos hechos en el reproductor se detectan solos por el `Range` que pide.

## Reproductores
**Ninguno está probado todavía.**
- VLC, mpv y otros que abran una URL HTTP: deberían bastar con la `url`.
- Stremio: haría falta un complemento que llame a esta API y devuelva la `url`; sirve en el mismo equipo.
  En una interfaz web hay que autorizar su origen con `P2P_ORIGINS`.
- Nuvio y Vetro+: depende de que puedan llamar a una API local o abrir una URL; sin verificar.
- Móviles: el motor no corre en el teléfono y solo escucha en la propia computadora.
