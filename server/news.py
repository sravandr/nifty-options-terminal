"""Small, on-demand RSS cache for intraday market context."""

from __future__ import annotations

import asyncio
import html
import re
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

import aiohttp


IST = ZoneInfo("Asia/Kolkata")
FEEDS = {
    "pulse": ("https://pulse.zerodha.com/feed.php?n=150", 180),
    "zerodha": ("https://zerodha.com/marketintel/bulletin/?format=xml", 600),
    "nse": ("https://nsearchives.nseindia.com/content/RSS/Circulars.xml", 600),
    "rbi": ("https://rbi.org.in/pressreleases_rss.xml", 600),
    "cnbc": ("https://www.cnbc.com/id/100003114/device/rss/rss.html", 180),
    "bloomberg": ("https://www.bloomberg.com/feeds/markets/news.rss", 180),
}
MAX_BYTES = 512_000
NOW_TERMS = re.compile(
    r"\b(nifty|sensex|bank\s?nifty|fin\s?nifty|gift\s?nifty|indices|index|stock market|"
    r"markets? (?:today|live|open|close|rally|fall|slide|surge)|f&o|futures|options|expiry|"
    r"derivatives|india vix|volatility|fii|fpi|dii|foreign investors?|institutional flows?|"
    r"rbi (?:policy|rate|repo)|repo rate|cpi|(?:india|indian|us|retail|consumer) inflation|"
    r"inflation (?:data|rate|report|rises?|falls?|eases?|slows?|surges?)|gdp|fed (?:rate|policy)|"
    r"crude oil|bond yields?|rupee (?:falls?|rises?|weakens?|strengthens?))\b", re.I)
HEAVYWEIGHT = re.compile(r"\b(reliance|hdfc bank|icici bank|infosys|tcs|bharti airtel|sbi|state bank)\b", re.I)
MOVE_TERMS = re.compile(r"\b(shares?|stocks?|results?|earnings|profit|revenue|guidance|rall(?:y|ies)|"
                        r"falls?|drops?|slides?|surges?|jumps?|gains?|loses?|plunges?|weighs?|lifts?)\b", re.I)
EXCLUDE = re.compile(r"\b(mutual funds?|sip|retirement|personal finance|insurance|real estate|"
                     r"property|wealth management|portfolio tips?|tax saving|ipo|ipos|"
                     r"buy recommendation|multibagger|long.term invest|dividend stocks?|"
                     r"lifestyle|dineout|restaurants?|wallets?|index funds?|etfs?|nfo)\b", re.I)
NOTICE_TERMS = re.compile(r"\b(nifty|bank\s?nifty|index|indices|f&o|futures|options|"
                          r"derivatives|expiry|trading hours?|market timings?|square.off|"
                          r"intraday|margin|leverage|lot size|position limit|circuit limit|"
                          r"trading holiday|repo rate|monetary policy|policy rate|liquidity|"
                          r"inflation|cpi|money market)\b", re.I)
NOTICE_EXCLUDE = re.compile(r"\b(mutual funds?|index funds?|etfs?|nfo|new fund offer|"
                            r"fund platform|money market operations)\b", re.I)
RBI_NOTICE_TERMS = re.compile(r"\b(monetary policy|policy rate|repo rate|mpc|"
                              r"liquidity measures?|liquidity framework)\b", re.I)
GLOBAL_DIRECT = re.compile(
    r"\b(s&p\s?500|nasdaq|dow jones|wall street|u\.?s\.? (?:stocks?|markets?|futures?|equities)|"
    r"global (?:stocks?|markets?|equities)|world (?:stocks?|markets?)|markets? wrap|"
    r"treasury yields?|bond yields?|federal reserve|\bfed\b|fomc|powell|"
    r"inflation (?:report|data|rate|rises?|falls?|slows?|eases?)|cpi|pce|"
    r"jobs? report|nonfarm payrolls?|rate (?:cut|hike|decision)|"
    r"(?:federal reserve|ecb|boj|bank of england)|dollar index|u\.?s\.? dollar|"
    r"tariffs?|trade war)\b", re.I)
