#!/usr/bin/env python3
"""Exchangeor: a currency converter backed by Yahoo Finance or Google Finance.

Runs on the Python standard library only:

    python3 server.py            # http://localhost:8000
    python3 server.py --port 9000

The browser cannot call Yahoo/Google directly (CORS), so this server fetches
the quotes, caches them briefly, and exposes a small JSON API to the page.
"""

import argparse
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

from currencies import CURRENCIES

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
RATE_TTL = 60          # seconds a single quote stays cached
HTTP_TIMEOUT = 10
SOURCES = ("yahoo", "google")
HISTORY_RANGES = {
    "5d": "30m", "1mo": "1d", "3mo": "1d", "6mo": "1d",
    "1y": "1d", "5y": "1wk", "max": "1mo",
}


class RateError(Exception):
    """Raised when a quote cannot be obtained."""


# --------------------------------------------------------------------------- #
# HTTP + cache helpers
# --------------------------------------------------------------------------- #

def http_get(url, headers=None):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
            return resp.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise RateError(f"request failed: {exc}") from exc


class TTLCache:
    def __init__(self):
        self._data = {}
        self._lock = threading.Lock()

    def get(self, key):
        with self._lock:
            item = self._data.get(key)
            if item and item[0] > time.time():
                return item[1]
            return None

    def set(self, key, value, ttl):
        with self._lock:
            self._data[key] = (time.time() + ttl, value)

    def clear(self):
        with self._lock:
            self._data.clear()


cache = TTLCache()


def valid_price(value):
    return isinstance(value, (int, float)) and math.isfinite(value) and value > 0


# --------------------------------------------------------------------------- #
# Yahoo Finance
# --------------------------------------------------------------------------- #

def yahoo_chart(symbol, range_="1d", interval="1d"):
    url = (
        "https://query1.finance.yahoo.com/v8/finance/chart/"
        + urllib.parse.quote(symbol)
        + "?" + urllib.parse.urlencode({"range": range_, "interval": interval})
    )
    try:
        data = json.loads(http_get(url))
    except json.JSONDecodeError as exc:
        raise RateError(f"Yahoo returned invalid JSON for {symbol}") from exc
    chart = data.get("chart") or {}
    results = chart.get("result") or []
    if not results:
        err = (chart.get("error") or {}).get("description", "no data")
        raise RateError(f"Yahoo: {symbol}: {err}")
    return results[0]


def yahoo_pair(base, quote):
    """Price of 1 `base` in `quote`, straight from the Yahoo pair symbol."""
    meta = yahoo_chart(f"{base}{quote}=X").get("meta") or {}
    price = meta.get("regularMarketPrice")
    if not valid_price(price):
        raise RateError(f"Yahoo: no price for {base}/{quote}")
    return float(price), meta.get("regularMarketTime")


# --------------------------------------------------------------------------- #
# Google Finance
# --------------------------------------------------------------------------- #

GOOGLE_PRICE_RE = re.compile(r'data-last-price="([0-9.eE+-]+)"')
# The big visible price; used when the data attribute is missing.
GOOGLE_PRICE_DIV_RE = re.compile(r'class="YMlKec fxKbKc">\s*([0-9][0-9,]*\.?[0-9]*)\s*<')
# 2026 layout: <span jsname="Pdsbrc" class=""><span>0.9185</span></span>
GOOGLE_PRICE_SPAN_RE = re.compile(r'jsname="Pdsbrc"[^>]*>\s*<span>\s*([0-9][0-9,]*\.?[0-9]*)\s*<')
# The pair's heading, e.g. <div class="gO24Ff">United States Dollar / Euro</div>
GOOGLE_HEADING_RE = re.compile(r">([^<>]{2,60}) / ([^<>]{2,60})</div>")
GOOGLE_TIME_RE = re.compile(r'data-last-normal-market-timestamp="(\d+)"')


