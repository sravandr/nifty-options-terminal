"""Major NIFTY indices on the Watchlist (server/indices.py and the collector's refresh)."""
import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

import service
from indices import WATCH_INDICES, parse_index_quotes

TWO = (("NSE:NIFTYBANK-INDEX", "NIFTY Bank"), ("NSE:NIFTYIT-INDEX", "NIFTY IT"))


def quote(symbol, lp, prev, ch=None, chp=None):
    values = {"lp": lp, "prev_close_price": prev, "high_price": lp + 10, "low_price": lp - 10}
    if ch is not None:
        values.update(ch=ch, chp=chp)
    return {"n": symbol, "s": "ok", "v": values}


class ParseTests(unittest.TestCase):
    def test_rows_follow_the_configured_order_and_missing_symbols_stay_blank(self):
        response = {"s": "ok", "d": [quote("NSE:NIFTYIT-INDEX", 41000, 40500, 500, 1.23),
                                     {"n": "NSE:NIFTYBANK-INDEX", "s": "error", "v": {"errmsg": "invalid symbol"}}]}
        result = parse_index_quotes(response, 1_800_000_000, TWO)
        self.assertEqual([row["symbol"] for row in result["rows"]], ["NSE:NIFTYBANK-INDEX", "NSE:NIFTYIT-INDEX"])
        self.assertEqual(result["missing"], ["NSE:NIFTYBANK-INDEX"])
        self.assertIsNone(result["rows"][0]["ltp"])
        self.assertEqual((result["rows"][1]["ltp"], result["rows"][1]["change"], result["rows"][1]["changePercent"]), (41000, 500, 1.23))
        self.assertEqual(result["rows"][1]["name"], "NIFTY IT")

    def test_change_is_derived_from_previous_close_when_fyers_omits_it(self):
        result = parse_index_quotes({"d": [quote("NSE:NIFTYBANK-INDEX", 55550, 55000)]}, 1, TWO)
        row = result["rows"][0]
        self.assertEqual(row["change"], 550)
        self.assertAlmostEqual(row["changePercent"], 1.0)

    def test_configured_list_has_unique_index_symbols_and_excludes_the_existing_rows(self):
        symbols = [symbol for symbol, _ in WATCH_INDICES]
        self.assertEqual(len(symbols), len(set(symbols)))
        self.assertTrue(all(symbol.startswith("NSE:") and symbol.endswith("-INDEX") for symbol in symbols))
        self.assertNotIn(service.SPOT, symbols)
        self.assertNotIn(service.VIX, symbols)


def collector(market="open", allow=True):
    c = service.Collector.__new__(service.Collector)
    c.market, c.indices, c.sent, c.calls = market, None, [], []
    c.fyers = SimpleNamespace(quotes=lambda data: c.calls.append(data["symbols"]) or
                              {"s": "ok", "d": [quote(symbol, 100 + i, 99) for i, (symbol, _) in enumerate(WATCH_INDICES)]})

    async def low_priority():
        return allow
    c.gate = SimpleNamespace(try_acquire_low_priority=low_priority)
    c.store = SimpleNamespace(put_meta=lambda key, value: None)

    async def broadcast(message):
        c.sent.append(message)
    c.broadcast = broadcast
    return c


class RefreshTests(unittest.TestCase):
    def test_one_batched_quotes_call_refreshes_every_index_and_is_broadcast(self):
        c = collector()
        self.assertTrue(asyncio.run(c.refresh_indices()))
        self.assertEqual(len(c.calls), 1)
        self.assertEqual(c.calls[0].split(","), [symbol for symbol, _ in WATCH_INDICES])
        self.assertEqual(len(c.indices["rows"]), len(WATCH_INDICES))
        self.assertEqual(c.sent[-1]["type"], "indices")

    def test_no_call_without_spare_api_capacity(self):
        c = collector(allow=False)
        self.assertFalse(asyncio.run(c.refresh_indices()))
        self.assertEqual(c.calls, [])

    def test_market_closed_refreshes_once_then_waits_for_the_next_session(self):
        c = collector(market="closed")
        self.assertTrue(c.indices_due(now=1000.0))
        asyncio.run(c.refresh_indices())
        self.assertFalse(c.indices_due(now=1000.0 + 3600))
        c.market = "open"
        self.assertFalse(c.indices_due(now=c.indices_at + 10))
        self.assertTrue(c.indices_due(now=c.indices_at + service.INDEX_INTERVAL))

    def test_a_failed_call_never_touches_the_collector_error(self):
        c = collector()
        c.error = ""
        c.fyers = SimpleNamespace(quotes=lambda data: {"s": "error", "message": "boom"})
        self.assertFalse(asyncio.run(c.refresh_indices()))
        self.assertEqual(c.error, "")
        self.assertIsNone(c.indices)


if __name__ == "__main__":
    unittest.main()
