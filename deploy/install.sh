#!/usr/bin/env bash
#
# Provision job-radar on a fresh Ubuntu/Debian VPS. Run as root:
#
#   sudo bash /tmp/job-radar/deploy/install.sh
#
# Idempotent — safe to re-run after pushing new code. On a re-run it skips
# discovery and seeding (both already done) and just restarts the service.

set -euo pipefail

APP_DIR=/opt/job-radar
APP_USER=radar
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_MAJOR=22

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m    %s\033[0m\n' "$*"; }

[[ $EUID -eq 0 ]] || { echo "run as root (sudo bash $0)"; exit 1; }

# --- Node ---------------------------------------------------------------------
# node:sqlite (used instead of a native module, so there is no compile step)
# requires Node 22.5+.
need_node=1
if command -v node >/dev/null 2>&1; then
  current=$(node -p 'process.versions.node.split(".").map(Number)[0]')
  current_minor=$(node -p 'process.versions.node.split(".").map(Number)[1]')
  if [[ $current -gt $NODE_MAJOR ]] || { [[ $current -eq $NODE_MAJOR ]] && [[ $current_minor -ge 5 ]]; }; then
    need_node=0
    log "Node $(node -v) already present"
  fi
fi

if [[ $need_node -eq 1 ]]; then
  log "Installing Node.js ${NODE_MAJOR}.x"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg --yes
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq
  apt-get install -y -qq nodejs >/dev/null
  log "Installed Node $(node -v)"
fi

# --- Swap (small instances) ----------------------------------------------------
# Oracle's Always Free VM.Standard.E2.1.Micro has 1 GB of RAM and ships with no
# swap. Parsing the largest job boards (Ashby/OpenAI is ~12 MB of JSON) can spike
# well past that, and the OOM killer would take the daemon down silently.
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
SWAP_MB=$(awk '/SwapTotal/ {print int($2/1024)}' /proc/meminfo)
if [[ $MEM_MB -lt 2048 && $SWAP_MB -lt 512 ]]; then
  log "Small instance detected (${MEM_MB} MB RAM, no swap) — adding a 2 GB swapfile"
  fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  # Prefer RAM, but allow spilling rather than dying.
  sysctl -qw vm.swappiness=20
  grep -q '^vm.swappiness' /etc/sysctl.conf || echo 'vm.swappiness=20' >> /etc/sysctl.conf
else
  log "Memory: ${MEM_MB} MB RAM, ${SWAP_MB} MB swap"
fi

# Cap V8's heap on small boxes so Node fails a single allocation rather than
# letting the kernel OOM-kill the whole process.
NODE_HEAP_MB=$(( MEM_MB < 1536 ? 512 : (MEM_MB < 4096 ? 1024 : 2048) ))

# --- User & files -------------------------------------------------------------
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  log "Creating service user '$APP_USER'"
  useradd --system --create-home --home-dir /home/$APP_USER --shell /usr/sbin/nologin "$APP_USER"
fi

FIRST_RUN=1
[[ -f "$APP_DIR/data/radar.db" ]] && FIRST_RUN=0

log "Syncing application into $APP_DIR"
mkdir -p "$APP_DIR"
# Copy everything except state and deps; data/ must survive re-deploys or we
# would lose the seen-set and re-alert on thousands of old postings.
tar -C "$SRC_DIR" \
  --exclude=node_modules --exclude=data --exclude=.git --exclude='*.log' \
  -cf - . | tar -C "$APP_DIR" -xf -

mkdir -p "$APP_DIR/data"

if [[ ! -f "$APP_DIR/.env" ]]; then
  echo "ERROR: $APP_DIR/.env is missing. Push it before running install." >&2
  exit 1
fi
chmod 600 "$APP_DIR/.env"
chown -R "$APP_USER:$APP_USER" "$APP_DIR"

# Run a command as the service user, from the app directory. `npm --prefix` is
# unreliable about which package.json it resolves, so always cd instead.
run_as() { sudo -u "$APP_USER" env HOME=/home/$APP_USER bash -c "cd $APP_DIR && $*"; }

log "Installing dependencies"
run_as "npm install --omit=dev --no-fund --no-audit" >/dev/null

# --- First-run setup ----------------------------------------------------------

if [[ $FIRST_RUN -eq 1 ]]; then
  if [[ ! -f "$APP_DIR/config/targets.yml" ]]; then
    log "Discovering target boards"
    run_as "node --no-warnings=ExperimentalWarning scripts/discover.js"
  fi

  # CRITICAL: without seeding, the first tick treats every currently-open
  # posting as brand new and fires tens of thousands of alerts.
  log "Seeding (marks all current postings as seen — sends nothing)"
  run_as "node --no-warnings=ExperimentalWarning scripts/seed.js"
else
  log "Existing database found — skipping discover/seed to preserve the seen-set"
fi

chown -R "$APP_USER:$APP_USER" "$APP_DIR"

# --- systemd ------------------------------------------------------------------
log "Installing systemd unit (V8 heap cap ${NODE_HEAP_MB} MB for ${MEM_MB} MB RAM)"
cp "$APP_DIR/deploy/job-radar.service" /etc/systemd/system/job-radar.service

# Size V8's old-space to the machine. On a 1 GB instance an unbounded heap lets
# a couple of concurrent 12 MB board parses push the box into the OOM killer,
# which takes down the whole process; a cap makes Node fail one allocation and
# keep running instead.
mkdir -p /etc/systemd/system/job-radar.service.d
cat > /etc/systemd/system/job-radar.service.d/10-memory.conf <<EOF
[Service]
Environment=NODE_OPTIONS=--max-old-space-size=${NODE_HEAP_MB}
EOF

systemctl daemon-reload
systemctl enable job-radar >/dev/null 2>&1
systemctl restart job-radar

sleep 3
if systemctl is-active --quiet job-radar; then
  log "job-radar is running"
else
  warn "service did not come up — check: journalctl -u job-radar -n 50"
  exit 1
fi

TZ_NOW=$(timedatectl show -p Timezone --value 2>/dev/null || echo unknown)
cat <<EOF

  Timezone is currently: $TZ_NOW
  The daily digest is sent after 08:00 local, so set this to yours:
      sudo timedatectl set-timezone America/New_York

  Follow the log:   journalctl -u job-radar -f
  Restart:          sudo systemctl restart job-radar
  Latency report:   cd $APP_DIR && sudo -u $APP_USER node --no-warnings=ExperimentalWarning scripts/latency-report.js

EOF
