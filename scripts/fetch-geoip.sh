#!/bin/sh
# Optional: add countries (flags) to the dashboard.
# Downloads the free DB-IP "IP to Country Lite" database (CC BY 4.0, https://db-ip.com)
# into the API volume, then restarts the API.
set -eu
cd "$(dirname "$0")/.."

MONTH=$(date +%Y-%m)
URL="https://download.db-ip.com/free/dbip-country-lite-${MONTH}.mmdb.gz"
TMP=$(mktemp)
trap 'rm -f "$TMP" "$TMP.mmdb"' EXIT

echo "Downloading $URL"
curl -fsSL "$URL" -o "$TMP"
gunzip -c "$TMP" > "$TMP.mmdb"
docker compose cp "$TMP.mmdb" api:/data/geoip.mmdb
docker compose restart api
echo "GeoIP installed."
