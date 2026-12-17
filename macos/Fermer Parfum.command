#!/bin/bash
set -euo pipefail

DATA_ROOT="$HOME/Library/Application Support/ParfumProjets"
CONTROL_ROOT="$DATA_ROOT/control"
TOKEN_FILE="$CONTROL_ROOT/shutdown-token.txt"
ADDRESS="http://127.0.0.1:4173"

if ! curl --fail --silent --max-time 2 "$ADDRESS/api/health" >/dev/null 2>&1; then
  echo "Parfum est déjà fermé. Les données locales sont conservées."
  exit 0
fi

if [[ ! -f "$TOKEN_FILE" ]]; then
  echo "Jeton d’arrêt absent : relancez Parfum, puis réessayez."
  exit 1
fi

TOKEN="$(cat "$TOKEN_FILE")"
curl --fail --silent --show-error --max-time 5 \
  -X POST -H "X-Parfum-Shutdown: $TOKEN" "$ADDRESS/api/shutdown" >/dev/null

for _ in $(seq 1 30); do
  if ! curl --fail --silent --max-time 1 "$ADDRESS/api/health" >/dev/null 2>&1; then
    rm -f "$TOKEN_FILE" "$CONTROL_ROOT/server.pid"
    echo "Parfum est fermé. Les données locales sont conservées."
    exit 0
  fi
  sleep 0.5
done

echo "Parfum n’a pas confirmé sa fermeture. Consultez le journal dans $DATA_ROOT/logs."
exit 1
