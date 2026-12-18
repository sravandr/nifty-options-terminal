#!/usr/bin/env bash
# Update the code and restart the terminal. Refused in market hours (Mon-Fri 09:00-15:45 IST), when
# a restart would leave positions without order updates for a few seconds, unless --force is given.
#   sudo bash /opt/nifty-terminal/deploy/linux/update.sh [--force]
set -euo pipefail
APP=/opt/nifty-terminal
[[ $EUID -eq 0 ]] || { echo "Run with sudo."; exit 1; }
now=$(TZ=Asia/Kolkata date +%u%H%M)
day=${now:0:1}; hm=$((10#${now:1}))
if [[ "${1:-}" != "--force" && $day -le 5 && $hm -ge 900 && $hm -le 1545 ]]; then
  echo "Market hours: update after 15:45 IST, or pass --force."; exit 1
fi
cd "$APP"
git config --global --get-all safe.directory 2>/dev/null | grep -qx "$APP" || git config --global --add safe.directory "$APP"
owner=$(stat -c %U "$APP")          # git runs as the checkout's owner, with that user's deploy key
before=$(git rev-parse HEAD)
sudo -u "$owner" git -C "$APP" pull --ff-only
"$APP/.venv/bin/pip" install -q -r requirements.txt
install -m 644 deploy/linux/nifty-terminal*.service deploy/linux/nifty-terminal-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl restart nifty-terminal
echo "Updated $(git rev-parse --short "$before") -> $(git rev-parse --short HEAD); restarted."
systemctl --no-pager --lines=5 status nifty-terminal || true
