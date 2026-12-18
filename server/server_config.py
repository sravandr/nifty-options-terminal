"""The server's settings from environment variables, and the start-up check of them. Kept apart from
service.py so deploy/preflight.py can check them without starting the collector."""
from __future__ import annotations

import os
import re

PORT = int(os.environ.get("TERMINAL_PORT", "4174"))
# The address the terminal listens on: this machine only by default (reach a server through an SSH
# tunnel), or a Tailscale address. Never every network: check_trading_config refuses 0.0.0.0.
HOST = os.environ.get("TERMINAL_HOST", "127.0.0.1").strip()
# Must match the redirect URL saved on the FYERS app exactly.
REDIRECT = os.environ.get("TERMINAL_REDIRECT_URL", "").strip() or f"http://127.0.0.1:{PORT}/api/auth/callback"
# Trading mode set in the server's config: only "live" means anything here. Normal and Paper are switched
# from the page and remembered in .local/trading-mode.json.
TRADING_CONFIG = os.environ.get("TERMINAL_TRADING_MODE", "").strip().lower()
# Live mode: the public IP whitelisted on the FYERS trading app.
STATIC_IP = os.environ.get("TERMINAL_STATIC_IP", "").strip()
# Live INTRADAY positions are closed with limit orders from this time (IST).
LIVE_SQUARE_OFF = os.environ.get("TERMINAL_LIVE_SQUARE_OFF", "15:15").strip()


def square_off_minute(value: str) -> int:
    """'15:15' -> minutes after midnight; only 14:00 to 15:20 (FYERS starts its own square-off then)."""
    match = re.fullmatch(r"(\d{1,2}):(\d{2})", value.strip())
    minute = int(match[1]) * 60 + int(match[2]) if match else -1
    if not 14 * 60 <= minute <= 15 * 60 + 20:
        raise SystemExit(f"TERMINAL_LIVE_SQUARE_OFF={value!r}: give a time from 14:00 to 15:20 IST, e.g. 15:15.")
    return minute


def check_trading_config(value: str = TRADING_CONFIG, app_id: str | None = None, static_ip: str | None = None,
                         host: str | None = None):
    """Start-up checks. Live mode is set only here, by the server's config, and needs a FYERS trading app
    (app type 200, the only kind that can place orders) and the IP whitelisted on it. The terminal is
    never opened to every network."""
    host = HOST if host is None else host
    if host in ("", "0.0.0.0", "::", "*"):
        raise SystemExit(f"TERMINAL_HOST={host!r} would open the terminal to every network. Use 127.0.0.1 "
                         "(reach it through an SSH tunnel) or this machine's Tailscale address.")
    if value == "live":
        app_id = os.environ.get("FYERS_APP_ID", "") if app_id is None else app_id
        static_ip = STATIC_IP if static_ip is None else static_ip
        if not app_id.strip().endswith("200"):
            raise SystemExit("TERMINAL_TRADING_MODE=live needs a FYERS trading app: set FYERS_APP_ID to its "
                             "App ID, which ends in -200 (only app type 200 can place orders).")
        if not static_ip:
            raise SystemExit("TERMINAL_TRADING_MODE=live needs TERMINAL_STATIC_IP: the public IP whitelisted "
                             "on the FYERS trading app.")
        square_off_minute(LIVE_SQUARE_OFF)
        return
    if value not in ("", "none", "paper"):
        raise SystemExit(f"TERMINAL_TRADING_MODE={value!r} is not a trading mode (only 'live' is set here).")
