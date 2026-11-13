import sys
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from service import Collector, SPOT, VIX


class SocketPriorityTests(unittest.TestCase):
    def test_core_symbols_and_all_active_watches_are_subscribed(self):
        collector = Collector.__new__(Collector)
        rows = [{"strike": 22500 + i * 50,
                 "ce": {"symbol": f"NSE:CURRENT{i}CE"},
                 "pe": {"symbol": f"NSE:CURRENT{i}PE"}} for i in range(11)]
        other_rows = [{"strike": 22000 + i * 50,
                       "ce": {"symbol": f"NSE:WATCH{i}CE"},
                       "pe": {"symbol": f"NSE:WATCH{i}PE"}} for i in range(30)]
        collector.chain = {"expiry": "13 OCT 2026", "atm": 22750, "rows": rows}
        collector.chains = {"13 OCT 2026": collector.chain,
                            "20 OCT 2026": {"rows": other_rows}}
        collector.expiry_map = {"13 OCT 2026": "1", "20 OCT 2026": "2"}
        collector.future_symbol = "NSE:NIFTY26OCTFUT"
        today = datetime.now(ZoneInfo("Asia/Kolkata")).date().isoformat()
        collector.store = SimpleNamespace(meta=lambda key: today if key == "future_resolution_date" else None)
        collector.watch_order = [leg["symbol"] for row in other_rows for leg in (row["ce"], row["pe"])]
        collector.watched = set(collector.watch_order)

        wanted = collector.wanted_symbols()
        self.assertEqual(len(wanted), 85)
        self.assertTrue({SPOT, VIX, collector.future_symbol}.issubset(wanted))
        self.assertTrue({leg["symbol"] for row in rows for leg in (row["ce"], row["pe"])}.issubset(wanted))
        self.assertIn(collector.watch_order[-1], wanted)
        self.assertIn(collector.watch_order[0], wanted)


if __name__ == "__main__":
    unittest.main()
