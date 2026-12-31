#!/usr/bin/env bash
# Rein lesende Prüfung aus dem PLICA-Checkout. Kein Start, keine Migration.
set -eu
test -f compose.yml && test -f .env.example && test -x scripts/install.sh || {
  echo "Im PLICA-Checkout ausführen." >&2
  exit 1
}
for tool in git openssl curl docker; do
  command -v "$tool" >/dev/null || { echo "$tool fehlt" >&2; exit 1; }
done
docker info >/dev/null
version=$(docker compose version --short)
if [[ $version =~ ^v?([0-9]+)\.([0-9]+) ]] &&
   (( BASH_REMATCH[1] > 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] >= 24) )); then
  echo "Quickstart-Voraussetzungen vorhanden"
else
  echo "Docker Compose ab 2.24 erforderlich" >&2
  exit 1
fi
