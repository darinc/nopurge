#!/bin/bash
# Build the site and deploy it to https://v4.io/nopurge/ (see wrangler.jsonc).
# CLOUDFLARE_ACCOUNT_ID must name the account that owns the v4.io zone.
set -e
cd "$(dirname "$0")"
: "${CLOUDFLARE_ACCOUNT_ID:?Set CLOUDFLARE_ACCOUNT_ID to the account that owns v4.io}"
npm run build
rm -rf .deploy
mkdir -p .deploy
cp -R dist .deploy/nopurge
npx wrangler deploy
