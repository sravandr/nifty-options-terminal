import html
import sys
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from news import FEEDS, NewsCache, parse_rss, select_news
from service import NEWS_CACHE_KEY, make_app, news
from aiohttp.test_utils import make_mocked_request


def rss(*entries):
    body = "".join(f"<item><title>{html.escape(title)}</title><link>{html.escape(link)}</link>"
                   f"<pubDate>{date}</pubDate></item>" for title, link, date in entries)
    return f"<rss><channel>{body}</channel></rss>".encode()


DATE = "Mon, 12 Oct 2026 10:00:00 +0530"
NOW = int(datetime(2026, 10, 12, 11, 0, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp())


class NewsParsingTests(unittest.TestCase):
    def test_parse_escapes_markup_and_rejects_unsafe_links(self):
        items = parse_rss(rss(("Nifty & Sensex", "https://example.com/markets", DATE),
                              ("Bad", "javascript:alert(1)", DATE)), "pulse")
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["title"], "Nifty & Sensex")
        self.assertEqual(items[0]["source"], "example.com")

    def test_rbi_naive_publication_time_is_ist(self):
        item = parse_rss(rss(("Monetary policy", "https://rbi.org.in/x",
                              "Mon, 12 Oct 2026 10:00:00")), "rbi")[0]
        self.assertEqual(item["publishedAt"], int(datetime(2026, 10, 12, 10, 0,
                                  tzinfo=ZoneInfo("Asia/Kolkata")).timestamp()))

    def test_index_first_filter_and_deduplication(self):
        feed = parse_rss(rss(
            ("Nifty live updates: index climbs on FII buying", "https://example.com/live", DATE),
            ("Nifty live updates: index climbs on FII buying", "https://example.com/live?x=1", DATE),
            ("Best SIP plans for retirement", "https://example.com/sip", DATE),
            ("Lifestyle Inflation: Are Weekly Dineout Plans Hurting Your Wallets?", "https://example.com/lifestyle", DATE),
            ("Reliance shares fall after results", "https://example.com/reliance", DATE),
            ("Celebrity interview", "https://example.com/celebrity", DATE)), "pulse")
        notices = parse_rss(rss(("F&O expiry trading hours", "https://nseindia.com/notice", DATE),
                                ("Launch of Quant Nifty 50 Index Fund NFO", "https://nseindia.com/fund", DATE),
                                ("Corporate compliance notice", "https://nseindia.com/other", DATE)), "nse")
        rbi = parse_rss(rss(("Money Market Operations as on October 11, 2026", "https://rbi.org.in/ops", DATE),
                            ("Monetary Policy Statement and repo rate", "https://rbi.org.in/policy", DATE)), "rbi")
        items, official, global_items = select_news({"pulse": feed, "nse": notices, "rbi": rbi}, NOW)
        self.assertEqual(len(items), 2)
        self.assertTrue(all(item["section"] == "now" for item in items))
        self.assertEqual(len(official), 2)
        self.assertTrue(any("Monetary Policy" in item["title"] for item in official))
        self.assertEqual(global_items, [])
        after_close = int(datetime(2026, 10, 12, 16, 5,
                                   tzinfo=ZoneInfo("Asia/Kolkata")).timestamp())
        late_headline = {**feed[0], "publishedAt": after_close - 30 * 60}
        later, _, _ = select_news({"pulse": [late_headline]}, after_close)
        self.assertTrue(all(item["section"] == "context" for item in later))

    def test_global_market_filter_and_deduplication(self):
        cnbc = parse_rss(rss(
            ("U.S. Treasury yields rise before inflation report", "https://cnbc.com/yields", DATE),
            ("Oil rises amid Mideast supply tensions", "https://cnbc.com/oil", DATE),
            ("Celebrity interview on retirement", "https://cnbc.com/retirement", DATE),
            ("Namibia and Total remain in oil development talks", "https://cnbc.com/namibia", DATE)), "cnbc")
        bloomberg = parse_rss(rss(
            ("U.S. Treasury yields rise before inflation report", "https://bloomberg.com/yields", DATE),
            ("US Stocks Edge Higher in Countdown to Inflation: Markets Wrap", "https://bloomberg.com/wrap", DATE),
            ("UK Water Firms Face Bill Cuts", "https://bloomberg.com/water", DATE)), "bloomberg")
        _, _, global_items = select_news({"cnbc": cnbc, "bloomberg": bloomberg}, NOW)
        self.assertEqual(len(global_items), 3)
        self.assertEqual({item["source"] for item in global_items}, {"CNBC", "Bloomberg"})
        old = {**cnbc[0], "publishedAt": NOW - 37 * 3600}
        _, _, global_items = select_news({"cnbc": [old]}, NOW)
        self.assertEqual(global_items, [])


