# Revisa Node.js e instala lo necesario la primera vez. Se usa con "." desde los lanzadores.
if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(process.versions.node.split(".")[0] >= 20 ? 0 : 1)'; then
  echo "Falta Node.js 20 o más nuevo. Bajalo gratis de https://nodejs.org (versión LTS)."
  return 1
fi
if [ ! -f node_modules/ws/package.json ]; then
  echo "Instalando lo necesario, solo la primera vez..."
  npm ci --omit=dev --no-audit --no-fund || return 1
fi
