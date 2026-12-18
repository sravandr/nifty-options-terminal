"""Checks before starting the terminal on a server (or the home PC fallback), without placing orders.

    Linux:   sudo -u nifty bash -c 'set -a; . /etc/nifty-terminal/terminal.env; .venv/bin/python deploy/preflight.py'
    Windows: python deploy/preflight.py      (reads the user environment variables set by setup-home-live.ps1)

Checks the settings the collector checks at start-up, the FYERS trading app ID, this machine's public IP
against TERMINAL_STATIC_IP, the clock, that the port is free and writable storage. Exits 1 on a failure.
"""
from __future__ import annotations

import os
import socket
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
IP_URLS = ("https://api.ipify.org", "https://checkip.amazonaws.com")
results: list[tuple[bool, str]] = []


def check(ok: bool, text: str):
    results.append((ok, text))
    print(("  ok    " if ok else "  FAIL  ") + text)


def public_ip() -> str | None:
    for url in IP_URLS:
        try:
            with urllib.request.urlopen(url, timeout=6) as response:
                return response.read().decode().strip()
        except Exception:
            continue
    return None


def clock_offset() -> float | None:
    """Seconds this clock is ahead of FYERS' server clock (from the HTTP Date header)."""
    try:
        request = urllib.request.Request("https://api-t1.fyers.in/api/v3/", method="HEAD")
        try:
            response = urllib.request.urlopen(request, timeout=6)
            date = response.headers.get("Date")
        except urllib.error.HTTPError as error:       # any reply carries the Date header
            date = error.headers.get("Date")
        from email.utils import parsedate_to_datetime
        return time.time() - parsedate_to_datetime(date).timestamp() if date else None
    except Exception:
        return None


def main() -> int:
    env = os.environ
    mode = env.get("TERMINAL_TRADING_MODE", "").strip().lower()
    print(f"NIFTY Terminal preflight ({'Live' if mode == 'live' else 'data / paper'} configuration)")
    app_id, secret = env.get("FYERS_APP_ID", "").strip(), env.get("FYERS_SECRET_ID", "").strip()
    check(bool(app_id) and "XXXX" not in app_id, "FYERS_APP_ID is set")
    check(bool(secret) and secret != "change-me", "FYERS_SECRET_ID is set")
    try:
        from server_config import HOST, PORT, REDIRECT, check_trading_config
        check_trading_config(mode)
        check(True, f"Trading settings accepted (mode {mode or 'none'}, listening on {HOST}:{PORT})")
    except SystemExit as error:
        check(False, str(error))
        return 1
    except Exception as error:
        check(False, f"The settings could not be read: {error!r}")
        return 1
    check(REDIRECT.startswith(("http://127.0.0.1:", "http://localhost:", "https://")),
          f"Redirect URL {REDIRECT} (save exactly this on the FYERS app)")
    if mode == "live":
        static = env.get("TERMINAL_STATIC_IP", "").strip()
        ip = public_ip()
        check(ip is not None, f"Public IP read: {ip or 'no reply from the IP services'}")
        check(ip == static, f"Public IP {ip} {'is' if ip == static else 'is NOT'} TERMINAL_STATIC_IP {static} "
                            "(the IP whitelisted on the FYERS trading app)")
        check(True, f"Live square-off from {env.get('TERMINAL_LIVE_SQUARE_OFF', '15:15')} IST")
    offset = clock_offset()
    check(offset is not None and abs(offset) < 2, "Clock within 2 s of FYERS' server" if offset is None or abs(offset) < 2
          else f"Clock is {offset:+.1f} s off FYERS' server: turn on time sync")
    with socket.socket(socket.AF_INET6 if ":" in HOST else socket.AF_INET) as probe:
        try:
            probe.bind((HOST, PORT))
            check(True, f"Port {PORT} is free")
        except OSError:
            check(False, f"Port {PORT} is in use: is the terminal already running? (stop it to run this check)")
    local = ROOT / ".local"
    try:
        local.mkdir(exist_ok=True)
        probe_file = local / ".preflight"
        probe_file.write_text("ok")
        probe_file.unlink()
        check(True, f"{local} is writable")
    except OSError as error:
        check(False, f"{local} is not writable: {error}")
    failed = [text for ok, text in results if not ok]
    print("All checks passed." if not failed else f"{len(failed)} check(s) failed.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
