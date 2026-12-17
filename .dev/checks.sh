#!/usr/bin/env bash
set -euo pipefail
if [ ! -d node_modules ] || [ ! -x node_modules/.bin/tsc ]; then
  npm ci --offline --no-audit --no-fund 2>/dev/null || npm ci --prefer-offline --no-audit --no-fund
fi
npm run check