GLOBAL_COMMODITY = re.compile(r"\b(crude|oil|opec|lng|natural gas|hormuz|aramco)\b", re.I)
GLOBAL_IMPACT = re.compile(
    r"\b(rises?|falls?|surges?|slides?|drops?|jumps?|plunges?|prices?|yields?|"
    r"supply|disruption|attacks?|strikes?|tensions?|sanctions?|cuts?|hikes?|"
    r"inflation|export|import|shortage|record|market)\b", re.I)
GLOBAL_HEAVYWEIGHT = re.compile(
    r"\b(nvidia|apple|microsoft|alphabet|google|amazon|meta|tesla|asml)\b", re.I)
GLOBAL_COMPANY_IMPACT = re.compile(
    r"\b(earnings|results|guidance|shares?|stocks?|profit|revenue)\b", re.I)
GLOBAL_EXCLUDE = re.compile(
    r"\b(personal finance|retirement|mortgage|credit cards?|how to|what to buy|"
    r"stock picks?|investing tips?|opinion|interview|podcast|watch live|"
    r"etfs?|index funds?|mutual funds?|ipo|ipos|latest oil market news)\b", re.I)


def _clean(value: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]*>", " ", html.unescape(value or ""))).strip()


def _safe_url(value: str) -> str | None:
    url = (value or "").strip()
    parsed = urlparse(url)
    return url if parsed.scheme in {"http", "https"} and parsed.hostname else None


def _published(value: str, naive_zone=IST) -> int | None:
    try:
        parsed = parsedate_to_datetime(value)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=naive_zone)
        return int(parsed.timestamp())
    except (TypeError, ValueError, OverflowError):
        return None


def _publisher(host: str) -> str:
    for domain, label in (("economictimes.indiatimes.com", "Economic Times"),
                          ("business-standard.com", "Business Standard"),
                          ("ndtvprofit.com", "NDTV Profit"),
                          ("thehindu.com", "The Hindu"),
                          ("moneycontrol.com", "Moneycontrol")):
        if host == domain or host.endswith("." + domain):
            return label
    return host.removeprefix("www.")


def parse_rss(data: bytes, feed: str) -> list[dict]:
    root = ET.fromstring(data)
    articles = []
    for entry in root.findall(".//item"):
        title = _clean(entry.findtext("title") or "")
        link = _safe_url(entry.findtext("link") or "")
        published = _published(entry.findtext("pubDate") or "")
        if not title or not link or published is None:
            continue
        host = urlparse(link).hostname or ""
        source = {"zerodha": "Zerodha Bulletin", "nse": "NSE", "rbi": "RBI",
                  "cnbc": "CNBC", "bloomberg": "Bloomberg"}.get(feed, _publisher(host))
        articles.append({"title": title, "url": link, "publishedAt": published,
                         "source": source, "feed": feed})
    return articles


def _dedupe(items: list[dict]) -> list[dict]:
    seen = set()
    unique = []
    for item in sorted(items, key=lambda row: row["publishedAt"], reverse=True):
        parsed = urlparse(item["url"])
        path = re.sub(r"/+$", "", parsed.path.lower())
        key = (parsed.hostname, path)
        title_key = re.sub(r"\W+", "", re.sub(r"\b(live|updates?|today)\b", "", item["title"].lower()))
        if key in seen or title_key in seen:
            continue
        seen.update((key, title_key))
        unique.append(item)
    return unique


