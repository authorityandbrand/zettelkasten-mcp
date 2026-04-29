#!/usr/bin/env bash
# Deploy the zette worker to Cloudflare.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ -f "$SCRIPT_DIR/.env" ]; then
  set -a
  . "$SCRIPT_DIR/.env"
  set +a
fi

export CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN:-${CLOUDFLARE_API:-}}"
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Error: CLOUDFLARE_API_TOKEN (or CLOUDFLARE_API) must be set" >&2
  exit 1
fi

echo "Deploying zette worker from: $SCRIPT_DIR"
npx wrangler deploy

echo
echo "Done. Apply schema if this is a fresh D1:"
echo "  npx wrangler d1 execute zettelkasten --file=schema.sql"
