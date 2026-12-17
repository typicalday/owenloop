#!/usr/bin/env bash
set -euo pipefail
if [ ! -d node_modules ] || [ ! -x node_modules/.bin/tsc ]; then
  npm ci --offline --no-audit --no-fund 2>/dev/null || npm ci --prefer-offline --no-audit --no-fund
fi
if [ "${OWENLOOP_COMMAND_SANDBOX:-}" = "1" ] && [ -n "${TMPDIR:-}" ] && [ -d "$TMPDIR" ]; then
  # On macOS, /private/tmp is group wheel; aligning the sandbox TMPDIR group to
  # the current user's primary group keeps setgid repair tests working without
  # lengthening AF_UNIX socket paths, and restoring u+w on exit lets the sandbox
  # harness reclaim hardened 0555 object directories created during tests.
  chgrp "$(id -g)" "$TMPDIR" 2>/dev/null || true
  trap 'chmod -R u+w "$TMPDIR" 2>/dev/null || true' EXIT
fi
npm run check
