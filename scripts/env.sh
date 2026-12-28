# Deployment settings for deploy.sh and e2e-remote.sh. Nothing about the server is kept in
# the repo: set the variables in the environment, or in a git-ignored .env.deploy at the
# repo root (see .env.deploy.example). The environment wins over the file.
#   ALIGHT_SSH_HOST     user@host of the server (required)
#   ALIGHT_SSH_PORT     ssh port (default 22)
#   ALIGHT_SSH_KEY      ssh private key (default: ssh's own choice)
#   ALIGHT_FIXTURE_HOST the server's public IP, for e2e fixtures (e2e-remote.sh only)

if [ -f .env.deploy ]; then
  # KEY=value lines only; nothing in the file is run as code.
  while IFS='=' read -r k v || [ -n "$k" ]; do
    [[ $k =~ ^[A-Z_][A-Z0-9_]*$ ]] || continue
    v="${v%$'\r'}"
    [ -z "${!k:-}" ] && export "$k=$v"
  done < .env.deploy
fi

: "${ALIGHT_SSH_HOST:?set ALIGHT_SSH_HOST (user@host), in the environment or .env.deploy}"
HOST="$ALIGHT_SSH_HOST"
PORT="${ALIGHT_SSH_PORT:-22}"
SSH_KEY_ARGS=()
[ -n "${ALIGHT_SSH_KEY:-}" ] && SSH_KEY_ARGS=(-i "${ALIGHT_SSH_KEY/#\~/$HOME}")

ssh_() { ssh -o BatchMode=yes -p "$PORT" "${SSH_KEY_ARGS[@]}" "$HOST" "$@"; }