class NewsCacheTests(unittest.IsolatedAsyncioTestCase):
    async def test_fetch_reads_all_chunks(self):
        class Content:
            async def iter_chunked(self, _):
                yield b"<rss><channel>"
                yield b"</channel></rss>"
        class Response:
            content_length = None
            content = Content()
            def raise_for_status(self):
                pass
            async def __aenter__(self):
                return self
            async def __aexit__(self, *_):
                pass
        class Session:
            async def __aenter__(self):
                return self
            async def __aexit__(self, *_):
                pass
            def get(self, _):
                return Response()
        with patch("news.aiohttp.ClientSession", return_value=Session()) as session:
            body = await NewsCache()._fetch(FEEDS["pulse"][0])
        self.assertEqual(body, b"<rss><channel></channel></rss>")
        self.assertFalse(session.call_args.kwargs["trust_env"])

    async def test_endpoint_uses_only_news_cache(self):
        async def fetch(url):
            return rss(("Nifty rises on FII flows", "https://example.com/live", DATE))
        app = make_app()
        app[NEWS_CACHE_KEY] = NewsCache(fetcher=fetch, wall=lambda: NOW)
        request = make_mocked_request("GET", "/api/news", app=app)
        response = await news(request)
        self.assertEqual(response.status, 200)
        self.assertIn(b'"section": "now"', response.body)
        self.assertIn(b'"sources"', response.body)
        self.assertIn(b'"globalItems"', response.body)

    async def test_source_cache_expiry_and_partial_failure(self):
        elapsed = [0.0]
        calls = []
        fail_pulse = [False]
        async def fetch(url):
            calls.append(url)
            if url == FEEDS["pulse"][0] and fail_pulse[0]:
                raise OSError("upstream offline")
            return rss(("Nifty rises on FII flows", "https://example.com/live", DATE))
        cache = NewsCache(fetcher=fetch, clock=lambda: elapsed[0], wall=lambda: NOW + elapsed[0])
        first = await cache.snapshot()
        self.assertEqual(len(calls), len(FEEDS))
        self.assertEqual(len(first["items"]), 1)
        await cache.snapshot()
        self.assertEqual(len(calls), len(FEEDS))
        elapsed[0] = 181
        fail_pulse[0] = True
        second = await cache.snapshot()
        self.assertEqual(len(calls), len(FEEDS) + 3)
        self.assertEqual(len(second["items"]), 1)
        self.assertTrue(second["sources"]["pulse"]["stale"])
        self.assertFalse(second["sources"]["nse"]["stale"])
        await cache.snapshot()
        self.assertEqual(len(calls), len(FEEDS) + 3)
        elapsed[0] = 242
        await cache.snapshot()
        self.assertEqual(len(calls), len(FEEDS) + 3)
        elapsed[0] = 362
        fail_pulse[0] = False
        third = await cache.snapshot()
        self.assertEqual(len(calls), len(FEEDS) + 6)
        self.assertFalse(third["sources"]["pulse"]["stale"])


if __name__ == "__main__":
    unittest.main()
