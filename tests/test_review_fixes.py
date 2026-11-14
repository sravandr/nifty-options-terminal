"""Regression tests for the bugs listed in REVIEW.md (one class per fix step)."""
import asyncio
import json
import sys
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

import service
from service import LOCAL, Collector, Store, safe_dumps

IST = ZoneInfo("Asia/Kolkata")
EXPIRIES = ["13 OCT 2026", "20 OCT 2026", "27 OCT 2026"]
# FYERS weekly option symbols: NSE:NIFTY + YY + month code (1-9, O, N, D) + DD + strike + side.
SYMBOL_PREFIX = {"13 OCT 2026": "NSE:NIFTY26O13", "20 OCT 2026": "NSE:NIFTY26O20", "27 OCT 2026": "NSE:NIFTY26OCT"}


class TempStore:
    def __enter__(self):
        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            self.path = Path(temp.name)
        self.store = Store(self.path)
        return self.store

    def __exit__(self, *_):
        self.store.close()
        for suffix in ("", "-wal", "-shm"):
            Path(str(self.path) + suffix).unlink(missing_ok=True)


def chain_response(expiry):
    legs = [{"option_type": "", "ltp": 25010}]
    for strike in range(24750, 25251, 50):
        for side in ("CE", "PE"):
            legs.append({"option_type": side, "strike_price": strike, "symbol": f"{SYMBOL_PREFIX[expiry]}{strike}{side}",
                         "ltp": 100, "bid": 99, "ask": 101, "oi": 1000, "oich": 30, "volume": 150,
                         "greeks": {"iv": 12, "delta": .25 if side == "CE" else -.25, "gamma": .001, "theta": -2, "vega": 8}})
    return {"s": "ok", "data": {"optionsChain": legs, "indiavixData": {"ltp": 14},
            "expiryData": [{"date": datetime.strptime(e, "%d %b %Y").strftime("%d-%m-%Y"), "expiry": str(i + 1)}
                           for i, e in enumerate(EXPIRIES)]}}


def chain_collector(store):
    collector = Collector.__new__(Collector)
    collector.store, collector.chains, collector.chain = store, {}, None
    collector.expiry_map, collector.chain_fetched_at = {}, {}
    collector.future_symbol = "NSE:NIFTY26OCTFUT"
    store.put_meta("future_resolution_date", datetime.now(IST).date().isoformat())
    collector.last_structure, collector.socket_online, collector.socket = None, False, None
    collector.history_wakeup = asyncio.Event()
    collector.watched, collector.watch_order = set(), []
    collector.summary = lambda: {"full": True}

    async def broadcast(message):
        pass
    collector.broadcast = broadcast
    return collector


def first_symbol(chain):
    return chain["rows"][0]["ce"]["symbol"]


class ChainLabelTests(unittest.TestCase):
    """Step 1 (H1): a chain is filed under the expiry it was requested for, never another one."""

    def test_restart_with_a_later_expiry_selected_does_not_mislabel_the_front_week(self):
        async def run(store):
            collector = chain_collector(store)
            collector.expiry = "20 OCT 2026"          # restored from saved metadata; the expiry list is still empty

            async def call(method, params):
                by_stamp = {None: "13 OCT 2026", "1": "13 OCT 2026", "2": "20 OCT 2026", "3": "27 OCT 2026"}
                return chain_response(by_stamp[params.get("timestamp")])   # no timestamp: FYERS sends the nearest expiry
            collector.call = call
            await collector.fetch_chain()
            self.assertIsNone(store.latest_chain("20 OCT 2026"))
            self.assertTrue(first_symbol(store.latest_chain("13 OCT 2026")).startswith("NSE:NIFTY26O13"))
            self.assertIsNone(collector.chain)       # the selected expiry has no chain yet
            await collector.fetch_chain()            # the next refresh knows the expiry list
            self.assertEqual(collector.chain["expiry"], "20 OCT 2026")
            self.assertTrue(first_symbol(collector.chain).startswith("NSE:NIFTY26O20"))

        with TempStore() as store:
            asyncio.run(run(store))

    def test_switching_expiry_during_a_refresh_keeps_each_chain_under_its_own_expiry(self):
        async def run(store):
            collector = chain_collector(store)
            collector.expiry_map = {e: str(i + 1) for i, e in enumerate(EXPIRIES)}
            collector.expiry = "13 OCT 2026"
            gate = asyncio.Event()

            async def call(method, params):
                expiry = EXPIRIES[int(params["timestamp"]) - 1]
                if expiry == "13 OCT 2026":
                    await gate.wait()
                return chain_response(expiry)
            collector.call = call
            routine = asyncio.create_task(collector.fetch_chain())
            await asyncio.sleep(0)
            collector.expiry = "20 OCT 2026"
            await collector.fetch_chain()
            gate.set()
            await routine
            self.assertEqual(collector.chain["expiry"], "20 OCT 2026")
            self.assertTrue(first_symbol(collector.chain).startswith("NSE:NIFTY26O20"))
            self.assertTrue(first_symbol(store.latest_chain("13 OCT 2026")).startswith("NSE:NIFTY26O13"))
            self.assertTrue(first_symbol(store.latest_chain("20 OCT 2026")).startswith("NSE:NIFTY26O20"))

        with TempStore() as store:
            asyncio.run(run(store))

    def test_reply_for_a_different_expiry_is_rejected_not_saved(self):
        async def run(store):
            collector = chain_collector(store)
            collector.expiry_map = {e: str(i + 1) for i, e in enumerate(EXPIRIES)}
            collector.expiry = "20 OCT 2026"

            async def call(method, params):
                return chain_response("13 OCT 2026")   # FYERS ignores the requested expiry
            collector.call = call
            with self.assertRaises(ValueError):
                await collector.fetch_chain()
            self.assertIsNone(store.latest_chain("20 OCT 2026"))
            self.assertIsNone(collector.chain)

        with TempStore() as store:
            asyncio.run(run(store))

    def test_symbol_expiry_reads_weekly_and_monthly_contracts(self):
        self.assertEqual(service.symbol_expiry("NSE:NIFTY26O1325000CE"), (2026, 10, 13))
        self.assertEqual(service.symbol_expiry("NSE:NIFTY2611725150PE"), (2026, 1, 17))
        self.assertEqual(service.symbol_expiry("NSE:NIFTY26NOV25150CE"), (2026, 11, None))
        self.assertIsNone(service.symbol_expiry("NSE:TEST25000CE"))


if __name__ == "__main__":
    unittest.main()
