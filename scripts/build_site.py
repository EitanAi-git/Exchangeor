#!/usr/bin/env python3
"""Build a static copy of Exchangeor for GitHub Pages.

GitHub Pages can't run server.py and browsers can't call Yahoo/Google
directly (CORS), so this script fetches every currency's USD quote from both
providers plus Yahoo history, and writes them as JSON next to the static page.
The page (static/app.js) detects that no /api is available and reads these
files instead. A scheduled GitHub Action re-runs this to keep rates fresh.

    python3 scripts/build_site.py _site
"""

import json
import os
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import server  # noqa: E402
from currencies import CURRENCIES  # noqa: E402

# Ranges stored per currency; the page slices 1mo/3mo/6mo out of "1y".
HISTORY = {"5d": "30m", "1y": "1d", "5y": "1wk", "max": "1mo"}


def fetch_quotes(source):
    def one(code):
        try:
            rate, ts = server.usd_to(code, source)
            return code, rate, ts, None
        except server.RateError as exc:
            return code, None, None, str(exc)

    rates, times, missing = {}, {}, {}
    with ThreadPoolExecutor(max_workers=12) as pool:
        for code, rate, ts, err in pool.map(one, CURRENCIES):
            if rate is None:
                missing[code] = err
            else:
                rates[code] = rate
                if ts:
                    times[code] = ts
    return {"rates": rates, "times": times, "unavailable": sorted(missing)}, missing


def cross_check(sources, tolerance=0.05):
    """Drop Google quotes far from Yahoo's: a sign the page was misparsed."""
    y, g = sources["yahoo"]["rates"], sources["google"]["rates"]
    for code in ("EUR", "GBP", "JPY", "INR", "ILS"):
        print(f"  check {code}: yahoo={y.get(code)} google={g.get(code)}")
    for code in [c for c in g if c in y]:
        if abs(g[code] / y[code] - 1) > tolerance:
            print(f"  dropping google {code}: {g[code]} vs yahoo {y[code]}")
            del g[code]
            sources["google"]["times"].pop(code, None)
            sources["google"]["unavailable"] = sorted(sources["google"]["unavailable"] + [code])


def diagnose_google():
    """Print what Google's page looks like around the price, to fix parsing."""
    import re
    try:
        html = server.http_get("https://www.google.com/finance/quote/USD-EUR?hl=en",
                               headers={"Cookie": "CONSENT=YES+cb", "Accept-Language": "en"})
    except server.RateError as exc:
        print("google diagnose:", exc)
        return
    print(f"google diagnose: {len(html)} bytes")
    for m in re.finditer(r'jsname="Pdsbrc"[^>]*>\s*<span>([^<]*)<', html):
        print(f"  Pdsbrc at {m.start()}: {m.group(1)}")
    head = server.GOOGLE_HEADING_RE.search(html)
    print(f"  heading at {head.start()}: {head.group(0)[:120]!r}" if head else "  heading: not found")
    m = server.parse_google_price(html)
    print(f"  parsed price: {m.group(1) if m else None}")
    for pat in (r"States Dollar / Euro", r"last-price", r"YMlKec"):
        for m in list(re.finditer(pat, html))[:3]:
            print(f"  [{pat}] ...{html[max(0, m.start() - 150):m.end() + 100]!r}")


def fetch_history(code):
    out = {}
    for range_, interval in HISTORY.items():
        try:
            series = server._series(f"USD{code}=X", range_, interval)
        except server.RateError:
            continue
        out[range_] = [[t, round(v, 10)] for t, v in sorted(series.items())]
    return code, out


def main(out_dir):
    shutil.rmtree(out_dir, ignore_errors=True)
    shutil.copytree(server.STATIC_DIR, out_dir)
    hist_dir = os.path.join(out_dir, "data", "history")
    os.makedirs(hist_dir)

    sources = {}
    for source in server.SOURCES:
        sources[source], missing = fetch_quotes(source)
        print(f"{source}: {len(sources[source]['rates'])} rates, "
              f"{len(missing)} unavailable: {' '.join(sorted(missing))}")
        for code in sorted(missing)[:2]:
            print(f"  e.g. {code}: {missing[code]}")

    cross_check(sources)

    if len(sources["google"]["rates"]) < 100:
        diagnose_google()

    if len(sources["yahoo"]["rates"]) < 50:
        sys.exit("Too few Yahoo quotes - refusing to publish a broken site.")

    codes = [c for c in CURRENCIES if c != "USD"]
    with ThreadPoolExecutor(max_workers=12) as pool:
        for code, hist in pool.map(fetch_history, codes):
            if hist:
                with open(os.path.join(hist_dir, f"{code}.json"), "w") as f:
                    json.dump(hist, f, separators=(",", ":"))

    latest = {
        "generated": int(time.time()),
        "currencies": [{"code": c, "name": n} for c, n in sorted(CURRENCIES.items())],
        "sources": sources,
    }
    with open(os.path.join(out_dir, "data", "latest.json"), "w") as f:
        json.dump(latest, f, separators=(",", ":"))
    # Pages runs Jekyll by default; this file turns it off.
    open(os.path.join(out_dir, ".nojekyll"), "w").close()
    print(f"Site written to {out_dir}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "_site")
