#!/usr/bin/env bash
# Install or upgrade crisp-tg-bot on Debian 13 (trixie) as a hardened systemd service.
# Installs the official Node.js 26 LTS build (Debian 13 ships Node.js 20, which lacks node:sqlite).
#
#   sudo deploy/debian/install.sh
#
# Options:
#   --skip-service   install files only, do not touch systemd (containers / CI)
#   --force          allow running on a release other than Debian 13
#
# Re-running the script upgrades the code in place and restarts the service.
set -euo pipefail

NAME=crisp-tg-bot
APP_DIR=/opt/$NAME
CONF_DIR=/etc/$NAME
STATE_DIR=/var/lib/$NAME
UNIT_FILE=/etc/systemd/system/$NAME.service
NODE_MAJOR=26
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

SKIP_SERVICE=0
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --skip-service) SKIP_SERVICE=1 ;;
    --force) FORCE=1 ;;
    *) echo "usage: $0 [--skip-service] [--force]" >&2; exit 64 ;;
  esac
done

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "please run as root (sudo)"

# shellcheck disable=SC1091
. /etc/os-release
if [[ "${ID:-}" != debian || "${VERSION_ID:-}" != 13 ]]; then
  [[ $FORCE -eq 1 ]] || die "this script targets Debian 13 (found ${PRETTY_NAME:-unknown}); use --force to continue anyway"
  log "Not Debian 13 (${PRETTY_NAME:-unknown}), continuing because of --force"
fi

export DEBIAN_FRONTEND=noninteractive
log "Installing system packages"
apt-get update -qq
# libatomic1: required by the official Node.js Linux binaries, missing on minimal Debian installs.
apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils libatomic1 >/dev/null

install -d -m 0755 "$APP_DIR"

install_nodejs() {
  if command -v node >/dev/null && [[ "$(node -p 'process.versions.node.split(".")[0]')" -ge $NODE_MAJOR ]]; then
    log "Using existing Node.js $(node --version)"
    return
  fi
  local arch
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) die "unsupported architecture $(uname -m)" ;;
  esac
  # Debian 13 ships Node.js 20, which lacks node:sqlite; install the official LTS build instead.
  local base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  local tmp file
  tmp="$(mktemp -d)"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file="$(grep -oE "node-v${NODE_MAJOR}\.[0-9]+\.[0-9]+-linux-${arch}\.tar\.xz" "$tmp/SHASUMS256.txt" | head -1)"
  [[ -n "$file" ]] || die "could not find a Node.js ${NODE_MAJOR} build for linux-${arch}"
  log "Downloading $file from nodejs.org"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --quiet -) || die "checksum mismatch for $file"
  rm -rf /usr/local/lib/nodejs && install -d /usr/local/lib/nodejs
  tar -xJf "$tmp/$file" -C /usr/local/lib/nodejs --strip-components=1
  for bin in node npm npx; do ln -sf "/usr/local/lib/nodejs/bin/$bin" "/usr/local/bin/$bin"; done
  rm -rf "$tmp"
  local version
  version="$(/usr/local/bin/node --version)" || die "the installed Node.js binary does not run (see the error above)"
  log "Installed Node.js $version"
}

install_nodejs

log "Copying application to $APP_DIR"
rm -rf "$APP_DIR/src" "$APP_DIR/dist"
cp -a "$SRC_DIR/package.json" "$SRC_DIR/package-lock.json" "$SRC_DIR/tsconfig.json" \
  "$SRC_DIR/tsconfig.build.json" "$SRC_DIR/src" "$APP_DIR/"
log "Installing dependencies and building"
(cd "$APP_DIR" && npm ci --no-audit --no-fund --loglevel=error && npm run -s build && npm prune --omit=dev --loglevel=error)
EXEC_START="$(command -v node) $APP_DIR/dist/index.js"
EXAMPLE="$SRC_DIR/config.yml.example"

NEW_CONFIG=0
install -d -m 0700 "$CONF_DIR"
if [[ ! -f "$CONF_DIR/config.yml" ]]; then
  install -m 0600 "$EXAMPLE" "$CONF_DIR/config.yml"
  NEW_CONFIG=1
fi
install -d -m 0755 "$STATE_DIR"

if [[ $SKIP_SERVICE -eq 1 ]]; then
  log "Installed to $APP_DIR (service not configured). Run with:"
  echo "    CONFIG_FILE=$CONF_DIR/config.yml DATA_DIR=$STATE_DIR $EXEC_START"
  exit 0
fi

log "Writing $UNIT_FILE"
cat >"$UNIT_FILE" <<EOF
[Unit]
Description=Crisp <-> Telegram customer support bridge
Documentation=https://github.com/kunyt/Crisp-TG-Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$EXEC_START
WorkingDirectory=$APP_DIR
Restart=on-failure
RestartSec=5s
# Exit code 2 = invalid configuration: do not restart in a loop.
RestartPreventExitStatus=2

# Runs as a throw-away user; secrets are handed over as a credential (root-only file).
DynamicUser=yes
StateDirectory=$NAME
LoadCredential=config.yml:$CONF_DIR/config.yml
Environment=CONFIG_FILE=%d/config.yml
Environment=DATA_DIR=%S/$NAME
Environment=NODE_ENV=production
EnvironmentFile=-$CONF_DIR/env

# Hardening
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
# Blocked syscalls fail with EPERM instead of killing the process (e.g. libuv probing io_uring).
SystemCallErrorNumber=EPERM
CapabilityBoundingSet=
UMask=0077

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$NAME" >/dev/null

if [[ $NEW_CONFIG -eq 1 ]]; then
  log "Created $CONF_DIR/config.yml from the example. Fill it in, then start the service:"
  echo "    sudo nano $CONF_DIR/config.yml"
  echo "    sudo systemctl start $NAME && journalctl -u $NAME -f"
else
  systemctl restart "$NAME"
  log "Service restarted. Logs: journalctl -u $NAME -f"
fi
