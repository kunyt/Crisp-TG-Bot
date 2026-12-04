#!/usr/bin/env bash
# Install or upgrade crisp-tg-bot on Debian 13 (trixie) as a hardened systemd service.
# Installs the official Node.js 26 LTS build (Debian 13 ships Node.js 20, which lacks node:sqlite).
#
#   sudo deploy/debian/install.sh
#
# Options:
#   --skip-service   install files only, do not touch systemd (containers / CI)
#   --force          allow running on a release other than Debian 13
#   --rollback       switch back to the previous version and restart
#
# Environment (optional, for restricted networks; pass with `sudo env NAME=value ...`):
#   NODE_MIRROR            Node.js download base, default https://nodejs.org/dist
#   NODE_RELEASE_KEYS_URL  keyring of Node.js releasers, default from github.com/nodejs/release-keys
#   npm_config_registry    npm registry used for the build
#
# Re-running the script upgrades: the new version is built next to the running one and only
# swapped in when the build succeeded; if the restarted service does not stay up, the previous
# version is restored automatically.
set -euo pipefail

NAME=crisp-tg-bot
APP_DIR=/opt/$NAME
PREV_DIR=$APP_DIR.prev
STAGE_DIR=$APP_DIR.new
CONF_DIR=/etc/$NAME
STATE_DIR=/var/lib/$NAME
UNIT_FILE=/etc/systemd/system/$NAME.service
NODE_MAJOR=26
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

SKIP_SERVICE=0
FORCE=0
ROLLBACK=0
for arg in "$@"; do
  case "$arg" in
    --skip-service) SKIP_SERVICE=1 ;;
    --force) FORCE=1 ;;
    --rollback) ROLLBACK=1 ;;
    *) echo "usage: $0 [--skip-service] [--force] [--rollback]" >&2; exit 64 ;;
  esac
done

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "please run as root (sudo)"

# Swap the current and previous versions (used by --rollback and by a failed upgrade).
swap_versions() {
  [[ -d "$PREV_DIR" ]] || die "no previous version in $PREV_DIR to roll back to"
  rm -rf "$APP_DIR.swap"
  mv "$APP_DIR" "$APP_DIR.swap"
  mv "$PREV_DIR" "$APP_DIR"
  mv "$APP_DIR.swap" "$PREV_DIR"
}

# True when the service is running and did not restart during the check.
service_healthy() {
  local before after
  before="$(systemctl show -p NRestarts --value "$NAME")"
  sleep 15
  after="$(systemctl show -p NRestarts --value "$NAME")"
  systemctl is-active --quiet "$NAME" && [[ "$before" == "$after" ]]
}

if [[ $ROLLBACK -eq 1 ]]; then
  swap_versions
  systemctl restart "$NAME"
  log "Rolled back to the previous version. Logs: journalctl -u $NAME -f"
  exit 0
fi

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
# gpgv: verifies the signature of the Node.js release.
apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils libatomic1 gpgv >/dev/null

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
  # NODE_MIRROR / NODE_RELEASE_KEYS_URL: alternative sources for restricted networks. The
  # signature check below still applies, so a mirror cannot slip in a modified build.
  local base="${NODE_MIRROR:-https://nodejs.org/dist}/latest-v${NODE_MAJOR}.x"
  local keys_url="${NODE_RELEASE_KEYS_URL:-https://github.com/nodejs/release-keys/raw/HEAD/gpg/pubring.kbx}"
  local tmp file
  tmp="$(mktemp -d)"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  # The checksum file is signed by a Node.js releaser. Their keys come from a second source
  # (GitHub), so a tampered download from nodejs.org alone cannot pass.
  curl -fsSL "$base/SHASUMS256.txt.sig" -o "$tmp/SHASUMS256.txt.sig"
  curl -fsSL "$keys_url" -o "$tmp/pubring.kbx"
  gpgv --keyring "$tmp/pubring.kbx" "$tmp/SHASUMS256.txt.sig" "$tmp/SHASUMS256.txt" 2>/dev/null \
    || die "the Node.js checksum file is not signed by a Node.js release key"
  file="$(grep -oE "node-v${NODE_MAJOR}\.[0-9]+\.[0-9]+-linux-${arch}\.tar\.xz" "$tmp/SHASUMS256.txt" | head -1)"
  [[ -n "$file" ]] || die "could not find a Node.js ${NODE_MAJOR} build for linux-${arch}"
  log "Downloading $file from ${base%/latest-*} (signature verified)"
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

# Build next to the running version, as an unprivileged user, without package install scripts.
log "Building in $STAGE_DIR"
rm -rf "$STAGE_DIR"
install -d -m 0755 "$STAGE_DIR"
cp -a "$SRC_DIR/package.json" "$SRC_DIR/package-lock.json" "$SRC_DIR/tsconfig.json" \
  "$SRC_DIR/tsconfig.build.json" "$SRC_DIR/src" "$STAGE_DIR/"
chown -R nobody:nogroup "$STAGE_DIR"
build() {
  # shellcheck disable=SC2016 # $1 is expanded by the inner shell
  runuser -u nobody -- env HOME="$STAGE_DIR" npm_config_cache="$STAGE_DIR/.npm" PATH="$PATH" \
    sh -c 'cd "$1" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error \
      && npm run -s build && npm prune --omit=dev --ignore-scripts --loglevel=error' sh "$STAGE_DIR"
}
build || { rm -rf "$STAGE_DIR"; die "build failed; the installed version was not changed"; }
rm -rf "$STAGE_DIR/.npm"
chown -R root:root "$STAGE_DIR"

# Keep the current version for rollback, then switch.
rm -rf "$PREV_DIR"
if [[ -d "$APP_DIR" ]]; then
  mv "$APP_DIR" "$PREV_DIR"
  log "Previous version kept in $PREV_DIR (sudo $0 --rollback to return to it)"
fi
mv "$STAGE_DIR" "$APP_DIR"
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
  log "Service restarted, checking that it stays up"
  if service_healthy; then
    log "Service is running. Logs: journalctl -u $NAME -f"
  elif [[ -d "$PREV_DIR" ]]; then
    swap_versions
    systemctl restart "$NAME"
    die "the new version did not stay up; rolled back to the previous version (see journalctl -u $NAME)"
  else
    die "the service did not stay up (see journalctl -u $NAME)"
  fi
fi
