#!/usr/bin/env bash
# Builds the alight image with podman or docker (whichever is installed; set CONTAINER_ENGINE to
# choose), optionally saving it as a tar that `podman load` / `docker load` can read elsewhere.
# Usage: scripts/build-image.sh [-t name:tag] [--save alight.tar]
# x86_64 only: the bundled Firefox 84 and Flash Player are x86_64 builds.
set -euo pipefail

cd "$(dirname "$0")/.."

tag='alight:latest'
save=''
while [ $# -gt 0 ]; do
  case "$1" in
    -t|--tag) tag="${2:?missing image name}"; shift 2 ;;
    --save) save="${2:?missing tar path}"; shift 2 ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

engine="${CONTAINER_ENGINE:-}"
if [ -z "$engine" ]; then
  for e in podman docker; do
    command -v "$e" >/dev/null 2>&1 && { engine="$e"; break; }
  done
fi
[ -n "$engine" ] || { echo 'neither podman nor docker is installed' >&2; exit 1; }

case "$(uname -m)" in
  x86_64|amd64) ;;
  *) echo "warning: $(uname -m) host; the image's Firefox and Flash are x86_64 only" >&2 ;;
esac

# podman builds OCI images by default, and OCI has no HEALTHCHECK: the image would never report
# healthy. The docker format keeps it (docker itself always uses that format).
format=()
[ "$(basename "$engine")" = podman ] && format=(--format docker)

echo "building $tag with $engine"
"$engine" build ${format[@]+"${format[@]}"} -f Containerfile -t "$tag" .

if [ -n "$save" ]; then
  "$engine" save -o "$save" "$tag"
  echo "saved $save (load it with: $engine load -i $save)"
fi
