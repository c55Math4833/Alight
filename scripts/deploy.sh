#!/usr/bin/env bash
# Sync the working tree to the server, rebuild the image and restart the service.
# Usage: scripts/deploy.sh [--no-restart]
set -euo pipefail

cd "$(dirname "$0")/.."
. scripts/env.sh
REMOTE_DIR="${ALIGHT_REMOTE_DIR:-alight-src}"

echo "==> syncing to $HOST:$REMOTE_DIR"
tar czf - --exclude=.git --exclude=node_modules --exclude=data --exclude=e2e-out --exclude=.env.deploy --exclude=.claude . \
  | ssh_ "rm -rf '$REMOTE_DIR.new' && mkdir -p '$REMOTE_DIR.new' && tar xzf - -C '$REMOTE_DIR.new' \
          && rm -rf '$REMOTE_DIR' && mv '$REMOTE_DIR.new' '$REMOTE_DIR'"

echo "==> building image"
ssh_ "cd '$REMOTE_DIR' && podman build -q --format docker -t localhost/alight:latest -f Containerfile . && podman image prune -f >/dev/null"

if [[ "${1:-}" != "--no-restart" ]]; then
  echo "==> installing unit and restarting"
  ssh_ "mkdir -p ~/.config/containers/systemd \
        && cp '$REMOTE_DIR/deploy/alight.container' ~/.config/containers/systemd/ \
        && systemctl --user daemon-reload \
        && systemctl --user restart alight \
        && sleep 3 && systemctl --user --no-pager --lines=5 status alight"
fi
