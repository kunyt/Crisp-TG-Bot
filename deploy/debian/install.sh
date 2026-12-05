#!/usr/bin/env bash
# Install or upgrade crisp-tg-bot on Debian 13 (trixie) as a hardened systemd service.
# Installs the official Node.js 26 LTS build (Debian 13 ships Node.js 20, which lacks node:sqlite).
#
# Two layouts:
#
#   sudo deploy/debian/install.sh
#       Polling mode, standard Linux paths (/opt, /etc, /var/lib). No domain or open port needed.
#
#   sudo deploy/debian/install.sh --domain bot.example.com
#       Site (webhook) mode, OneinStack-style paths: the bot runs behind Nginx on its own domain
#       and Telegram / Crisp push updates to https://bot.example.com.
#         program + config + data  /www/wwwroot/<domain>/{app,config.yml,data}
#         logs                     /data/wwwlogs/<domain>_bot.log, <domain>_nginx.log
#         Nginx vhost              /usr/local/nginx/conf/vhost/<domain>.conf
#         certificate              /usr/local/nginx/conf/ssl/<domain>.{crt,key}
#
# Options:
#   --domain NAME        site mode for this domain
#   --dir PATH           site directory            (default /www/wwwroot/<domain>)
#   --log-dir PATH       log directory             (default /data/wwwlogs)
#   --nginx-vhost FILE   Nginx vhost file          (default /usr/local/nginx/conf/vhost/<domain>.conf)
#   --ssl-cert FILE      certificate (full chain)  (default /usr/local/nginx/conf/ssl/<domain>.crt)
#   --ssl-key FILE       certificate key           (default /usr/local/nginx/conf/ssl/<domain>.key)
#   --nginx-bin FILE     nginx binary              (default /usr/local/nginx/sbin/nginx, else nginx in PATH)
#   --no-nginx           do not write or reload the Nginx vhost (configure the proxy yourself)
#   --port N             local port the bot listens on, 127.0.0.1 only (default 3000)
#   --name NAME          systemd service name      (default crisp-tg-bot, or crisp-tg-bot-<domain>)
#   --user NAME          system user of the service in site mode (default crisp-tg-bot)
#   --skip-service       install files only, do not touch systemd (containers / CI)
#   --force              allow running on a release other than Debian 13
#   --rollback           switch back to the previous version and restart
#
# Site-mode settings are remembered in /etc/crisp-tg-bot/sites/<domain>.conf, so upgrading or
# rolling back only needs --domain again.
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

NODE_MAJOR=26
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SITES_DIR=/etc/crisp-tg-bot/sites

usage() {
  sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//' >&2
  exit 64
}

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

DOMAIN="" OPT_DIR="" OPT_LOG_DIR="" OPT_VHOST="" OPT_CERT="" OPT_KEY="" OPT_NGINX_BIN="" OPT_PORT="" OPT_NAME="" OPT_USER=""
NO_NGINX=0 SKIP_SERVICE=0 FORCE=0 ROLLBACK=0
need() { [[ $# -ge 2 && -n "$2" ]] || die "$1 needs a value"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) need "$@"; DOMAIN="$2"; shift ;;
    --dir) need "$@"; OPT_DIR="$2"; shift ;;
    --log-dir) need "$@"; OPT_LOG_DIR="$2"; shift ;;
    --nginx-vhost) need "$@"; OPT_VHOST="$2"; shift ;;
    --ssl-cert) need "$@"; OPT_CERT="$2"; shift ;;
    --ssl-key) need "$@"; OPT_KEY="$2"; shift ;;
    --nginx-bin) need "$@"; OPT_NGINX_BIN="$2"; shift ;;
    --port) need "$@"; OPT_PORT="$2"; shift ;;
    --name) need "$@"; OPT_NAME="$2"; shift ;;
    --user) need "$@"; OPT_USER="$2"; shift ;;
    --no-nginx) NO_NGINX=1 ;;
    --skip-service) SKIP_SERVICE=1 ;;
    --force) FORCE=1 ;;
    --rollback) ROLLBACK=1 ;;
    -h | --help) usage ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 64 ;;
  esac
  shift
