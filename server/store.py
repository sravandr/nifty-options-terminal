"""SQLite persistence for candles, chain snapshots and compact per-snapshot summaries."""

from __future__ import annotations

import contextlib
import json
import sqlite3
import threading
import zlib
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from analytics import SUMMARY_VERSION, chain_summary
from market_session import IST_OFFSET, OPEN_MINUTE, close_seconds_sql, session_bounds  # noqa: F401  (session_bounds is re-exported)

IST = ZoneInfo("Asia/Kolkata")
COMPRESSION_LEVEL = 6


def encode_payload(value) -> bytes:
    """Store JSON payloads as zlib-compressed BLOBs (typically 5–10× smaller)."""
    return zlib.compress(json.dumps(value, separators=(",", ":")).encode("utf-8"), COMPRESSION_LEVEL)


def decode_payload(payload):
    """Read both compressed BLOBs and the older uncompressed JSON TEXT rows."""
    if payload is None:
        return None
    if isinstance(payload, (bytes, bytearray, memoryview)):
        return json.loads(zlib.decompress(bytes(payload)))
    return json.loads(payload)


CANDLE_FIELDS = ("time", "open", "high", "low", "close", "volume")


def merge_candle(saved: dict | None, piece: dict) -> dict:
    """Fold one in-flight (stream) piece into the candle already held for that minute.

    This is the only merge rule: storage, the in-memory cache, /api/history and the tape all
    use it. A piece widens the high and low and moves the close; it never replaces the open.
    Pieces of a minute that arrived separately (a late tick, a restart) add their volume. A
    candle audited from FYERS history (saved["source"] == "history") keeps its own volume.
    """
    volume = piece.get("volume") or 0
    if saved is None:
        return {"time": piece["time"], "open": piece["open"], "high": piece["high"], "low": piece["low"],
                "close": piece["close"], "volume": volume}
    held = saved.get("volume") or 0
    return {"time": saved["time"], "open": saved["open"], "high": max(saved["high"], piece["high"]),
            "low": min(saved["low"], piece["low"]), "close": piece["close"],
            "volume": max(held, volume) if saved.get("source") == "history" else held + volume}