def select_news(feeds: dict[str, list[dict]], now: int | None = None) -> tuple[list[dict], list[dict], list[dict]]:
    now = now or int(time.time())
    current = datetime.fromtimestamp(now, IST)
    today = current.date()
    session_now = current.weekday() < 5 and 8 <= current.hour < 16
    items = []
    for item in feeds.get("pulse", []):
        title = item["title"]
        age = now - item["publishedAt"]
        if age < -300 or age > 30 * 3600 or EXCLUDE.search(title):
            continue
        if not (NOW_TERMS.search(title) or (HEAVYWEIGHT.search(title) and MOVE_TERMS.search(title))):
            continue
        is_now = (session_now and age <= 4 * 3600 and datetime.fromtimestamp(item["publishedAt"], IST).date() == today
                  and datetime.fromtimestamp(item["publishedAt"], IST).hour >= 8)
        items.append({**item, "section": "now" if is_now else "context"})
    notices = []
    for feed in ("zerodha", "nse", "rbi"):
        for item in feeds.get(feed, []):
            age = now - item["publishedAt"]
            title = item["title"]
            relevant = RBI_NOTICE_TERMS.search(title) if feed == "rbi" else NOTICE_TERMS.search(title)
            if -300 <= age <= 7 * 86400 and relevant and not NOTICE_EXCLUDE.search(title):
                notices.append(item)
    global_items = []
    for feed in ("cnbc", "bloomberg"):
        for item in feeds.get(feed, []):
            title = item["title"]
            age = now - item["publishedAt"]
            if age < -300 or age > 36 * 3600 or GLOBAL_EXCLUDE.search(title):
                continue
            if (GLOBAL_DIRECT.search(title) or
                (GLOBAL_COMMODITY.search(title) and GLOBAL_IMPACT.search(title)) or
                (GLOBAL_HEAVYWEIGHT.search(title) and GLOBAL_COMPANY_IMPACT.search(title))):
                global_items.append(item)
    return _dedupe(items)[:35], _dedupe(notices)[:18], _dedupe(global_items)[:14]


class NewsCache:
    def __init__(self, fetcher=None, clock=time.monotonic, wall=time.time):
        self.fetcher = fetcher or self._fetch
        self.clock = clock
        self.wall = wall
        self.cache = {name: {"items": [], "updatedAt": None, "nextTry": 0.0, "error": None}
                      for name in FEEDS}
        self.lock = asyncio.Lock()

    async def _fetch(self, url: str) -> bytes:
        timeout = aiohttp.ClientTimeout(total=12, connect=5)
        headers = {"User-Agent": "NIFTY-Terminal/1.0 (local RSS reader)",
                   "Accept": "application/rss+xml, application/xml, text/xml"}
        async with aiohttp.ClientSession(timeout=timeout, headers=headers, trust_env=False) as session:
            async with session.get(url) as response:
                response.raise_for_status()
                if response.content_length and response.content_length > MAX_BYTES:
                    raise ValueError("RSS response too large")
                body = bytearray()
                async for chunk in response.content.iter_chunked(64_000):
                    body.extend(chunk)
                    if len(body) > MAX_BYTES:
                        raise ValueError("RSS response too large")
                return bytes(body)

    async def _update(self, name: str, url: str, interval: int):
        entry = self.cache[name]
        try:
            items = parse_rss(await self.fetcher(url), name)
            entry.update(items=items, updatedAt=int(self.wall()), error=None,
                         nextTry=self.clock() + interval)
        except (aiohttp.ClientError, asyncio.TimeoutError, ET.ParseError, ValueError, OSError) as exc:
            entry.update(error=f"{type(exc).__name__}", nextTry=self.clock() + interval)

    async def snapshot(self) -> dict:
        async with self.lock:
            due = [(name, url, interval) for name, (url, interval) in FEEDS.items()
                   if self.clock() >= self.cache[name]["nextTry"]]
            if due:
                await asyncio.gather(*(self._update(*source) for source in due))
            now = int(self.wall())
            items, notices, global_items = select_news(
                {name: entry["items"] for name, entry in self.cache.items()}, now)
            sources = {name: {"updatedAt": entry["updatedAt"],
                              "stale": entry["updatedAt"] is None or bool(entry["error"]) or
                              now - entry["updatedAt"] > max(900, FEEDS[name][1] * 2),
                              "error": entry["error"]}
                       for name, entry in self.cache.items()}
            updated = [entry["updatedAt"] for entry in self.cache.values() if entry["updatedAt"]]
            return {"items": items, "notices": notices, "globalItems": global_items,
                    "fetchedAt": max(updated) if updated else None, "sources": sources}
