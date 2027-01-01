# P2P Share

Pasá archivos, carpetas y textos **directo de un dispositivo a otro**, cifrados de punta a punta.
Sin cuentas y sin subirlos a ningún servidor.

Solo tiene que instalarlo **la persona que lo arranca**. La otra abre un enlace en su navegador
(computadora o celular) y listo.

## Usarlo

1. **Instalá Node.js** (gratis, una sola vez): entrá a <https://nodejs.org/es/download>, bajá la
   versión **LTS** e instalala apretando "Siguiente" en todo.
2. **Descomprimí el ZIP.** En Windows: clic derecho sobre el archivo → "Extraer todo".
3. **Arrancalo** desde la carpeta descomprimida:
   - **Windows:** doble clic en `compartir-por-internet-windows.bat`.
     Si aparece un aviso de seguridad: "Más información" → "Ejecutar de todas formas".
   - **Mac o Linux:** abrí la Terminal, escribí `cd ` (con un espacio al final), arrastrá la
     carpeta adentro de la ventana y apretá Enter. Después escribí
     `sh compartir-por-internet.sh` y apretá Enter.
4. Se abre el navegador. Tocá **Crear sala**.
5. Pasale a la otra persona el enlace (**Copiar enlace**) o que escanee el **código QR** con la
   cámara del celular.
6. Cuando diga que están conectados, arrastrá archivos o carpetas, o usá **Elegir archivos**.
   La otra persona toca **Descargar** (o **Descargar todo en un ZIP**). Los dos pueden mandar.

La primera vez tarda un poco más porque baja lo que le falta.

**Dejá abierta la ventana negra** mientras lo usan. Para cerrarlo: Ctrl+C o cerrar la ventana.
El enlace de internet es distinto cada vez que lo abrís.

### Si en vez del enlace escriben el código

Los dos van a ver un **número de 6 dígitos**. Compárenlo por teléfono o en persona y, si es el
mismo, toquen **Es el mismo** de los dos lados. Sirve para asegurarse de que no hay nadie en el
medio. Con el enlace o el QR no hace falta.

## Usarlo solo en tu wifi

Si los dos están en la misma red y preferís que no pase nada por Cloudflare:

- **Windows:** doble clic en `solo-wifi-windows.bat`.
- **Mac o Linux:** `sh solo-wifi.sh`.

Qué esperar:

- Windows puede preguntar si Node.js puede usar la red: elegí **Permitir** (redes privadas).
- El navegador va a avisar que la conexión "no es privada", porque el certificado lo creó tu
  propia computadora. Elegí "Configuración avanzada" → "Continuar". Pasa en la computadora y en
  el celular.
- En iPhone puede no funcionar. Usá el modo por internet.

## Subirlo a GitHub (sin escribir comandos)

1. En <https://github.com>, tocá **+** → **New repository**, ponele `p2p-share` y tocá
   **Create repository**. No marques "Add a README".
2. En la página que aparece, tocá el enlace **uploading an existing file**.
3. Descomprimí el ZIP otra vez **en una carpeta nueva**, abrila, seleccioná todo lo que hay
   adentro y arrastralo a la página. Usá una copia nueva: la que ya usaste puede tener carpetas
   que no hay que subir (`node_modules` y `.cert`).
4. Abajo, tocá **Commit changes**.

En Mac, Finder esconde los archivos que empiezan con punto (`.github`, `.gitignore`): apretá
**Cmd + Shift + .** para verlos antes de arrastrar.

En la pestaña **Actions** del repositorio se ejecutan solas las pruebas. Un tilde verde quiere
decir que está todo bien.

## Tenerlo siempre encendido (opcional)

Si querés una dirección fija que funcione con tu computadora apagada, podés usar
[Render](https://render.com), que tiene un plan gratis: creá una cuenta, tocá **New** →
**Blueprint**, elegí tu repositorio y confirmá. El archivo `render.yaml` ya tiene la
configuración.

El plan gratis se apaga tras 15 minutos sin uso y tarda cerca de un minuto en volver a encender.
Los archivos siguen sin pasar por el servidor.

## Seguridad

- Los archivos y textos viajan cifrados (AES-256-GCM) entre los dos dispositivos. El servidor
  solo sirve la página y presenta a las dos partes: ve el código de la sala y las direcciones IP,
  no los archivos.
- El enlace lleva una clave secreta después del `#`, que el navegador no le manda al servidor.
  **Quien tenga el enlace puede entrar a la sala** si hay lugar: mandáselo solo a esa persona.
- La otra persona puede ver tu dirección IP, como en cualquier conexión directa.
- Usá tu propia copia o la de alguien de confianza: quien sirve la página controla el programa.

## Límites

- Las dos personas tienen que tener la página abierta al mismo tiempo.
- Algunas redes (trabajo, universidad, datos móviles) bloquean las conexiones directas. Probá
  con los dos en la misma wifi y sin VPN.
- Si se corta la conexión, se reconecta solo y sigue desde donde iba.
- Si **recargás o cerrás la página**, perdés lo recibido que no hayas descargado (avisa antes) y
  hay que mandar de nuevo lo que estaba a medias.
- En el celular, si cambiás de app o se apaga la pantalla, el envío puede pausarse.
- El tamaño máximo de archivo depende del espacio libre que te deje usar el navegador.
- El modo por internet usa un "túnel rápido" de Cloudflare: es gratis y no pide cuenta, pero
  Cloudflare lo ofrece para pruebas y no garantiza que esté siempre disponible.

## Para programadores

Node 20 o más nuevo. Una sola dependencia (`ws`), sin paso de compilación.

```bash
npm ci
npm start        # http://localhost:3000
npm run https    # red local, con certificado propio
npm run share    # enlace público con un túnel de Cloudflare
npm test
```

| Variable | Para qué |
|---|---|
| `PORT` | Puerto (3000 si no se indica) |
| `HOST` | Dirección en la que escucha (`0.0.0.0`) |
| `HTTPS=1` | Igual que `npm run https` |
| `TRUST_PROXY=1` | Detrás de un proxy (Render y similares), para limitar intentos por IP real |
| `ICE_SERVERS` | Lista JSON de servidores STUN/TURN |

Para redes que bloquean la conexión directa hace falta un relé TURN:

```bash
ICE_SERVERS='[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turn:tu-servidor:3478","username":"usuario","credential":"clave"}]' npm start
```

Cómo está armado:

- `server.js`: sirve la página y avisa a cada navegador que el otro está en la sala.
- `public/js/app.js`: entrar a la sala, conectar, reconectar.
- `public/js/handshake.js` y `session.js`: claves, verificación y cifrado.
- `public/js/transfer.js`: envío, recepción, pausa y reanudación.
- `public/js/storage.js`: guarda lo recibido en disco en vez de en memoria, si el navegador puede.
- `public/js/ui.js`: lo que se ve en pantalla.
- `tests/`: pruebas automáticas.

## Motor BitTorrent (nuevo, en prueba)

Para compartir y ver video entre muchas personas con enlaces magnet hay un motor aparte, en
[`engine/`](engine/README.md). No cambia nada de lo anterior.

En Windows de 64 bits hay un paquete que no necesita instalar Node.js: se extrae el ZIP y se abre
`Ver.bat` o `Compartir.bat` (la primera vez baja Node.js desde nodejs.org). GitHub lo arma y lo prueba en cada cambio (pestaña **Actions**, archivo
`P2P-Share-Windows`; hay que iniciar sesión para bajarlo y se conserva por tiempo limitado).

## Licencia

[MIT](LICENSE). Los cambios de cada versión están en [CHANGELOG.md](CHANGELOG.md).
