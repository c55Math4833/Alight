#!/usr/bin/env bash
# Runs scripts/e2e.mjs on the server against the deployed alight and copies the
# screenshots back to ./e2e-out (or $E2E_OUT).
# Usage: ALIGHT_PASSWORD=... scripts/e2e-remote.sh [scenario...]
# To test a throwaway container instead of the live service, also set ALIGHT_URL to it and
#   ALIGHT_E2E_IMAGE=<image>   run the scenarios of that image's own scripts/e2e.mjs
#   ALIGHT_E2E_DIR=<dir>       scratch directory for screenshots on the server
#   ALIGHT_E2E_MJS=<file>      (with ALIGHT_E2E_IMAGE) a server-side e2e.mjs to run instead of the image's
#   ALIGHT_E2E_CA_DIR=<dir>    server-side dir with ca.crt/ca.key of a CA that alight trusts (https-only)
set -euo pipefail

OUT="${E2E_OUT:-e2e-out}"
: "${ALIGHT_PASSWORD:?set ALIGHT_PASSWORD}"

cd "$(dirname "$0")/.."
. scripts/env.sh

E2E_DIR="${ALIGHT_E2E_DIR:-/tmp/alight-e2e}"
E2E_IMAGE="${ALIGHT_E2E_IMAGE:-localhost/alight:latest}"
# The deployed service's scenarios come from its synced source; a named image brings its own.
E2E_MOUNT='-v $HOME/alight-src/scripts/e2e.mjs:/app/scripts/e2e.mjs:ro'
[ -n "${ALIGHT_E2E_IMAGE:-}" ] && E2E_MOUNT=''
[ -n "${ALIGHT_E2E_MJS:-}" ] && E2E_MOUNT="-v '$ALIGHT_E2E_MJS':/app/scripts/e2e.mjs:ro,z"
[ -n "${ALIGHT_E2E_CA_DIR:-}" ] && E2E_MOUNT="$E2E_MOUNT -v '$ALIGHT_E2E_CA_DIR':/ca:ro,z -e E2E_CA_DIR=/ca"
ssh_ "rm -rf '$E2E_DIR' && mkdir -p '$E2E_DIR'"
status=0
ssh_ "podman run --rm --network host --userns=keep-id -e ALIGHT_PASSWORD='$ALIGHT_PASSWORD' -e ALIGHT_URL='${ALIGHT_URL:-http://127.0.0.1:8848}' -e HUA_STEPS='${HUA_STEPS:-}' -e FLASH_MODE='${FLASH_MODE:-}' -e FIXTURE_HOST='${ALIGHT_FIXTURE_HOST:-}' -e EXPECT='${EXPECT:-}' \
      \$([ -f \$HOME/.config/alight/hua-test.env ] && echo --env-file \$HOME/.config/alight/hua-test.env)       -v '$E2E_DIR':/out:z $E2E_MOUNT \
      '$E2E_IMAGE' node scripts/e2e.mjs $*" || status=$?
mkdir -p "$OUT"
scp -q -P "$PORT" "${SSH_KEY_ARGS[@]}" "$HOST:$E2E_DIR/*.png" "$OUT/" 2>/dev/null || true
exit $status
