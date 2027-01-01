# Cambios

## Sin publicar

- Motor BitTorrent local (`engine/` 0.1.0): magnet y `.torrent`, video por HTTP con rangos y API
  para otras aplicaciones. La transferencia directa no cambia. Lanzadores para Windows para ver y
  compartir.
- Paquete para Windows de 64 bits que no necesita instalar Node.js (lo baja solo la primera vez).
- Motor: valida los torrents, funciona con npm 12, no comparte carpetas por error y reparte mejor
  entre varios receptores.

## 3.0.0

Reescritura completa. **No es compatible con la 2.x:** las dos personas tienen que usar la 3.

### Fallos de la 2.1 corregidos

- Archivos de texto como `.txt` o `.csv` podían no llegar nunca, mientras quien enviaba veía
  "Enviado".
- Algunos archivos con contenido que no se puede comprimir fallaban al enviarse sin avisar.
- Un archivo vacío quedaba trabado en 0 %.
- En conexiones lentas aparecía un falso "Integridad NO verificada".
- Al mandar varios archivos grandes por una conexión lenta se perdían datos.
- Quitar de la lista un archivo ya enviado lo borraba también en el otro dispositivo.
- El código QR apuntaba a `localhost`, así que no abría en el celular.
- Si quien recibía recargaba la página, no volvía a conectarse.
- Si quien había creado la sala recargaba, los dos quedaban trabados.
- "Salir" volvía a entrar a la misma sala.
- En la red local sin HTTPS la página quedaba colgada sin explicar por qué.
- El servidor se caía con ciertos pedidos mal formados.
- Aparecía "Sala llena" cuando no lo estaba.
- `npm test` fallaba en una copia recién bajada.

### Seguridad

- El número de verificación de la 2.1 se podía hacer coincidir desde el medio con suficiente
  cálculo. Ahora cada lado se compromete con su clave antes de ver la otra.
- No se puede mandar nada hasta que los dos quedan verificados.
- El enlace y el QR llevan una clave secreta que evita tener que comparar números.

### Mejoras

- Pantalla nueva, con modo claro y oscuro, pensada para celular y computadora.
- Lo recibido se guarda en disco cuando el navegador lo permite, sin llenar la memoria.
- Si se corta la conexión, el envío sigue desde donde quedó.
- "Descargar todo" ahora baja un solo ZIP que conserva las carpetas.
- Archivos de doble clic para Windows, Mac y Linux.
- Modo de red local con HTTPS.
- Pruebas automáticas que se ejecutan solas en GitHub.
