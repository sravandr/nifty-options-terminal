"""The NSE session, defined once: 09:15-15:45 IST on weekdays (09:15-15:40 before 7 Dec 2026).

From 7 Dec 2026 NSE's closing auction runs 15:30-15:40 and NIFTY F&O (contracts not expiring that
day) trades until 15:45, so the session closes at 15:45 from that day on. Earlier days keep their
15:40 close, so saved history reads as it did.

Every module that needs session bounds, a time-of-day test or the session length imports it
from here. IST has no daylight saving, so plain arithmetic on epoch seconds is exact and fast.
"""

from __future__ import annotations

from datetime import date

IST_OFFSET = 19800                      # seconds east of UTC
OPEN_MINUTE = 9 * 60 + 15               # 09:15 IST, minute of day
OLD_CLOSE_MINUTE = 15 * 60 + 40         # 15:40 IST, days before 7 Dec 2026
CLOSE_MINUTE = 15 * 60 + 45             # 15:45 IST from 7 Dec 2026; the last 1-minute candle starts at 15:44
SESSION_MINUTES = CLOSE_MINUTE - OPEN_MINUTE   # today's rules: 390
CAS_CHANGE_DAY = (date(2026, 12, 7) - date(1970, 1, 1)).days   # IST day number of the first 15:45 close


def ist_day(timestamp: float) -> int:
    """IST day number; equal for two moments on the same IST date."""
    return (int(timestamp) + IST_OFFSET) // 86400


def close_minute(timestamp: float) -> int:
    """The session's closing minute of day on the IST day containing `timestamp`."""
    return CLOSE_MINUTE if ist_day(timestamp) >= CAS_CHANGE_DAY else OLD_CLOSE_MINUTE


def session_minutes(timestamp: float) -> int:
    """Length in minutes of the session on the IST day containing `timestamp` (390, or 385 before 7 Dec 2026)."""
    return close_minute(timestamp) - OPEN_MINUTE


def close_seconds_sql(column: str) -> str:
    """SQL for the day's closing second of day (since IST midnight) for the epoch time in `column`."""
    return (f"(CASE WHEN (({column})+{IST_OFFSET})/86400 >= {CAS_CHANGE_DAY} "
            f"THEN {CLOSE_MINUTE * 60} ELSE {OLD_CLOSE_MINUTE * 60} END)")


def minute_of_day(timestamp: float) -> int:
    """Minutes since IST midnight."""
    return (int(timestamp) + IST_OFFSET) % 86400 // 60


def is_weekday(timestamp: float) -> bool:
    # Epoch day 0 was a Thursday (weekday 3, Monday = 0).
    return (ist_day(timestamp) + 3) % 7 < 5


def is_session_time(timestamp: float) -> bool:
    """True for a moment (or a 1-minute candle start) inside the day's session on a weekday."""
    return is_weekday(timestamp) and OPEN_MINUTE <= minute_of_day(timestamp) < close_minute(timestamp)


def session_start(timestamp: float) -> int:
    """09:15 IST on the IST day containing `timestamp`."""
    return ist_day(timestamp) * 86400 - IST_OFFSET + OPEN_MINUTE * 60


def session_bounds(timestamp: float) -> tuple[int, int]:
    """(09:15, 15:45) IST on the IST day containing `timestamp`; (09:15, 15:40) before 7 Dec 2026."""
    start = session_start(timestamp)
    return start, start + session_minutes(timestamp) * 60
