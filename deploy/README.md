# Deploying Live trading

The whole terminal (collector, charts, Paper/Live desk) runs on a small Linux server in Mumbai with a
static public IP, which is whitelisted on a FYERS **trading app**. You reach it from your PC through an
SSH tunnel; nothing is open to the internet except SSH. The home PC fallback (a static IP from your
internet provider) uses the same code with different start-up files. The code is the same on every host.

Status: **built and tested against a fake FYERS API, not yet run on a server or against FYERS' live
order API.** Follow the go-live checklist in `TRADING_PLAN.md` on the first day.

| | AWS (Mumbai, ap-south-1) | Oracle Cloud (Mumbai, ap-mumbai-1) | Home PC (fallback) |
|---|---|---|---|
| Machine | t4g.small (2 vCPU, 2 GB, Arm) or t3.small | Always Free VM.Standard.A1.Flex (e.g. 2 OCPU, 12 GB) | your PC |
| Static IP | Elastic IP | Reserved public IP | from the internet provider |
| Cost | roughly ₹1,500–1,800 a month with 30 GB disk and the IPv4 charge: check the AWS calculator | ₹0 within Always Free limits; A1 capacity in Mumbai is often "out of capacity" | the provider's static-IP fee |
| Runs when your PC is off | yes | yes (Oracle may reclaim idle free VMs; this one is not idle) | no |
| Setup | `deploy/linux/` | `deploy/linux/` | `deploy/windows/` |

## 1. Before you deploy

1. Finish the Paper checks: the "Live-session checklist" in `TRADING_PLAN.md`, and enough Paper sessions for the go-live check on the Trades page.
2. Create the server (section 2 or 3) first, so you know its static IP.
3. In the FYERS API dashboard, create a **trading app** (app type 200; its App ID ends in `-200`) with:
   - the server's static IP whitelisted (FYERS allows one change in 7 days, and one app per IP);
   - redirect URL `http://127.0.0.1:4180/api/auth/callback` (the SSH tunnel carries it to the server).
   Keep its App ID and secret for step 4.4. The home PC keeps its own data app and port 4174; the two can run side by side.

## 2. AWS

1. Console → region **Asia Pacific (Mumbai) ap-south-1** → EC2 → Launch instance:
   Ubuntu Server 24.04 LTS (arm64 for t4g, x86 for t3), **t4g.small**, a new key pair (download the `.pem`), 30 GB gp3 disk.
2. Security group: inbound **SSH (22) from My IP only**. No other inbound rules.
3. EC2 → Elastic IPs → Allocate → Associate with the instance. This is the static IP for FYERS.
4. Billing → Budgets: set a monthly budget alert.
5. Connect: `ssh -i path\to\key.pem ubuntu@<elastic-ip>`, then section 4.

## 3. Oracle Cloud

1. Sign up with home region **India West (Mumbai)**: the home region cannot be changed and Always Free resources live there.
2. Compute → Instances → Create: image **Canonical Ubuntu 24.04**, shape **VM.Standard.A1.Flex** (2 OCPU, 12 GB is plenty), add your SSH public key. "Out of capacity" is common for A1 in Mumbai: retry later or at another availability domain; upgrading the account to Pay As You Go keeps Always Free resources free and often helps.
3. Networking → IP Management → **Reserved Public IPs** → reserve one. On the instance: Attached VNICs → the VNIC → IPv4 addresses → edit the primary private IP → No public IP, save, then edit again → Reserved public IP → choose it. This is the static IP for FYERS.
4. The subnet's security list: keep only ingress TCP 22 (restrict the source to your IP if you can). Oracle's Ubuntu images already firewall everything else with iptables, so do **not** use `--firewall` in setup.
5. Billing: set a budget alert. Connect: `ssh ubuntu@<reserved-ip>`, then section 4.

## 4. Install (AWS or Oracle)