class Store:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self._local = threading.local()
        self._connections: list[sqlite3.Connection] = []
        self._lock = threading.Lock()
        with self.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS candles (
                  symbol TEXT NOT NULL, time INTEGER NOT NULL, open REAL NOT NULL,
                  high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
                  volume REAL NOT NULL DEFAULT 0, source TEXT NOT NULL,
                  PRIMARY KEY(symbol,time));
                CREATE TABLE IF NOT EXISTS chain_snapshots (
                  expiry TEXT NOT NULL, observed_at INTEGER NOT NULL,
                  payload TEXT NOT NULL, PRIMARY KEY(expiry,observed_at));
                CREATE TABLE IF NOT EXISTS raw_chain_snapshots (
                  expiry TEXT NOT NULL, observed_at INTEGER NOT NULL,
                  payload TEXT NOT NULL, PRIMARY KEY(expiry,observed_at));
                CREATE TABLE IF NOT EXISTS chain_summary (
                  expiry TEXT NOT NULL, observed_at INTEGER NOT NULL,
                  data TEXT NOT NULL, PRIMARY KEY(expiry,observed_at));
                CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                -- Forward test: one row per setup signal; outcome is filled once 30 minutes have passed.
                CREATE TABLE IF NOT EXISTS setup_signals (
                  id INTEGER PRIMARY KEY, setup TEXT NOT NULL, side TEXT NOT NULL,
                  fired_at INTEGER NOT NULL, data TEXT NOT NULL, outcome TEXT,
                  UNIQUE(setup, side, fired_at));
                CREATE TABLE IF NOT EXISTS journal (
                  id INTEGER PRIMARY KEY, opened_at INTEGER NOT NULL, data TEXT NOT NULL);
                -- No query filters candles by time alone; the primary key covers symbol+time.
                DROP INDEX IF EXISTS candles_time;
            """)

    # One connection per thread: the event loop and asyncio.to_thread workers never share one.
    def _connection(self) -> sqlite3.Connection:
        db = getattr(self._local, "db", None)
        if db is None:
            db = sqlite3.connect(self.path, timeout=20, check_same_thread=False)
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA synchronous=NORMAL")
            self._local.db = db
            with self._lock:
                self._connections.append(db)
        return db

    @contextlib.contextmanager
    def connect(self):
        db = self._connection()
        try:
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise

    def close(self):
        with self._lock:
            for db in self._connections:
                with contextlib.suppress(Exception):
                    db.close()
            self._connections.clear()
        self._local = threading.local()

    # Candles -----------------------------------------------------------------
    def put_candles(self, symbol: str, candles: list[dict], source: str) -> list[dict]:
        """Save candles and return them as now stored (stream pieces come back merged)."""
        if not candles:
            return []
        if source == "history":
            # Audited FYERS history is authoritative for a completed minute.
            rows = [(symbol, c["time"], c["open"], c["high"], c["low"],
                     c["close"], c.get("volume", 0) or 0, source) for c in candles]
            with self.connect() as db:
                db.executemany("""INSERT INTO candles VALUES (?,?,?,?,?,?,?,?)
                    ON CONFLICT(symbol,time) DO UPDATE SET open=excluded.open,
                    high=excluded.high,low=excluded.low,close=excluded.close,
                    volume=excluded.volume,source=excluded.source""", rows)
            return [{key: (c.get(key, 0) or 0) if key == "volume" else c[key] for key in CANDLE_FIELDS} for c in candles]
        # A stream piece is folded into the minute already saved (see merge_candle). It never
        # relabels an audited history row.
        merged = []
        with self.connect() as db:
            for piece in sorted(candles, key=lambda item: item["time"]):
                row = db.execute("SELECT time,open,high,low,close,volume,source FROM candles WHERE symbol=? AND time=?",
                                 (symbol, piece["time"])).fetchone()
                saved = dict(zip((*CANDLE_FIELDS, "source"), row)) if row else None
                candle = merge_candle(saved, piece)
                db.execute("""INSERT INTO candles VALUES (?,?,?,?,?,?,?,?)
                    ON CONFLICT(symbol,time) DO UPDATE SET high=excluded.high,low=excluded.low,
                    close=excluded.close,volume=excluded.volume""",
                           (symbol, *(candle[key] for key in CANDLE_FIELDS), source))
                merged.append(candle)
        return merged

    def candle_source(self, symbol: str, time: int):
        with self.connect() as db:
            row = db.execute("SELECT source FROM candles WHERE symbol=? AND time=?", (symbol, time)).fetchone()
        return row[0] if row else None

    def candles(self, symbol: str, start: int = 0):
        with self.connect() as db:
            rows = db.execute("SELECT time,open,high,low,close,volume FROM candles "
                              "WHERE symbol=? AND time>=? ORDER BY time", (symbol, start)).fetchall()
        return [dict(zip(("time", "open", "high", "low", "close", "volume"), row)) for row in rows]

    def last_candle(self, symbol: str):
        with self.connect() as db:
            row = db.execute("SELECT MAX(time) FROM candles WHERE symbol=?", (symbol,)).fetchone()
        return row[0] if row else None

    # Chains ------------------------------------------------------------------
    def put_chain(self, chain: dict, raw_response: dict | None = None):
        summary = chain_summary(chain)
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO chain_snapshots VALUES (?,?,?)",
                       (chain["expiry"], chain["observedAt"], encode_payload(chain)))
            if raw_response is not None:
                db.execute("INSERT OR REPLACE INTO raw_chain_snapshots VALUES (?,?,?)",
                           (chain["expiry"], chain["observedAt"], encode_payload(raw_response)))
            db.execute("INSERT OR REPLACE INTO chain_summary VALUES (?,?,?)",
                       (chain["expiry"], chain["observedAt"], json.dumps(summary, separators=(",", ":"))))
        return summary

    def latest_raw_chain(self, expiry: str):
        with self.connect() as db:
            row = db.execute("SELECT payload FROM raw_chain_snapshots WHERE expiry=? "
                             "ORDER BY observed_at DESC LIMIT 1", (expiry,)).fetchone()
        return decode_payload(row[0]) if row else None

    def latest_chain(self, expiry: str | None = None):
        with self.connect() as db:
            if expiry:
                row = db.execute("SELECT payload FROM chain_snapshots WHERE expiry=? "
                                 "ORDER BY observed_at DESC LIMIT 1", (expiry,)).fetchone()
            else:
                row = db.execute("SELECT payload FROM chain_snapshots "
                                 "ORDER BY observed_at DESC LIMIT 1").fetchone()
        return decode_payload(row[0]) if row else None

    def ensure_summaries(self, expiry: str | None = None, start: int = 0, end: int = 2 ** 62,
                         batch: int = 200) -> int:
        """Create summary rows for snapshots saved before summaries existed."""
        created = 0
        while True:
            with self.connect() as db:
                query = ("SELECT s.expiry,s.observed_at,s.payload FROM chain_snapshots s "
                         "LEFT JOIN chain_summary m ON m.expiry=s.expiry AND m.observed_at=s.observed_at "
                         "WHERE (m.expiry IS NULL OR COALESCE(json_extract(m.data,'$.v'),1)<?) "
                         "AND s.observed_at>=? AND s.observed_at<=?")
                params: list = [SUMMARY_VERSION, start, end]
                if expiry:
                    query += " AND s.expiry=?"
                    params.append(expiry)
                rows = db.execute(query + " LIMIT ?", (*params, batch)).fetchall()
            if not rows:
                return created
            values = []
            for row_expiry, observed_at, payload in rows:
                try:
                    summary = chain_summary(decode_payload(payload))
                except Exception:
                    summary = {"v": SUMMARY_VERSION, "expiry": row_expiry, "observedAt": observed_at, "gexOk": False}
                values.append((row_expiry, observed_at, json.dumps(summary, separators=(",", ":"))))
            with self.connect() as db:
                db.executemany("INSERT OR REPLACE INTO chain_summary VALUES (?,?,?)", values)
            created += len(values)

    def ensure_recent_summaries(self) -> int:
        """Backfill summaries for the most recent saved session (one-time after upgrade)."""
        with self.connect() as db:
            row = db.execute("SELECT MAX(observed_at) FROM chain_snapshots").fetchone()
        if not row or not row[0]:
            return 0
        start, end = session_bounds(int(row[0]))
        return self.ensure_summaries(None, start - 3600, end + 3600)

    def session_snapshot(self, expiry: str, start: int, end: int, latest: bool = False):
        """The first (or latest) saved chain for this expiry between start and end."""
        order = "DESC" if latest else "ASC"
        with self.connect() as db:
            row = db.execute(f"SELECT payload FROM chain_snapshots WHERE expiry=? AND observed_at>=? "
                             f"AND observed_at<=? ORDER BY observed_at {order} LIMIT 1",
                             (expiry, start, end)).fetchone()
        return decode_payload(row[0]) if row else None

    def session_oi(self, expiry: str, start: int, end: int, after: int = -1) -> list[tuple[int, dict]]:
        """Per-strike (CE OI, PE OI) from every saved chain of the session observed after `after`."""
        with self.connect() as db:
            rows = db.execute("SELECT observed_at,payload FROM chain_snapshots WHERE expiry=? AND observed_at>=? "
                              "AND observed_at<=? AND observed_at>? ORDER BY observed_at",
                              (expiry, start, end, after)).fetchall()
        series = []
        for observed_at, payload in rows:
            chain = decode_payload(payload)
            series.append((observed_at, {row["strike"]: (row["ce"].get("oi", 0), row["pe"].get("oi", 0))
                                         for row in chain.get("rows") or []}))
        return series

    def session_oi_compact(self, expiry: str, start: int, end: int, after: int = -1) -> list[tuple[int, dict]]:
        """Per-strike (CE OI, PE OI) from the session's summary rows; upgrades older rows once."""
        lower = max(start, after + 1)
        self.ensure_summaries(expiry, lower, end)
        series = []
        for summary in self.summaries(expiry, lower, end):
            strike_oi = summary.get("strikeOi")
            if strike_oi:
                series.append((summary["observedAt"], {int(strike): tuple(values) for strike, values in strike_oi.items()}))
        return series

    def saved_dates(self, expiry: str, since: int) -> list[str]:
        """IST trading dates with saved chains for this expiry since `since`.

        A day counts only with at least two snapshots inside the session (09:15 to the day's close), so the single
        start-up snapshot a collector saves on a weekend or holiday never becomes a session.
        """
        with self.connect() as db:
            return [row[0] for row in db.execute(
                "SELECT date(observed_at,'unixepoch','+330 minutes') AS day FROM chain_snapshots "
                f"WHERE expiry=? AND observed_at>=? AND (observed_at+?)%86400 BETWEEN ? AND {close_seconds_sql('observed_at')} "
                "GROUP BY day HAVING COUNT(*)>=2 ORDER BY day",
                (expiry, since, IST_OFFSET, OPEN_MINUTE * 60))]

    def known_expiries(self) -> list[str]:
        with self.connect() as db:
            return [row[0] for row in db.execute("SELECT DISTINCT expiry FROM chain_summary")]

    def first_candle_time(self, symbol: str):
        """Time of the oldest saved candle for `symbol` (the primary key makes this an index lookup)."""
        with self.connect() as db:
            row = db.execute("SELECT MIN(time) FROM candles WHERE symbol=?", (symbol,)).fetchone()
        return row[0] if row else None

    def candles_between(self, symbols: list[str], start: int, end: int) -> dict[str, list[dict]]:
        with self.connect() as db:
            result = {}
            for symbol in symbols:
                rows = db.execute("SELECT time,open,high,low,close,volume FROM candles WHERE symbol=? "
                                  "AND time>=? AND time<? ORDER BY time", (symbol, start, end)).fetchall()
                result[symbol] = [dict(zip(("time", "open", "high", "low", "close", "volume"), row)) for row in rows]
        return result

    def summaries(self, expiry: str, start: int, end: int) -> list[dict]:
        with self.connect() as db:
            rows = db.execute("SELECT data FROM chain_summary WHERE expiry=? AND observed_at>=? "
                              "AND observed_at<=? ORDER BY observed_at", (expiry, start, end)).fetchall()
        return [json.loads(raw) for (raw,) in rows]

    def chain_session(self, expiry: str, observed_at: int, backfill: bool = True) -> list[dict]:
        """Compact summary points for one NSE session; no chain is re-modeled."""
        start, end = session_bounds(observed_at)
        if backfill:
            self.ensure_summaries(expiry, start, end)
        return self.summaries(expiry, start, end)

    def chain_trend(self, expiry: str, limit: int = 150):
        """PCR and near-ATM OI through the latest saved session for this expiry."""
        with self.connect() as db:
            row = db.execute("SELECT MAX(observed_at) FROM chain_summary WHERE expiry=?", (expiry,)).fetchone()
        if not row or not row[0]:
            return []
        start, end = session_bounds(int(row[0]))
        points = self.summaries(expiry, start, end)[-limit:]
        return [{"time": p["observedAt"], "pcr": p.get("pcr"), "nearOi": p.get("nearOi")}
                for p in points if p.get("observedAt")]

    def gex_session(self, expiry: str, observed_at: int) -> list[dict]:
        """Project saved chain models into compact points for one NSE session.

        Runs only for the GEX page request. No gamma model is recalculated.
        """
        points = []
        for summary in self.chain_session(expiry, observed_at):
            if not summary.get("gexOk"):
                continue
            points.append({"time": summary["observedAt"], "callWall": summary["callWall"],
                           "putWall": summary["putWall"], "spot": summary["gexSpot"],
                           "flip": summary.get("flip"), "callGex": summary["callGex"],
                           "putGex": summary["putGex"], "netGex": summary["netGex"]})
        return points

    # Metadata ----------------------------------------------------------------
    # Setup signals (forward test) --------------------------------------------
    def put_signal(self, signal: dict) -> bool:
        """Record a signal once; a restart re-evaluating the same bar does not duplicate it."""
        with self.connect() as db:
            cursor = db.execute("INSERT OR IGNORE INTO setup_signals(setup,side,fired_at,data) VALUES (?,?,?,?)",
                                (signal["setup"], signal["side"], signal["firedAt"], json.dumps(signal)))
            return cursor.rowcount > 0

    def signals(self, since: int) -> list[dict]:
        with self.connect() as db:
            rows = db.execute("SELECT id,data,outcome FROM setup_signals WHERE fired_at>=? ORDER BY fired_at DESC",
                              (since,)).fetchall()
        return [{**json.loads(data), "id": row_id, "outcome": json.loads(outcome) if outcome else None}
                for row_id, data, outcome in rows]

    def set_signal_outcome(self, signal_id: int, outcome: dict):
        with self.connect() as db:
            db.execute("UPDATE setup_signals SET outcome=? WHERE id=?", (json.dumps(outcome), signal_id))

    def last_signal_times(self, since: int) -> dict[tuple[str, str], int]:
        with self.connect() as db:
            rows = db.execute("SELECT setup,side,MAX(fired_at) FROM setup_signals WHERE fired_at>=? GROUP BY setup,side",
                              (since,)).fetchall()
        return {(setup, side): fired for setup, side, fired in rows}

    # Trade journal -------------------------------------------------------------
    def journal(self, limit: int = 300) -> list[dict]:
        with self.connect() as db:
            rows = db.execute("SELECT id,data FROM journal ORDER BY opened_at DESC, id DESC LIMIT ?", (limit,)).fetchall()
        return [{**json.loads(data), "id": row_id} for row_id, data in rows]

    def put_journal(self, entry: dict) -> int:
        data = {key: value for key, value in entry.items() if key != "id"}
        with self.connect() as db:
            if entry.get("id"):
                cursor = db.execute("UPDATE journal SET opened_at=?, data=? WHERE id=?",
                                    (int(data["openedAt"]), json.dumps(data), int(entry["id"])))
                if cursor.rowcount == 0:
                    raise KeyError(entry["id"])
                return int(entry["id"])
            return db.execute("INSERT INTO journal(opened_at,data) VALUES (?,?)",
                              (int(data["openedAt"]), json.dumps(data))).lastrowid

    def delete_journal(self, entry_id: int) -> bool:
        with self.connect() as db:
            return db.execute("DELETE FROM journal WHERE id=?", (int(entry_id),)).rowcount > 0

    def put_meta(self, key: str, value: str):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO metadata VALUES (?,?)", (key, value))

    def meta(self, key: str):
        with self.connect() as db:
            row = db.execute("SELECT value FROM metadata WHERE key=?", (key,)).fetchone()
        return row[0] if row else None
