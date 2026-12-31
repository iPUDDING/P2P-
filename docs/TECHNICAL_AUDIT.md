# Auditoría técnica y arquitectura

## Qué se verificó y cómo
- Ejecutado sobre el commit `edf2e77` (Node 22.24): `npm ci` y `npm test`, 60 pruebas de 60.
- El código publicado coincide con la 3.0.0 que ya se había probado en navegador real.
- Lo demás de este documento sale de leer el código (propio y de WebTorrent 3.0.21), no de ejecutarlo.

## Arquitectura actual
`server.js` sirve la página y hace señalización WebSocket (salas de dos). Los navegadores se conectan
por WebRTC, acuerdan claves (ECDH P-256, HKDF, AES-256-GCM) y `transfer.js` manda archivos en bloques
secuenciales. Lo recibido va a OPFS. Una sola dependencia: `ws`.

## Qué se reutiliza y qué no
La transferencia privada se conserva sin cambios. Para BitTorrent no sirven ni el protocolo, ni las
salas, ni el servidor de señalización (no es un tracker). Un navegador tampoco puede abrir conexiones
TCP/UDP ni usar DHT, así que el motor tiene que ser un **proceso local** aparte.

## Limitaciones y riesgos
- Dos participantes por sala; sin magnet, infohash, DHT, trackers ni varios seeders.
- Sin servidor HTTP de medios con Range.
- Riesgo: que el motor engorde la instalación de quien solo quiere pasar archivos. Por eso va en
  `engine/`, con su propio `package.json`.

## Elección del motor
| Opción | A favor | En contra |
|---|---|---|
| libtorrent (C++) | Muy completo, BitTorrent v2 | En npm solo hay bindings abandonados (0.0.x, 2022); habría que compilar un nativo por sistema o depender de Python |
| **WebTorrent 3.0.21 (elegido)** | Node, MIT, mantenido; TCP, uTP, DHT, PEX, trackers, magnet, selección de piezas | Sin BitTorrent v2; la prioridad fina usa una API interna; pide Node 22 |
| torrent-stream | Pensado para streaming | Sin actividad real |

En Node, WebTorrent habla el protocolo estándar con clientes comunes. (El WebTorrent *de navegador* no:
ese solo alcanza pares WebRTC.)

Riesgos de la elección:
- `_select`/`_deselect` son internos: la versión queda fijada exacta y hay pruebas que lo vigilan.
- `npm audit` marca 4 avisos altos por `ip` (vía `bittorrent-tracker`). La falla publicada es de
  `ip.isPublic`; en `bittorrent-tracker` solo se usa `ip` en el servidor de tracker, que el motor no abre.
- El servidor HTTP que trae WebTorrent no tiene autenticación y permite cualquier origen: se escribe uno propio.

## Arquitectura propuesta
```
reproductor ──HTTP local (Range + token)──► puente ──► motor ──► WebTorrent ──► peers
public/ + server.js (transferencia privada, sin cambios, sin datos en común)
```
- `engine/src/engine.js`: sesiones, archivos, persistencia, límites.
- `engine/src/planner.js`: qué piezas urgen según las posiciones que se están leyendo.
- `engine/src/bridge.js`: API `/v1` y video por rangos, solo en `127.0.0.1`.

## Plan
1. Motor, planificador y puente con pruebas en un enjambre local.
2. Prueba de interoperabilidad con otro cliente (libtorrent).
3. Arranque fácil, guía de integración y mediciones.
4. Más adelante: instalador de Windows, pruebas con reproductores concretos, pruebas en internet real.

## Estrategia de pruebas
`node --test` con tracker, DHT y seeders locales y archivos generados. El entorno de desarrollo no
tiene salida a internet para BitTorrent: peers públicos, NAT y DHT pública quedan sin probar.
