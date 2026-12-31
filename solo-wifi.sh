#!/bin/sh
# Solo en tu red wifi (Mac o Linux). Uso: sh solo-wifi.sh
cd "$(dirname "$0")" || exit 1
. ./scripts/preparar.sh && exec node server.js --https --open
