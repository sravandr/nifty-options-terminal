"""Per-strike baselines sent with each chain carry premiums, for build-up tags against a snapshot."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from analytics import _profile_base


class ProfileBaseTests(unittest.TestCase):
    def test_rows_are_oi_volume_then_premium_for_each_side(self):
        lite = {"t": 100, "rows": {25000: (1000, 2000, 12.0, 13.0, 95.5, 104.0, 7, 8), 27000: (1, 1, 0, 0, 1, 1, 0, 0)}}
        base = _profile_base(lite, 25000)
        self.assertEqual(base, {"t": 100, "rows": {"25000": [1000, 2000, 7, 8, 95.5, 104.0]}})

    def test_older_snapshots_without_volume_or_premium_leave_those_empty(self):
        base = _profile_base({"t": 1, "rows": {25000: (1000, 2000, 12.0, 13.0)}}, 25000)
        self.assertEqual(base["rows"]["25000"], [1000, 2000, None, None, None, None])


if __name__ == "__main__":
    unittest.main()