def parse_google_price(html):
    """Find the quoted pair's price in a Google Finance page.

    Google Finance has no API and its markup changes, so this tries every
    layout seen so far. The page also shows other prices (market indexes,
    related pairs), so the visible-price layouts only count when they sit
    right after the pair's "X / Y" heading.
    """
    match = GOOGLE_PRICE_RE.search(html)
    if match:
        return match
    for head in GOOGLE_HEADING_RE.finditer(html):
        window = html[head.end():head.end() + 600]
        for pattern in (GOOGLE_PRICE_SPAN_RE, GOOGLE_PRICE_DIV_RE):
            match = pattern.search(window)
            if match:
                return match
    return None


def google_pair(base, quote):
    url = f"https://www.google.com/finance/quote/{base}-{quote}?hl=en"
    # The CONSENT cookie skips the EU cookie wall that would hide the quote.
    html = http_get(url, headers={"Cookie": "CONSENT=YES+cb", "Accept-Language": "en"})
    match = parse_google_price(html)
    if not match:
        title = re.search(r"<title>(.*?)</title>", html, re.S)
        hint = f" (page: {title.group(1).strip()[:80]})" if title else ""
        raise RateError(f"Google: no price for {base}/{quote}{hint}")
    price = float(match.group(1).replace(",", ""))
    if not valid_price(price):
        raise RateError(f"Google: bad price for {base}/{quote}")
    ts = GOOGLE_TIME_RE.search(html)
    return price, int(ts.group(1)) if ts else None


FETCHERS = {"yahoo": yahoo_pair, "google": google_pair}


# --------------------------------------------------------------------------- #
# Rates with caching and USD cross fallback
# --------------------------------------------------------------------------- #

def direct_rate(base, quote, source):
    key = ("rate", source, base, quote)
    hit = cache.get(key)
    if hit is not None:
        if isinstance(hit, RateError):
            raise hit
        return hit
    try:
        value = FETCHERS[source](base, quote)
    except RateError as exc:
        cache.set(key, exc, RATE_TTL)  # remember misses so we don't hammer
        raise
    cache.set(key, value, RATE_TTL)
    return value


def usd_to(ccy, source):
    """Units of `ccy` per 1 USD."""
    if ccy == "USD":
        return 1.0, None
    return direct_rate("USD", ccy, source)


def get_rate(base, quote, source="yahoo"):
    """Return dict with the price of 1 `base` in `quote`.

    Tries the direct pair first; if the provider does not list it, crosses
    through USD (base->USD->quote), which covers every currency the provider
    quotes against the dollar.
    """
    if base == quote:
        return {"rate": 1.0, "method": "identity", "time": int(time.time())}
    try:
        rate, ts = direct_rate(base, quote, source)
        return {"rate": rate, "method": "direct", "time": ts}
    except RateError as direct_err:
        try:
            usd_base, t1 = usd_to(base, source)
            usd_quote, t2 = usd_to(quote, source)
        except RateError as cross_err:
            raise RateError(f"{direct_err}; USD cross also failed: {cross_err}") from cross_err
        times = [t for t in (t1, t2) if t]
        return {
            "rate": usd_quote / usd_base,
            "method": "via USD",
            "time": min(times) if times else None,
        }


def all_rates(base, source="yahoo"):
    """Rates from `base` to every known currency (via USD quotes)."""
    codes = list(CURRENCIES)
    usd = {}
    errors = {}

    def fetch(code):
        try:
            return code, usd_to(code, source)[0], None
        except RateError as exc:
            return code, None, str(exc)

    with ThreadPoolExecutor(max_workers=16) as pool:
        for code, value, err in pool.map(fetch, codes):
            if value is None:
                errors[code] = err
            else:
                usd[code] = value

    if base not in usd:
        raise RateError(f"No USD quote for {base}: {errors.get(base)}")
    rates = {code: usd[code] / usd[base] for code in codes if code in usd}
    return {"base": base, "source": source, "rates": rates,
            "unavailable": sorted(errors), "time": int(time.time())}