done

[[ $EUID -eq 0 ]] || die "please run as root (sudo)"

if [[ -z "$DOMAIN" ]]; then
  for opt in "$OPT_DIR" "$OPT_LOG_DIR" "$OPT_VHOST" "$OPT_CERT" "$OPT_KEY" "$OPT_PORT" "$OPT_USER"; do
    [[ -z "$opt" ]] || die "--dir, --log-dir, --nginx-vhost, --ssl-*, --port and --user need --domain (site mode)"
  done
  SITE=0
  NAME="${OPT_NAME:-crisp-tg-bot}"
  APP_DIR=/opt/$NAME
  CONF_FILE=/etc/$NAME/config.yml
  ENV_FILE=/etc/$NAME/env
else
  # A hostname: letters, digits, dots and dashes only (it ends up in file names and Nginx config).
  [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] \
    || die "--domain must be a host name such as bot.example.com"
  DOMAIN="${DOMAIN,,}"
  SITE=1
  # Settings of the previous install of this domain are the defaults; options override them.
  SITE_DIR="" LOG_DIR="" VHOST="" SSL_CERT="" SSL_KEY="" NGINX_BIN="" PORT="" NAME="" SVC_USER=""
  if [[ -f "$SITES_DIR/$DOMAIN.conf" ]]; then
    # shellcheck disable=SC1090
    . "$SITES_DIR/$DOMAIN.conf"
    log "Using the saved settings of $DOMAIN ($SITES_DIR/$DOMAIN.conf)"
  fi
  SITE_DIR="${OPT_DIR:-${SITE_DIR:-/www/wwwroot/$DOMAIN}}"
  LOG_DIR="${OPT_LOG_DIR:-${LOG_DIR:-/data/wwwlogs}}"
  VHOST="${OPT_VHOST:-${VHOST:-/usr/local/nginx/conf/vhost/$DOMAIN.conf}}"
  SSL_CERT="${OPT_CERT:-${SSL_CERT:-/usr/local/nginx/conf/ssl/$DOMAIN.crt}}"
  SSL_KEY="${OPT_KEY:-${SSL_KEY:-/usr/local/nginx/conf/ssl/$DOMAIN.key}}"
  NGINX_BIN="${OPT_NGINX_BIN:-$NGINX_BIN}"
  PORT="${OPT_PORT:-${PORT:-3000}}"
  NAME="${OPT_NAME:-${NAME:-crisp-tg-bot-$DOMAIN}}"
  SVC_USER="${OPT_USER:-${SVC_USER:-crisp-tg-bot}}"
  [[ "$PORT" =~ ^[0-9]+$ && "$PORT" -ge 1 && "$PORT" -le 65535 ]] || die "--port must be a number between 1 and 65535"
  for p in "$SITE_DIR" "$LOG_DIR" "$VHOST" "$SSL_CERT" "$SSL_KEY"; do
    [[ "$p" == /* && "$p" != *[[:space:]]* ]] || die "paths must be absolute and contain no spaces: $p"
  done
  [[ "$SITE_DIR" != / ]] || die "--dir cannot be /"
  APP_DIR=$SITE_DIR/app
  CONF_FILE=$SITE_DIR/config.yml
  ENV_FILE=$SITE_DIR/env
  DATA_DIR=$SITE_DIR/data
  # Only for certificate validation (/.well-known/acme-challenge); nothing else is served from disk.
  WEB_ROOT=$SITE_DIR/public
  BOT_LOG=$LOG_DIR/${DOMAIN}_bot.log
  NGINX_LOG=$LOG_DIR/${DOMAIN}_nginx.log
fi
[[ "$NAME" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "--name may only contain letters, digits, '.', '_' and '-'"
PREV_DIR=$APP_DIR.prev
STAGE_DIR=$APP_DIR.new
UNIT_FILE=/etc/systemd/system/$NAME.service

# Swap the current and previous versions (used by --rollback and by a failed upgrade).
swap_versions() {
  [[ -d "$PREV_DIR" ]] || die "no previous version in $PREV_DIR to roll back to"
  rm -rf "$APP_DIR.swap"
  mv "$APP_DIR" "$APP_DIR.swap"
  mv "$PREV_DIR" "$APP_DIR"
  mv "$APP_DIR.swap" "$PREV_DIR"
}

# True when the service is running, did not restart during the check, and (site mode) answers HTTP.
service_healthy() {
  local before after
  before="$(systemctl show -p NRestarts --value "$NAME")"
  sleep 15
  after="$(systemctl show -p NRestarts --value "$NAME")"
  systemctl is-active --quiet "$NAME" && [[ "$before" == "$after" ]] || return 1
  if [[ $SITE -eq 1 ]]; then
    curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:$PORT/healthz" || return 1
  fi
}

logs_hint() {
  if [[ $SITE -eq 1 ]]; then echo "tail -f $BOT_LOG"; else echo "journalctl -u $NAME -f"; fi
}

if [[ $ROLLBACK -eq 1 ]]; then
  swap_versions
  systemctl restart "$NAME"
  log "Rolled back to the previous version. Logs: $(logs_hint)"
  exit 0
fi

# shellcheck disable=SC1091
. /etc/os-release
if [[ "${ID:-}" != debian || "${VERSION_ID:-}" != 13 ]]; then
  [[ $FORCE -eq 1 ]] || die "this script targets Debian 13 (found ${PRETTY_NAME:-unknown}); use --force to continue anyway"
  log "Not Debian 13 (${PRETTY_NAME:-unknown}), continuing because of --force"
fi

# Site mode: find Nginx before changing anything.
if [[ $SITE -eq 1 && $NO_NGINX -eq 0 ]]; then
  if [[ -z "$NGINX_BIN" ]]; then
    if [[ -x /usr/local/nginx/sbin/nginx ]]; then NGINX_BIN=/usr/local/nginx/sbin/nginx
    else NGINX_BIN="$(command -v nginx || true)"; fi
  fi
  [[ -n "$NGINX_BIN" && -x "$NGINX_BIN" ]] \
    || die "Nginx not found (OneinStack installs it to /usr/local/nginx); use --nginx-bin, or --no-nginx to set up the proxy yourself"
  [[ -d "$(dirname "$VHOST")" ]] || die "Nginx vhost directory $(dirname "$VHOST") does not exist; use --nginx-vhost"
fi

# Site mode: the port must be free, unless it is this service that is using it.
if [[ $SITE -eq 1 && $SKIP_SERVICE -eq 0 ]] && ! systemctl is-active --quiet "$NAME" 2>/dev/null; then
  if [[ -n "$(ss -Hltn "sport = :$PORT" 2>/dev/null)" ]]; then
    die "port $PORT is already in use on this server; choose another one with --port"
  fi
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
install -d -m 0755 "$(dirname "$APP_DIR")"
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
  log "Previous version kept in $PREV_DIR (sudo $0${DOMAIN:+ --domain $DOMAIN} --rollback to return to it)"
fi
mv "$STAGE_DIR" "$APP_DIR"
EXEC_START="$(command -v node) $APP_DIR/dist/index.js"

NEW_CONFIG=0
install -d -m 0700 "$(dirname "$CONF_FILE")"
[[ $SITE -eq 0 ]] || chmod 0755 "$SITE_DIR" # the site directory itself; config.yml stays 0600
if [[ ! -f "$CONF_FILE" ]]; then
  install -m 0600 "$SRC_DIR/config.yml.example" "$CONF_FILE"
  NEW_CONFIG=1
fi

if [[ $SITE -eq 1 ]]; then
  if ! id -u "$SVC_USER" >/dev/null 2>&1; then
    log "Creating system user $SVC_USER"
    useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$SVC_USER"
  fi
  install -d -m 0700 -o "$SVC_USER" -g "$(id -gn "$SVC_USER")" "$DATA_DIR"
  install -d -m 0755 "$WEB_ROOT" "$LOG_DIR"
  # The log shows the secret Crisp hook URL: readable by root and the adm group only.
  if [[ ! -e "$BOT_LOG" ]]; then install -m 0640 -g adm /dev/null "$BOT_LOG"; fi
  install -d -m 0755 "$SITES_DIR"
  cat >"$SITES_DIR/$DOMAIN.conf" <<EOF
# Written by install.sh; used as defaults when it is run again with --domain $DOMAIN.
SITE_DIR=$SITE_DIR
LOG_DIR=$LOG_DIR
VHOST=$VHOST
SSL_CERT=$SSL_CERT
SSL_KEY=$SSL_KEY
NGINX_BIN=$NGINX_BIN
PORT=$PORT
NAME=$NAME
SVC_USER=$SVC_USER
EOF
else
  install -d -m 0755 /var/lib/"$NAME"
fi

if [[ $SITE -eq 1 ]]; then
  # The service appends to the log file, so rotate by copying (the open file keeps its offset).
  cat >"/etc/logrotate.d/$NAME" <<EOF
$BOT_LOG {
  daily
  rotate 14
  missingok
  notifempty
  compress
  delaycompress
  copytruncate
  create 0640 root adm
}
EOF
fi

# Write the Nginx vhost: HTTPS reverse proxy when the certificate exists, otherwise HTTP only
# (enough to obtain a certificate), and re-run the installer afterwards.
HTTPS=0
IPV6=0
if [[ -s /proc/net/if_inet6 ]]; then IPV6=1; fi
write_vhost() {
  local tmp="$VHOST.tmp"
  if [[ -s "$SSL_CERT" && -s "$SSL_KEY" ]]; then HTTPS=1; fi
  {
    echo "# Written by crisp-tg-bot install.sh (--domain $DOMAIN); re-running the installer overwrites it."
    echo "server {"
    echo "  listen 80;"
    if [[ $IPV6 -eq 1 ]]; then echo "  listen [::]:80;"; fi
    echo "  server_name $DOMAIN;"
    echo "  access_log $NGINX_LOG combined;"
    echo "  location ^~ /.well-known/acme-challenge/ { root $WEB_ROOT; }"
    if [[ $HTTPS -eq 1 ]]; then
      echo "  location / { return 301 https://\$host\$request_uri; }"
      echo "}"
      echo "server {"
      echo "  listen 443 ssl;"
      if [[ $IPV6 -eq 1 ]]; then echo "  listen [::]:443 ssl;"; fi
      echo "  server_name $DOMAIN;"
      echo "  access_log $NGINX_LOG combined;"
      echo "  ssl_certificate $SSL_CERT;"
      echo "  ssl_certificate_key $SSL_KEY;"
      echo "  ssl_protocols TLSv1.2 TLSv1.3;"
    else
      echo "  # No certificate yet ($SSL_CERT): Telegram and Crisp only push to https://."
    fi
    echo "  client_max_body_size 2m;"
    echo "  location / {"
    echo "    proxy_pass http://127.0.0.1:$PORT;"
    echo "    proxy_http_version 1.1;"
    echo "    proxy_set_header Connection \"\";"
    echo "    proxy_set_header Host \$host;"
    echo "    proxy_set_header X-Real-IP \$remote_addr;"
    echo "    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;"
    echo "    proxy_set_header X-Forwarded-Proto \$scheme;"
    echo "    proxy_connect_timeout 5s;"
    echo "    proxy_read_timeout 30s;"
    echo "  }"
    echo "}"
  } >"$tmp"
  if [[ -f "$VHOST" ]]; then cp -a "$VHOST" "$VHOST.bak"; fi
  mv "$tmp" "$VHOST"
  if ! "$NGINX_BIN" -t >/dev/null 2>&1; then
    "$NGINX_BIN" -t || true
    if [[ -f "$VHOST.bak" ]]; then mv "$VHOST.bak" "$VHOST"; else rm -f "$VHOST"; fi
    die "nginx -t failed with the new $VHOST; the previous vhost was restored"
  fi
  rm -f "$VHOST.bak"
  local mode="HTTP only, no certificate yet"
  if [[ $HTTPS -eq 1 ]]; then mode=HTTPS; fi
  if "$NGINX_BIN" -s reload 2>/dev/null || systemctl reload nginx 2>/dev/null; then
    log "Nginx vhost written to $VHOST and reloaded ($mode)"
  else
    warn "Nginx vhost written to $VHOST ($mode), but Nginx could not be reloaded: is it running?"
  fi
}
if [[ $SITE -eq 1 && $NO_NGINX -eq 0 ]]; then write_vhost; fi
if [[ $SITE -eq 1 && $NO_NGINX -eq 0 && $HTTPS -eq 0 ]]; then
  warn "no certificate at $SSL_CERT / $SSL_KEY. Issue one, e.g. with acme.sh, then run this script again:"
  echo "    ~/.acme.sh/acme.sh --issue -d $DOMAIN -w $WEB_ROOT"
  echo "    ~/.acme.sh/acme.sh --install-cert -d $DOMAIN --key-file $SSL_KEY --fullchain-file $SSL_CERT --reloadcmd '$NGINX_BIN -s reload'"
  echo "    sudo $0 --domain $DOMAIN"
fi

if [[ $SKIP_SERVICE -eq 1 ]]; then
  log "Installed to $APP_DIR (service not configured). Run with:"
  if [[ $SITE -eq 1 ]]; then
    echo "    CONFIG_FILE=$CONF_FILE DATA_DIR=$DATA_DIR SERVER_MODE=webhook SERVER_PUBLIC_URL=https://$DOMAIN SERVER_PORT=$PORT $EXEC_START"
  else
    echo "    CONFIG_FILE=$CONF_FILE DATA_DIR=/var/lib/$NAME $EXEC_START"
  fi
  exit 0
fi

if [[ $SITE -eq 1 ]]; then
  # Fixed user with a data directory in the site; logs go to the OneinStack log directory.
  # The address settings come from the install options, so the config file needs no edits.
  RUN_AS="User=$SVC_USER
Group=$(id -gn "$SVC_USER")
ReadWritePaths=$DATA_DIR
Environment=DATA_DIR=$DATA_DIR
Environment=SERVER_MODE=webhook
Environment=SERVER_PUBLIC_URL=https://$DOMAIN
Environment=SERVER_LISTEN=127.0.0.1
Environment=SERVER_PORT=$PORT
StandardOutput=append:$BOT_LOG
StandardError=append:$BOT_LOG"
else
  RUN_AS="DynamicUser=yes
StateDirectory=$NAME
Environment=DATA_DIR=%S/$NAME"
fi

log "Writing $UNIT_FILE"
cat >"$UNIT_FILE" <<EOF
[Unit]
Description=Crisp <-> Telegram customer support bridge${DOMAIN:+ ($DOMAIN)}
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

# Secrets are handed over as a credential: the config file itself stays readable by root only.
$RUN_AS
LoadCredential=config.yml:$CONF_FILE
Environment=CONFIG_FILE=%d/config.yml
Environment=NODE_ENV=production
EnvironmentFile=-$ENV_FILE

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
  log "Created $CONF_FILE from the example. Fill it in, then start the service:"
  echo "    sudo nano $CONF_FILE"
  echo "    sudo systemctl start $NAME && $(logs_hint)"
  if [[ $SITE -eq 1 ]]; then
    echo "Then paste the Crisp Web Hook URL printed in the log into the Crisp plugin settings:"
    echo "    grep 'Crisp Web Hook URL' $BOT_LOG | tail -1"
  fi
else
  systemctl restart "$NAME"
  log "Service restarted, checking that it stays up"
  if service_healthy; then
    log "Service is running${DOMAIN:+ at https://$DOMAIN}. Logs: $(logs_hint)"
  elif [[ -d "$PREV_DIR" ]]; then
    swap_versions
    systemctl restart "$NAME"
    die "the new version did not stay up; rolled back to the previous version (see $(logs_hint))"
  else
    die "the service did not stay up (see $(logs_hint))"
  fi
fi
