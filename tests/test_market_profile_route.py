"""/api/profile: sessions from saved candles, spot/futures modes, rollover, cache and today's unsaved minutes."""
import asyncio
import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

import service
from service import LOCAL, SPOT, Store

IST = ZoneInfo("Asia/Kolkata")


def opening(y, m, d):
    return int(datetime(y, m, d, 9, 15, tzinfo=IST).timestamp())


DAYS = [opening(2026, 11, 30), opening(2026, 12, 1), opening(2026, 12, 2)]
NOV, DEC, JAN = "NSE:NIFTY26NOVFUT", "NSE:NIFTY26DECFUT", "NSE:NIFTY27JANFUT"


def bars(start, low, high, minutes=60, volume=0):
    return [{"time": start + i * 60, "open": low, "high": high, "low": low, "close": (low + high) / 2, "volume": volume}
            for i in range(minutes)]


def body(response):
    return json.loads(response.body if isinstance(response.body, (bytes, str)) else response.body._value)


class ProfileRouteTests(unittest.TestCase):
    def setUp(self):
        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            self.path = Path(temp.name)
        self.store = Store(self.path)
        s = self.store
        # Spot around 25,000; futures 100 points higher. On 30 Nov the November contract is still the front month.
        s.put_candles(SPOT, bars(DAYS[0], 24900, 24990), "history")
        s.put_candles(NOV, bars(DAYS[0], 25000, 25090, volume=900), "history")
        s.put_candles(DEC, bars(DAYS[0], 25060, 25150, volume=100), "history")
        s.put_candles(SPOT, bars(DAYS[1], 25000, 25040), "history")
        s.put_candles(DEC, bars(DAYS[1], 25100, 25140, volume=500), "history")
        s.put_candles(SPOT, bars(DAYS[2], 25020, 25030, minutes=30), "history")
        s.put_candles(DEC, bars(DAYS[2], 25120, 25130, minutes=30, volume=50), "history")
        c = service.Collector.__new__(service.Collector)
        c.store = s
        # Today's minute 30 is still waiting to be saved: it makes the new high.
        c.pending_candles = {(SPOT, DAYS[2] + 1800): bars(DAYS[2] + 1800, 25030, 25080, minutes=1)[0]}
        self.collector = c
        self.original = service.collector
        service.collector = c
        self.now = DAYS[2] + 31 * 60

    def tearDown(self):
        service.collector = self.original
        self.store.close()
        for suffix in ("", "-wal", "-shm"):
            Path(str(self.path) + suffix).unlink(missing_ok=True)

    def get(self, **query):
        request = type("Request", (), {"query": {key: str(value) for key, value in query.items()}})()
        with mock.patch.object(service.time, "time", return_value=self.now):
            return asyncio.run(service.market_profile(request))

    def test_spot_mode_profiles_each_session_with_futures_volume_moved_onto_spot_prices(self):
        data = body(self.get(mode="spot", row=10, days=7))
        self.assertEqual([item["date"] for item in data["sessions"]], ["2026-11-30", "2026-12-01", "2026-12-02"])
        first = data["sessions"][0]
        self.assertEqual((first["low"], first["high"]), (24900, 24990))
        self.assertEqual(first["contract"], NOV)
        traded = [row["price"] for row in first["rows"] if row["volume"] > 0]
        self.assertEqual((min(traded), max(traded)), (24900, 24990))            # November futures less the 100-pt basis
        today = data["sessions"][-1]
        self.assertTrue(today["live"])
        self.assertEqual(today["high"], 25080)                                  # includes the unsaved minute
        self.assertEqual(data["mode"], "spot")
        self.assertEqual(data["row"], 10)
        kinds = {item["kind"] for item in data["levels"]}
        self.assertTrue({"Previous day high", "Previous day low", "POC"} <= kinds)
        self.assertEqual(data["month"]["label"], "Nov")
        self.assertEqual((data["month"]["high"], data["month"]["low"]), (24990, 24900))

    def test_futures_mode_uses_the_front_contract_and_marks_the_rollover(self):
        data = body(self.get(mode="futures", row=10, days=7))
        first, second = data["sessions"][:2]
        self.assertEqual((first["low"], first["high"]), (25000, 25090))         # November futures prices
        self.assertEqual(second["contract"], DEC)
        self.assertTrue(second["rollover"])
        self.assertFalse(first.get("rollover"))

    def test_days_limits_the_sessions_drawn_and_before_pages_back(self):
        data = body(self.get(mode="spot", row=10, days=5))
        self.assertLessEqual(len(data["sessions"]), 5)
        older = body(self.get(mode="spot", row=10, days=5, before="2026-12-02"))
        self.assertEqual(older["sessions"][-1]["date"], "2026-12-01")
        self.assertFalse(older["sessions"][-1]["live"])
        self.assertFalse(older["hasEarlier"])

    def test_completed_sessions_are_cached_and_only_today_is_read_again(self):
        self.get(mode="spot", row=10, days=7)
        with mock.patch.object(self.store, "candles_between", wraps=self.store.candles_between) as reads:
            self.get(mode="spot", row=10, days=7)
        read_starts = {call.args[1] for call in reads.call_args_list}
        self.assertEqual(read_starts, {DAYS[2]})

    def test_merged_sessions_become_one_composite_entry(self):
        data = body(self.get(mode="spot", row=10, days=7, merge="2026-11-30,2026-12-01"))
        self.assertEqual(len(data["sessions"]), 3)                           # the per-day list is unchanged
        kinds = [(entry["kind"], entry.get("dates")) for entry in data["entries"]]
        self.assertEqual(kinds, [("composite", ["2026-11-30", "2026-12-01"]), ("day", None)])
        composite = data["entries"][0]
        self.assertEqual(composite["span"], 2)
        self.assertEqual((composite["low"], composite["high"]), (24900, 25040))
        self.assertIsNone(composite["ibHigh"])
        self.assertEqual(composite["starts"], [DAYS[0], DAYS[1]])
        self.assertEqual(sum(len(row["tpo"]) for row in composite["rows"]),
                         sum(len(row["tpo"]) for day in data["sessions"][:2] for row in day["rows"]))
        self.assertEqual(data["layoutNotes"], [])

    def test_futures_mode_refuses_a_merge_across_the_rollover(self):
        data = body(self.get(mode="futures", row=10, days=7, merge="2026-11-30,2026-12-01"))
        self.assertEqual([entry["kind"] for entry in data["entries"]], ["day", "day", "day"])
        self.assertTrue(any("rollover" in note for note in data["layoutNotes"]))

    def test_a_merge_of_days_that_are_not_neighbours_is_ignored(self):
        data = body(self.get(mode="spot", row=10, days=7, merge="2026-11-30,2026-12-02"))
        self.assertEqual([entry["kind"] for entry in data["entries"]], ["day", "day", "day"])
        self.assertEqual(len(data["layoutNotes"]), 1)

    def test_split_at_a_letter_gives_two_parts_of_one_session(self):
        data = body(self.get(mode="spot", row=10, days=7, split="2026-12-01:B"))
        parts = [entry for entry in data["entries"] if entry["date"] == "2026-12-01"]
        self.assertEqual([(entry["kind"], entry["part"]) for entry in parts], [("part", "A"), ("part", "B–M")])
        self.assertEqual({row["tpo"] for row in parts[0]["rows"]}, {"A"})
        self.assertEqual({row["tpo"] for row in parts[1]["rows"]}, {"B"})
        self.assertGreater(parts[0]["totalVolume"], 0)
        self.assertGreater(parts[1]["totalVolume"], 0)

    def test_a_split_with_nothing_on_one_side_is_ignored(self):
        data = body(self.get(mode="spot", row=10, days=7, split="2026-12-01:H"))   # the fixture day trades A and B only
        self.assertEqual([entry["kind"] for entry in data["entries"]], ["day", "day", "day"])

    def test_merged_and_split_columns_of_past_sessions_are_cached_and_today_is_rebuilt(self):
        query = dict(mode="spot", row=10, days=7, merge="2026-11-30,2026-12-01", split="2026-12-02:B")
        first = body(self.get(**query))
        with mock.patch.object(self.store, "candles_between", wraps=self.store.candles_between) as reads:
            again = body(self.get(**query))
        self.assertEqual({call.args[1] for call in reads.call_args_list}, {DAYS[2]})        # only today is read again
        self.assertEqual(first["entries"], again["entries"])
        self.assertEqual([entry["kind"] for entry in again["entries"]], ["composite", "part", "part"])

    def test_invalid_inputs_are_rejected(self):
        for query in ({"mode": "cash"}, {"row": 7}, {"days": 3}, {"before": "yesterday"}, {"split": "2026-12-01:Z"},
                      {"split": "2026-12-01:A"}, {"merge": "2026-11-30"}, {"merge": "yesterday,today"}):
            with self.subTest(query=query), self.assertRaises(service.web.HTTPBadRequest):
                self.get(**query)


if __name__ == "__main__":
    unittest.main()
