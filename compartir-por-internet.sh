#!/bin/sh
# Comparte por internet (Mac o Linux). Uso: sh compartir-por-internet.sh
cd "$(dirname "$0")" || exit 1
. ./scripts/preparar.sh && exec node scripts/share.js
