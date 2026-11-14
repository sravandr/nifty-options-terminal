import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from analytics import chain_summary, session_strike_oi


def chain(atm, observed_at, oi):
    rows = [{"strike": strike, "ce": {"oi": oi(strike, "ce"), "ltp": 10}, "pe": {"oi": oi(strike, "pe"), "ltp": 10}}
            for strike in range(24800, 25650, 50)]
    return {"expiry": "17-Nov-2026", "observedAt": observed_at, "atm": atm, "spot": atm, "rows": rows}


class SessionStrikeOiTest(unittest.TestCase):
    def test_current_atm_and_three_strikes_each_side_from_summaries(self):
        early = chain(25100, 1000, lambda strike, side: strike + (1 if side == "ce" else 2))
        late = chain(25200, 1180, lambda strike, side: strike * 2 + (1 if side == "ce" else 2))
        points = [chain_summary(early), chain_summary(late)]
        result = session_strike_oi(points, late)
        self.assertEqual(result["atm"], 25200)
        self.assertEqual(result["strikes"], [25050, 25100, 25150, 25200, 25250, 25300, 25350])
        self.assertEqual([point["time"] for point in result["series"]], [1000, 1180])
        self.assertEqual(result["series"][0]["oi"][3], [25201, 25202])
        self.assertEqual(result["series"][1]["oi"][3], [50401, 50402])

    def test_strikes_missing_from_an_older_summary_stay_empty(self):
        latest = chain(25200, 1180, lambda strike, side: 5)
        older = {"observedAt": 1000, "strikeOi": {"25200": [1, 2]}}
        result = session_strike_oi([older, {"observedAt": 1090}], latest)
        self.assertEqual(len(result["series"]), 1)
        self.assertEqual(result["series"][0]["oi"], [None, None, None, [1, 2], None, None, None])

    def test_edge_of_chain_and_empty_chain(self):
        edge = chain(24800, 1000, lambda strike, side: 1)
        self.assertEqual(session_strike_oi([chain_summary(edge)], edge)["strikes"], [24800, 24850, 24900, 24950])
        self.assertEqual(session_strike_oi([], {"rows": [], "atm": None})["strikes"], [])


if __name__ == "__main__":
    unittest.main()
