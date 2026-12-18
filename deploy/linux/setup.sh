#!/usr/bin/env bash
# One-time setup of the NIFTY Terminal on an Ubuntu 22.04/24.04 server (AWS or Oracle, Mumbai).
# Run from the checkout at /opt/nifty-terminal:   sudo bash deploy/linux/setup.sh [--firewall]
# Safe to run again: it never overwrites /etc/nifty-terminal/terminal.env or the .local data.
set -euo pipefail

APP=/opt/nifty-terminal
ENV_DIR=/etc/nifty-terminal
SERVICE_USER=nifty
FIREWALL=0
[[ "${1:-}" == "--firewall" ]] && FIREWALL=1

[[ $EUID -eq 0 ]] || { echo "Run with sudo."; exit 1; }
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
[[ "$HERE" == "$APP" ]] || { echo "Put the checkout at $APP (found $HERE): sudo git clone <repo> $APP"; exit 1; }
. /etc/os-release
[[ "${ID:-}" == "ubuntu" ]] || echo "Warning: written for Ubuntu; this is ${PRETTY_NAME:-unknown}."

echo "== Packages"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-venv python3-pip git curl ca-certificates >/dev/null

echo "== Clock: Asia/Kolkata, synchronised"
timedatectl set-timezone Asia/Kolkata
timedatectl set-ntp true || true    # AWS and Oracle images run chrony against the provider's time source
timedatectl show -p NTPSynchronized --value | grep -q yes || echo "Note: the clock is not synchronised yet; check 'timedatectl' before market hours."

echo "== Service user '$SERVICE_USER' (no login)"
id -u "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --home-dir "$APP" --shell /usr/sbin/nologin "$SERVICE_USER"
mkdir -p "$APP/.local/backups"
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP/.local"
chmod 750 "$APP/.local"

echo "== Python packages"
[[ -d "$APP/.venv" ]] || python3 -m venv "$APP/.venv"
"$APP/.venv/bin/pip" install -q --upgrade pip
"$APP/.venv/bin/pip" install -q -r "$APP/requirements.txt"

echo "== Settings: $ENV_DIR/terminal.env"
mkdir -p "$ENV_DIR"
if [[ ! -f "$ENV_DIR/terminal.env" ]]; then
  cp "$APP/deploy/linux/terminal.env.example" "$ENV_DIR/terminal.env"
  echo "Created it from the example: fill in the FYERS app, secret and static IP."
fi
chown "root:$SERVICE_USER" "$ENV_DIR/terminal.env"
chmod 640 "$ENV_DIR/terminal.env"
chmod +x "$APP/deploy/linux/"*.sh

echo "== systemd"
install -m 644 "$APP/deploy/linux/nifty-terminal.service" /etc/systemd/system/
install -m 644 "$APP/deploy/linux/nifty-terminal-backup.service" /etc/systemd/system/
install -m 644 "$APP/deploy/linux/nifty-terminal-backup.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now nifty-terminal-backup.timer >/dev/null
systemctl enable nifty-terminal.service >/dev/null

if [[ $FIREWALL -eq 1 ]]; then
  echo "== Firewall: SSH only"
  apt-get install -y -qq ufw >/dev/null
  ufw allow OpenSSH >/dev/null
  ufw --force enable >/dev/null
  ufw status
fi

echo
if grep -q "change-me\|XXXXXXXXXX" "$ENV_DIR/terminal.env"; then
  echo "Next: sudo nano $ENV_DIR/terminal.env, then:"
  echo "  sudo -u $SERVICE_USER bash -c 'set -a; . $ENV_DIR/terminal.env; $APP/.venv/bin/python $APP/deploy/preflight.py'"
  echo "  sudo systemctl start nifty-terminal"
else
  systemctl restart nifty-terminal
  echo "Started. Logs: journalctl -u nifty-terminal -f"
fi
