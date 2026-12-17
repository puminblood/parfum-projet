#!/bin/bash
set -euo pipefail

APP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_ROOT="$HOME/Library/Application Support/ParfumProjets"
DATA_DIR="$DATA_ROOT/data"
RUNTIME_ROOT="$DATA_ROOT/runtime"
LOGS_ROOT="$DATA_ROOT/logs"
CONTROL_ROOT="$DATA_ROOT/control"
NODE_VERSION="v26.13.1"
ADDRESS="http://127.0.0.1:4173"

mkdir -p "$DATA_DIR" "$RUNTIME_ROOT" "$LOGS_ROOT" "$CONTROL_ROOT"

if curl --fail --silent --show-error --max-time 2 "$ADDRESS/api/health" >/dev/null 2>&1; then
  open "$ADDRESS"
  exit 0
fi

case "$(uname -m)" in
  arm64) NODE_ARCH="arm64" ;;
  x86_64) NODE_ARCH="x64" ;;
  *) echo "Architecture Mac non prise en charge : $(uname -m)"; exit 1 ;;
esac

NODE_ARCHIVE="node-${NODE_VERSION}-darwin-${NODE_ARCH}.tar.xz"
NODE_HOME="$RUNTIME_ROOT/node-${NODE_VERSION}-darwin-${NODE_ARCH}"
NODE="$NODE_HOME/bin/node"
NPM_CLI="$NODE_HOME/lib/node_modules/npm/bin/npm-cli.js"
if [[ ! -x "$NODE" || ! -f "$NPM_CLI" ]]; then
  echo "Téléchargement du runtime Node.js officiel pour macOS (${NODE_ARCH})…"
  TEMP_ROOT="$(mktemp -d "$RUNTIME_ROOT/node-install.XXXXXX")"
  trap 'rm -rf "$TEMP_ROOT"' EXIT
  curl --fail --location --silent --show-error --retry 2 \
    "https://nodejs.org/dist/${NODE_VERSION}/${NODE_ARCHIVE}" -o "$TEMP_ROOT/$NODE_ARCHIVE"
  curl --fail --location --silent --show-error --retry 2 \
    "https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt" -o "$TEMP_ROOT/SHASUMS256.txt"
  EXPECTED_SUM="$(awk -v file="$NODE_ARCHIVE" '$2 == file || $2 == ("*" file) {print $1; exit}' "$TEMP_ROOT/SHASUMS256.txt")"
  if [[ -z "$EXPECTED_SUM" ]]; then
    echo "La somme de contrôle du runtime est absente du manifeste officiel."
    exit 1
  fi
  printf '%s  %s\n' "$EXPECTED_SUM" "$TEMP_ROOT/$NODE_ARCHIVE" | shasum -a 256 -c -
  tar -xJf "$TEMP_ROOT/$NODE_ARCHIVE" -C "$TEMP_ROOT"
  rm -rf "$NODE_HOME"
  mv "$TEMP_ROOT/node-${NODE_VERSION}-darwin-${NODE_ARCH}" "$NODE_HOME"
  trap - EXIT
  rm -rf "$TEMP_ROOT"
fi

if [[ ! -f "$APP_ROOT/package.json" || ! -f "$APP_ROOT/package-lock.json" ]]; then
  echo "Dossier Parfum incomplet : package.json ou package-lock.json absent."
  exit 1
fi

FINGERPRINT="$( { cat "$APP_ROOT/package.json"; printf '\n'; cat "$APP_ROOT/package-lock.json"; } | shasum -a 256 | awk '{print $1}')"
MARKER="$APP_ROOT/node_modules/.parfum-install-ok"
SQLITE_PACKAGE="$APP_ROOT/node_modules/better-sqlite3-multiple-ciphers"
SQLITE_PREBUILD="$SQLITE_PACKAGE/prebuilds/darwin-${NODE_ARCH}.node"
INSTALL_CURRENT=false
if [[ -f "$MARKER" && "$(cat "$MARKER")" == "$FINGERPRINT" && -f "$SQLITE_PREBUILD" ]]; then
  if (cd "$APP_ROOT" && "$NODE" -e "require('better-sqlite3-multiple-ciphers')") >/dev/null 2>&1; then
    INSTALL_CURRENT=true
  fi
fi

if [[ "$INSTALL_CURRENT" != true ]]; then
  echo "Installation des composants locaux de Parfum…"
  (cd "$APP_ROOT" && "$NODE" "$NPM_CLI" install --omit=dev --include=optional --no-audit --no-fund) \
    2>&1 | tee "$LOGS_ROOT/installation.log"
  (cd "$APP_ROOT" && "$NODE" -e "require('better-sqlite3-multiple-ciphers')")
  mkdir -p "$APP_ROOT/node_modules"
  printf '%s' "$FINGERPRINT" > "$MARKER"
fi

TOKEN="$("$NODE" -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))")"
umask 077
printf '%s' "$TOKEN" > "$CONTROL_ROOT/shutdown-token.txt"

echo "Démarrage de Parfum…"
nohup env \
  PARFUM_DATA_DIR="$DATA_DIR" \
  PARFUM_SHUTDOWN_TOKEN="$TOKEN" \
  PARFUM_OPEN_BROWSER=0 \
  NODE_ENV=production \
  "$NODE" "$APP_ROOT/server/index.js" \
  >> "$LOGS_ROOT/server.log" 2>&1 < /dev/null &
printf '%s' "$!" > "$CONTROL_ROOT/server.pid"

READY=false
for _ in $(seq 1 60); do
  if curl --fail --silent --max-time 2 "$ADDRESS/api/health" >/dev/null 2>&1; then
    READY=true
    break
  fi
  sleep 1
done

if [[ "$READY" != true ]]; then
  echo "Parfum n’a pas démarré. Consultez le journal : $LOGS_ROOT/server.log"
  tail -n 40 "$LOGS_ROOT/server.log" 2>/dev/null || true
  exit 1
fi

echo "Parfum est prêt. Ouverture du navigateur…"
open "$ADDRESS"
