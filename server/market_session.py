"""The NSE session, defined once: 09:15-15:40 IST on weekdays (the day ends with the closing session).

Every module that needs session bounds, a time-of-day test or the session length imports it
from here. IST has no daylight saving, so plain arithmetic on epoch seconds is exact and fast.
"""

from __future__ import annotations

IST_OFFSET = 19800                      # seconds east of UTC
OPEN_MINUTE = 9 * 60 + 15               # 09:15 IST, minute of day
CLOSE_MINUTE = 15 * 60 + 40             # 15:40 IST; the last 1-minute candle starts at 15:39
SESSION_MINUTES = CLOSE_MINUTE - OPEN_MINUTE


def minute_of_day(timestamp: float) -> int:
    """Minutes since IST midnight."""
    return (int(timestamp) + IST_OFFSET) % 86400 // 60


def is_weekday(timestamp: float) -> bool:
    # Epoch day 0 was a Thursday (weekday 3, Monday = 0).
    return ((int(timestamp) + IST_OFFSET) // 86400 + 3) % 7 < 5


def is_session_time(timestamp: float) -> bool:
    """True for a moment (or a 1-minute candle start) inside 09:15-15:40 IST on a weekday."""
    return is_weekday(timestamp) and OPEN_MINUTE <= minute_of_day(timestamp) < CLOSE_MINUTE


def session_start(timestamp: float) -> int:
    """09:15 IST on the IST day containing `timestamp`."""
    return (int(timestamp) + IST_OFFSET) // 86400 * 86400 - IST_OFFSET + OPEN_MINUTE * 60


def session_bounds(timestamp: float) -> tuple[int, int]:
    """(09:15, 15:40) IST on the IST day containing `timestamp`."""
    start = session_start(timestamp)
    return start, start + SESSION_MINUTES * 60