1. Copy the code to `/opt/nifty-terminal`. The repository is on GitHub; for a private repository use a read-only deploy key on the server:
   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/terminal_deploy -N ''      # add the .pub as a read-only Deploy key on GitHub
   sudo install -d -o ubuntu -g ubuntu /opt/nifty-terminal
   GIT_SSH_COMMAND='ssh -i ~/.ssh/terminal_deploy' git clone git@github.com:<you>/<repo>.git /opt/nifty-terminal
   git -C /opt/nifty-terminal config core.sshCommand 'ssh -i ~/.ssh/terminal_deploy'    # for later updates
   ```
2. Run the setup (packages, Asia/Kolkata clock with time sync, a `nifty` service user, a Python venv, the settings file, systemd service, daily backup timer):
   ```bash
   sudo bash /opt/nifty-terminal/deploy/linux/setup.sh            # AWS: add --firewall for ufw (SSH only)
   ```
3. Optional: bring your candle history from the home PC (the server otherwise collects from its first day). Stop the home collector first so the copy is consistent, then from the PC:
   ```powershell
   scp .local\terminal.sqlite3 ubuntu@<server-ip>:/tmp/
   ```
   and on the server: `sudo install -o nifty -g nifty -m 640 /tmp/terminal.sqlite3 /opt/nifty-terminal/.local/`. Do not copy `trading-paper.sqlite3` or `auth.json`.
4. Fill in the settings: `sudo nano /etc/nifty-terminal/terminal.env` (FYERS trading app ID and secret, `TERMINAL_STATIC_IP`). Then check them:
   ```bash
   sudo -u nifty bash -c 'set -a; . /etc/nifty-terminal/terminal.env; cd /opt/nifty-terminal; .venv/bin/python deploy/preflight.py'
   ```
   It checks the settings, that the public IP is the whitelisted one, the clock against FYERS, the port and storage. Fix anything marked FAIL.
5. Start: `sudo systemctl start nifty-terminal`. Logs: `journalctl -u nifty-terminal -f` (and `.local/terminal.log`).

## 5. Every trading day

1. From your PC (Windows has `ssh` built in), open the tunnel and leave the window open:
   ```powershell
   ssh -N -L 4180:127.0.0.1:4180 ubuntu@<server-ip>
   ```
2. Open **http://127.0.0.1:4180/**, click **Connect FYERS** and complete the login and 2FA (before 09:15). The FYERS login is never automated.
3. The Trades page shows the **start-up check**: the public IP, the reads of orders, trades, positions and funds from FYERS, the order-update socket, and anything to review (positions that differ between FYERS and the terminal, orders placed outside the terminal, positions without a stop-loss). Until you click **Start live trading**, only orders that reduce a position are accepted.
4. Close the tunnel when you like: the server keeps running, the exits stay at FYERS, and the 15:15 square-off happens on the server.

If the server restarts during the day, it rebuilds its orders from `.local/trading-live.sqlite3` and FYERS and returns to the locked state: open the page and start live trading again. Every new day needs a new FYERS login.

Optional: [Tailscale](https://tailscale.com) instead of the tunnel. Install it on the server and PC, set `TERMINAL_HOST` to the server's Tailscale address (100.x.y.z) and `TERMINAL_REDIRECT_URL` to `http://<that address>:4180/api/auth/callback`, and save the same URL on the FYERS app. Never `0.0.0.0`: the terminal refuses to start with it.

## 6. Updates, backups, restarts

- Update after the close: `sudo bash /opt/nifty-terminal/deploy/linux/update.sh` (pull, packages, restart). It refuses 09:00–15:45 IST on weekdays unless you pass `--force`.
- Backups: at 16:00 IST on weekdays the trading records (`trading-live.sqlite3`) are copied to `.local/backups/` and kept 60 days. Pull them to your PC now and then: `scp -r ubuntu@<server-ip>:/opt/nifty-terminal/.local/backups .\server-backups`.
- The service restarts itself 5 s after a crash, and starts at boot. `sudo systemctl stop nifty-terminal` stops it (working orders stay at FYERS).
- The settings file holds the FYERS secret: it is readable only by root and the service. The daily token is in `.local/auth.json`, readable only by the service.

## 7. Home PC fallback (static IP from your provider)

Not preferred: a power cut, internet drop or sleeping PC leaves positions without the terminal (the exits still sit at FYERS once placed).

1. Get a static IP from the provider and whitelist it on the FYERS trading app; save the redirect URL `http://127.0.0.1:4174/api/auth/callback` on it.
2. Set the trading app's secret for your user: `[Environment]::SetEnvironmentVariable('FYERS_SECRET_ID', '<secret>', 'User')`.
3. Run (it sets the Live settings and registers the 09:00 weekday auto-start):
   ```powershell
   powershell -ExecutionPolicy Bypass -File deploy\windows\setup-home-live.ps1 -StaticIp <your-static-ip> -AppId <app-id>-200 -NoSleep
   ```
4. Stop the running collector, open a new PowerShell window and run `python deploy\preflight.py`; then start the collector as usual. Open http://127.0.0.1:4174/.
5. Back to data + Paper only: `deploy\windows\setup-home-live.ps1 -Remove`.

A home router's NAT is fine: the terminal still listens on 127.0.0.1 only. Do not forward any port to it.