# --------------------------------------------------------------------------- #
# History (Yahoo only - Google Finance has no public history endpoint)
# --------------------------------------------------------------------------- #

def _series(symbol, range_, interval):
    result = yahoo_chart(symbol, range_, interval)
    stamps = result.get("timestamp") or []
    closes = ((result.get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
    return {t: c for t, c in zip(stamps, closes) if valid_price(c)}


def _cross_series(base, quote, range_, interval):
    """base/quote history built from USD/base and USD/quote series.

    Points are matched by time bucket (30 min intraday, else one day) since
    two symbols' bars do not always carry identical timestamps.
    """
    bucket = 1800 if interval == "30m" else 86400

    def bucketed(code):
        if code == "USD":
            return None
        return {t // bucket: (t, v) for t, v in _series(f"USD{code}=X", range_, interval).items()}

    sb, sq = bucketed(base), bucketed(quote)
    keys = set(sb) & set(sq) if sb and sq else set(sb or sq or ())
    series = {}
    for k in keys:
        b = sb[k][1] if sb else 1.0
        q = sq[k][1] if sq else 1.0
        stamp = (sq or sb)[k][0]
        series[stamp] = q / b
    if not series:
        raise RateError(f"Yahoo: no history for {base}/{quote}")
    return series


def get_history(base, quote, range_="1mo"):
    interval = HISTORY_RANGES.get(range_)
    if interval is None:
        raise RateError(f"Unsupported range {range_}")
    key = ("hist", base, quote, range_)
    hit = cache.get(key)
    if hit is not None:
        return hit

    if base == quote:
        points = []
    else:
        try:
            series = _series(f"{base}{quote}=X", range_, interval)
            if not series:
                raise RateError("empty series")
        except RateError:
            series = _cross_series(base, quote, range_, interval)
        points = [[t, round(v, 10)] for t, v in sorted(series.items())]

    out = {"base": base, "quote": quote, "range": range_, "points": points}
    cache.set(key, out, 300)
    return out


# --------------------------------------------------------------------------- #
# HTTP server
# --------------------------------------------------------------------------- #

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=STATIC_DIR, **kwargs)

    def log_message(self, fmt, *args):  # quieter logs
        if not self.path.startswith("/api/"):
            return
        super().log_message(fmt, *args)

    def send_json(self, payload, status=200):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            return super().do_GET()
        q = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
        try:
            self.route(parsed.path, q)
        except ValueError as exc:
            self.send_json({"error": str(exc)}, 400)
        except RateError as exc:
            self.send_json({"error": str(exc)}, 502)

    def route(self, path, q):
        if path == "/api/currencies":
            return self.send_json(
                [{"code": c, "name": n} for c, n in sorted(CURRENCIES.items())])

        source = q.get("source", "yahoo").lower()
        if source not in SOURCES:
            raise ValueError(f"source must be one of {', '.join(SOURCES)}")

        if path == "/api/convert":
            base, quote = ccy(q.get("from")), ccy(q.get("to"))
            amount = parse_amount(q.get("amount", "1"))
            info = get_rate(base, quote, source)
            return self.send_json({
                "from": base, "to": quote, "amount": amount,
                "result": amount * info["rate"], "inverse": 1 / info["rate"],
                "source": source, **info,
            })
        if path == "/api/rates":
            return self.send_json(all_rates(ccy(q.get("base", "USD")), source))
        if path == "/api/history":
            return self.send_json(get_history(
                ccy(q.get("from")), ccy(q.get("to")), q.get("range", "1mo")))
        self.send_json({"error": "not found"}, 404)


def ccy(code):
    code = (code or "").strip().upper()
    if code not in CURRENCIES:
        raise ValueError(f"Unknown currency: {code or '(empty)'}")
    return code


def parse_amount(text):
    try:
        amount = float(text)
    except (TypeError, ValueError):
        raise ValueError("amount must be a number") from None
    if not math.isfinite(amount):
        raise ValueError("amount must be finite")
    return amount


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Exchangeor running at http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
