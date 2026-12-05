"""Market profile engine (server/market_profile.py): TPO letters, volume at price, value area and structure."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

import market_profile as mp

DAY = 20424                                  # an IST day number (2025-12-02)
START = DAY * 86400 - 19800 + 555 * 60       # 09:15 IST


def bar(minute, low, high, volume=0, open_=None, close=None):
    return {"time": START + minute * 60, "open": low if open_ is None else open_, "high": high, "low": low,
            "close": high if close is None else close, "volume": volume}


def letters(profile):
    return {row["price"]: row["tpo"] for row in profile["rows"]}


class BuildDayTests(unittest.TestCase):
    def test_letters_are_half_hour_periods_and_rows_are_buckets_of_the_row_size(self):
        bars = [bar(0, 100, 115), bar(29, 104, 108), bar(30, 112, 125), bar(375, 100, 101)]
        day = mp.build_day(bars, [], 10, START)
        self.assertEqual(letters(day), {100: "AM", 110: "AB", 120: "B"})
        self.assertEqual((day["high"], day["low"], day["open"], day["close"]), (125, 100, 100, 101))
        self.assertEqual([row["price"] for row in day["rows"]], [120, 110, 100])      # top first

    def test_poc_value_area_and_initial_balance(self):
        # A: 100-140, B: 110-130, C: 115-125, D: 118-122, E: 120-150 -> row 120 has five letters.
        spans = [(100, 140), (110, 130), (115, 125), (118, 122), (120, 150)]
        bars = [bar(i * 30, low, high) for i, (low, high) in enumerate(spans)]
        day = mp.build_day(bars, [], 10, START)
        self.assertEqual(day["poc"], 120)
        self.assertEqual((day["ibHigh"], day["ibLow"]), (140, 100))                 # A and B
        total = sum(len(row["tpo"]) for row in day["rows"])
        inside = sum(len(row["tpo"]) for row in day["rows"] if day["val"] <= row["price"] <= day["vah"])
        self.assertGreaterEqual(inside / total, .7)
        self.assertLessEqual(day["val"], 120)
        self.assertGreaterEqual(day["vah"], 120)

    def test_volume_is_spread_over_the_rows_each_bar_covers_and_has_its_own_poc(self):
        day = mp.build_day([bar(0, 100, 129)], [bar(0, 100, 119, 300), bar(1, 120, 129, 50)], 10, START)
        volume = {row["price"]: row["volume"] for row in day["rows"]}
        self.assertEqual(volume, {100: 150, 110: 150, 120: 50})
        self.assertEqual(day["vpoc"], 110)                       # tie -> the row nearest the day's midpoint
        self.assertEqual(day["totalVolume"], 350)

    def test_vwap_is_cumulative_and_sampled_every_five_minutes(self):
        vol = [bar(0, 100, 100, 100, close=100), bar(1, 110, 110, 100, close=110), bar(5, 130, 130, 200, close=130)]
        day = mp.build_day([bar(0, 100, 130)], vol, 10, START)
        self.assertEqual(day["vwap"], [[START, 105.0], [START + 300, 117.5]])

    def test_no_volume_bars_means_no_volume_fields(self):
        day = mp.build_day([bar(0, 100, 120)], [], 10, START)
        self.assertIsNone(day["vpoc"])
        self.assertEqual(day["vwap"], [])
        self.assertTrue(all(row["volume"] == 0 for row in day["rows"]))

    def test_tails_poor_extremes_and_single_prints(self):
        # A spikes 100-160 alone; B-E balance at 120-139 -> 140-159 is a selling tail, 100-119 a buying tail.
        bars = [bar(0, 100, 165)] + [bar(i * 30, 120, 139) for i in range(1, 5)]
        day = mp.build_day(bars, [], 10, START)
        self.assertEqual(day["tails"], [{"side": "high", "from": 140, "to": 160}, {"side": "low", "from": 100, "to": 110}])
        self.assertEqual(day["poor"], {"high": False, "low": False})
        self.assertEqual(day["singles"], [])
        # Flat top and bottom: two letters at each extreme -> poor high and poor low, no tails.
        flat = mp.build_day([bar(0, 100, 129), bar(30, 100, 129)], [], 10, START)
        self.assertEqual(flat["tails"], [])
        self.assertEqual(flat["poor"], {"high": True, "low": True})
        # A 100-119, B 100-119, then C alone at 120-139 before D and E at 140-159: single prints in between.
        gap = mp.build_day([bar(0, 100, 119), bar(30, 100, 119), bar(60, 120, 139), bar(90, 140, 159), bar(120, 140, 159)], [], 10, START)
        self.assertEqual(gap["singles"], [{"from": 120, "to": 130}])

    def test_one_letter_extreme_is_neither_a_tail_nor_poor(self):
        day = mp.build_day([bar(0, 100, 129), bar(30, 100, 119)], [], 10, START)
        self.assertEqual(day["tails"], [])
        self.assertEqual(day["poor"], {"high": False, "low": True})


class DevelopingPocTests(unittest.TestCase):
    def test_the_poc_after_each_period_ends_at_the_session_poc(self):
        bars = [bar(0, 100, 119), bar(30, 110, 129), bar(60, 110, 119), bar(90, 120, 139), bar(120, 120, 129), bar(150, 120, 129)]
        day = mp.build_day(bars, [], 10, START)
        # A: 100 and 110 tie, 100 is nearer the middle (109.5). B and C build 110. E ties 110 and 120 (middle 119.5): 110 holds. F takes 120.
        self.assertEqual(day["pocPath"], [["A", 100], ["B", 110], ["C", 110], ["D", 110], ["E", 110], ["F", 120]])
        self.assertEqual(day["pocPath"][-1][1], day["poc"])

    def test_a_later_part_starts_at_its_own_first_letter(self):
        bars = [bar(0, 100, 109), bar(30, 120, 129), bar(60, 120, 129)]
        _, after = mp.split_bars(bars, START, "B")
        self.assertEqual(mp.build_day(after, [], 10, START)["pocPath"], [["B", 120], ["C", 120]])

    def test_a_composite_has_no_developing_poc(self):
        bars = [bar(0, 100, 109), {**bar(0, 100, 119), "time": START + 86400}]
        self.assertEqual(mp.build_day(bars, [], 10, START)["pocPath"], [])


class CompositeTests(unittest.TestCase):
    def test_letters_from_several_sessions_each_count(self):
        next_start = START + 86400
        bars = [bar(0, 100, 109), bar(30, 100, 109)] + [{**bar(0, 100, 119), "time": next_start}]
        merged = mp.build_day(bars, [], 10, START)
        self.assertEqual(letters(merged), {100: "ABA", 110: "A"})      # day 1 A and B, then day 2 A
        self.assertEqual(merged["poc"], 100)

    def test_vwap_runs_on_across_the_merged_sessions(self):
        next_start = START + 86400
        vol = [bar(0, 100, 100, 100, close=100), {**bar(0, 120, 120, 100, close=120), "time": next_start}]
        merged = mp.build_day([bar(0, 100, 120)], vol, 10, START)
        self.assertEqual(merged["vwap"], [[START, 100.0], [next_start, 110.0]])

    def test_split_bars_at_a_letter(self):
        bars = [bar(0, 1, 2), bar(29, 1, 2), bar(30, 1, 2), bar(200, 1, 2)]
        before, after = mp.split_bars(bars, START, "B")
        self.assertEqual([b["time"] for b in before], [START, START + 29 * 60])
        self.assertEqual([b["time"] for b in after], [START + 30 * 60, START + 200 * 60])
        self.assertEqual(mp.part_label("B"), ("A", "B–M"))
        self.assertEqual(mp.part_label("G"), ("A–F", "G–M"))


class BasisTests(unittest.TestCase):
    def test_futures_bars_are_shifted_by_each_minutes_basis(self):
        spot = [bar(0, 100, 110, close=105), bar(2, 100, 110, close=104)]
        fut = [bar(0, 150, 160, 10, close=155), bar(1, 150, 160, 10, close=156), bar(2, 150, 160, 10, close=154)]
        shifted = mp.shift_to_spot(fut, spot)
        self.assertEqual([(b["low"], b["high"], b["close"]) for b in shifted], [(100, 110, 105), (100, 110, 106), (100, 110, 104)])
        self.assertEqual([b["volume"] for b in shifted], [10, 10, 10])

    def test_basis_before_the_first_matching_minute_uses_the_first_known_basis(self):
        shifted = mp.shift_to_spot([bar(0, 150, 160, 1, close=155), bar(1, 150, 160, 1, close=155)], [bar(1, 100, 110, close=105)])
        self.assertEqual(shifted[0]["close"], 105)

    def test_front_contract_is_the_one_with_most_volume(self):
        self.assertEqual(mp.front_contract({"A": [bar(0, 1, 2, 5)], "B": [bar(0, 1, 2, 9), bar(1, 1, 2, 1)], "C": []}), "B")
        self.assertIsNone(mp.front_contract({"A": [], "B": []}))

    def test_contract_candidates_are_this_month_and_next(self):
        self.assertEqual(mp.future_candidates(DAY), ["NSE:NIFTY25DECFUT", "NSE:NIFTY26JANFUT"])


def session(day_offset, low, high, poc=None, poor=None, ib=(None, None)):
    return {"day": DAY + day_offset, "date": f"d{day_offset}", "low": low, "high": high, "poc": poc if poc is not None else (low + high) // 2 // 10 * 10,
            "vah": high - 10, "val": low + 10, "ibHigh": ib[0], "ibLow": ib[1], "poor": poor or {"high": False, "low": False},
            "singles": [], "tails": []}


class LevelTests(unittest.TestCase):
    def test_reference_levels_naked_pocs_and_unrepaired_poor_extremes(self):
        sessions = [session(-3, 900, 1000, poc=990, poor={"high": True, "low": False}),   # POC 990 and high 1000 never revisited
                    session(-2, 940, 985, poc=960),                                       # POC 960: today trades through it
                    session(-1, 800, 880, poc=850, poor={"high": False, "low": True}),     # poor low 800: today takes it out
                    session(0, 790, 960, ib=(900, 860))]
        sessions[-1]["live"] = True
        levels = mp.key_levels(sessions, row=10, spot=905)
        by = {(item["kind"], item["price"]) for item in levels}
        self.assertIn(("Naked POC", 990), by)
        self.assertNotIn(("Naked POC", 960), by)
        self.assertNotIn(("Naked POC", 850), by)       # yesterday's POC is listed as yesterday's, not as naked
        self.assertIn(("Poor high", 1000), by)
        self.assertNotIn(("Poor low", 800), by)
        self.assertIn(("Previous day high", 880), by)
        self.assertIn(("Previous day low", 800), by)
        self.assertIn(("IB high", 900), by)
        self.assertEqual([item["price"] for item in levels], sorted((item["price"] for item in levels), reverse=True))


class CollectTests(unittest.TestCase):
    def test_walks_back_over_weekends_and_holidays_until_enough_sessions(self):
        loaded = []

        def load(day):
            loaded.append(day)
            return None if day == DAY - 1 else {"day": day}     # a holiday the day before
        result = mp.collect_sessions(load, DAY, count=3, earliest_day=DAY - 30)
        self.assertEqual([item["day"] for item in result], sorted(item["day"] for item in result))
        self.assertEqual(len(result), 3)
        self.assertNotIn(DAY - 1, [item["day"] for item in result])
        self.assertTrue(all(mp.is_weekday_day(day) for day in loaded))

    def test_until_day_keeps_reading_back_past_the_count(self):
        result = mp.collect_sessions(lambda day: {"day": day}, DAY, count=2, earliest_day=DAY - 60, until_day=DAY - 20)
        self.assertGreater(len(result), 2)
        self.assertLessEqual(result[0]["day"], DAY - 20)

    def test_previous_month_bounds(self):
        first, last, name = mp.previous_month(DAY)           # 2 Dec 2025 -> November 2025
        self.assertEqual((str(mp.day_date(first)), str(mp.day_date(last)), name), ("2025-11-01", "2025-11-30", "Nov"))

    def test_stops_at_the_earliest_stored_day(self):
        result = mp.collect_sessions(lambda day: {"day": day}, DAY, count=50, earliest_day=DAY - 6)
        self.assertTrue(all(item["day"] >= DAY - 6 for item in result))


if __name__ == "__main__":
    unittest.main()
