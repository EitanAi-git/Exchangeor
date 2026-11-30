import json
import os
import sys
import threading
import unittest
import urllib.request
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server  # noqa: E402

USD_RATES = {"EUR": 0.9, "GBP": 0.8, "JPY": 150.0, "ILS": 3.7}
DIRECT = {"EURGBP": 0.88}  # only pair Yahoo "lists" directly besides USDxxx


def fake_get(url, headers=None):
    if "finance.yahoo.com" in url:
        sym = url.split("/chart/")[1].split("?")[0].replace("%3D", "=")
        pair = sym[:-2]
        base, quote = pair[:3], pair[3:]
        price = DIRECT.get(pair) or (USD_RATES.get(quote) if base == "USD" else None)
        if price is None:
            return json.dumps({"chart": {"result": None, "error": {"description": "No data found"}}})
        return json.dumps({"chart": {"result": [{
            "meta": {"regularMarketPrice": price, "regularMarketTime": 1700000000},
            "timestamp": [1700000000, 1700086400, 1700172800],
            "indicators": {"quote": [{"close": [price * 0.99, None, price]}]},
        }], "error": None}})
    if "google.com/finance" in url:
        pair = url.split("/quote/")[1].split("?")[0]
        base, quote = pair.split("-")
        if base == "USD" and quote in USD_RATES:
            return f'<div data-last-price="{USD_RATES[quote]}" data-last-normal-market-timestamp="1700000000">'
        if base == "EUR" and quote == "JPY":  # markup without the data attribute
            return ('<div class="YMlKec fxKbKc">9.9</div>'  # unrelated, before heading
                    '<div>Euro / Japanese Yen</div><div class="YMlKec fxKbKc">1,234.5</div>')
        if base == "GBP" and quote == "ILS":  # 2026 markup
            # An unrelated price comes first on the real page; the pair's
            # own price follows the heading.
            return ('<span jsname="Pdsbrc" class=""><span>1,101.28</span></span>'
                    '<div role="heading" aria-level="1" class="zzDege">British Pound / Israeli New Shekel</div>'
                    '<div class="N6SYTe"><span jsname="Pdsbrc" class=""><span>4.6512</span></span></div>')
        return "<html>nothing</html>"
    raise AssertionError(url)


class RateTests(unittest.TestCase):
    def setUp(self):
        server.cache.clear()
        p = mock.patch.object(server, "http_get", side_effect=fake_get)
        p.start()
        self.addCleanup(p.stop)

    def test_identity(self):
        self.assertEqual(server.get_rate("EUR", "EUR")["rate"], 1.0)

    def test_direct(self):
        r = server.get_rate("EUR", "GBP", "yahoo")
        self.assertEqual((r["rate"], r["method"]), (0.88, "direct"))

    def test_cross_via_usd(self):
        r = server.get_rate("GBP", "JPY", "yahoo")
        self.assertEqual(r["method"], "via USD")
        self.assertAlmostEqual(r["rate"], 150.0 / 0.8)

    def test_to_usd(self):
        self.assertAlmostEqual(server.get_rate("EUR", "USD", "yahoo")["rate"], 1 / 0.9)

    def test_google(self):
        self.assertAlmostEqual(server.get_rate("EUR", "ILS", "google")["rate"], 3.7 / 0.9)

    def test_google_visible_price(self):
        self.assertEqual(server.get_rate("EUR", "JPY", "google")["rate"], 1234.5)

    def test_google_2026_markup(self):
        self.assertEqual(server.get_rate("GBP", "ILS", "google")["rate"], 4.6512)

    def test_static_currency_list_in_sync(self):
        # The Android app reads static/currencies.json; keep it equal to currencies.py.
        path = os.path.join(os.path.dirname(server.STATIC_DIR), "static", "currencies.json")
        with open(path, encoding="utf-8") as f:
            listed = {c["code"]: c["name"] for c in json.load(f)}
        self.assertEqual(listed, server.CURRENCIES)

    def test_unavailable(self):
        with self.assertRaises(server.RateError):
            server.get_rate("USD", "KPW", "yahoo")

    def test_all_rates(self):
        d = server.all_rates("EUR", "yahoo")
        self.assertAlmostEqual(d["rates"]["JPY"], 150 / 0.9)
        self.assertAlmostEqual(d["rates"]["USD"], 1 / 0.9)
        self.assertIn("KPW", d["unavailable"])

    def test_history_direct_and_cross(self):
        h = server.get_history("EUR", "GBP", "1mo")
        self.assertEqual(len(h["points"]), 2)  # None close dropped
        h = server.get_history("GBP", "JPY", "1mo")
        self.assertAlmostEqual(h["points"][-1][1], 150 / 0.8)
        h = server.get_history("JPY", "USD", "1mo")
        self.assertAlmostEqual(h["points"][-1][1], 1 / 150)


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.patch = mock.patch.object(server, "http_get", side_effect=fake_get)
        cls.patch.start()
        cls.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_port}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.patch.stop()

    def get(self, path):
        try:
            with urllib.request.urlopen(self.base + path) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def test_convert(self):
        s, body = self.get("/api/convert?from=gbp&to=JPY&amount=10")
        d = json.loads(body)
        self.assertEqual(s, 200)
        self.assertAlmostEqual(d["result"], 10 * 150 / 0.8)

    def test_bad_input(self):
        self.assertEqual(self.get("/api/convert?from=XXX&to=EUR")[0], 400)
        self.assertEqual(self.get("/api/convert?from=USD&to=EUR&amount=abc")[0], 400)
        self.assertEqual(self.get("/api/convert?from=USD&to=EUR&source=bing")[0], 400)
        self.assertEqual(self.get("/api/convert?from=USD&to=KPW")[0], 502)

    def test_static_and_currencies(self):
        s, body = self.get("/")
        self.assertEqual(s, 200)
        self.assertIn(b"Exchangeor", body)
        codes = [c["code"] for c in json.loads(self.get("/api/currencies")[1])]
        self.assertIn("USD", codes)
        self.assertGreater(len(codes), 150)


if __name__ == "__main__":
    unittest.main()
