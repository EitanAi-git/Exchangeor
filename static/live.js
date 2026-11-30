"use strict";
// Live quotes fetched straight from Yahoo/Google, for the Android app.
//
// A browser can't do this (CORS), but the APK exposes a native HTTP bridge
// (window.ExchangeorNative, see android/.../MainActivity.java). This file is a
// JavaScript port of the rate logic in server.py, so the app needs no server.
// Keep the two in step when changing how quotes are fetched or parsed.

const Live = (() => {
  const RATE_TTL = 60_000;
  const HISTORY_RANGES = { "5d": "30m", "1mo": "1d", "3mo": "1d", "6mo": "1d", "1y": "1d", "5y": "1wk", max: "1mo" };

  // ---------- native bridge ----------
  const pending = new Map();
  let seq = 0;
  window.__exchangeorNativeDone = (id) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    let r;
    try { r = JSON.parse(window.ExchangeorNative.take(id)); } catch (e) { r = { ok: false, error: String(e) }; }
    r.ok ? p.resolve(r.body) : p.reject(new Error(r.error));
  };
  function httpGet(url, headers = {}) {
    return new Promise((resolve, reject) => {
      const id = String(++seq);
      pending.set(id, { resolve, reject });
      window.ExchangeorNative.get(id, url, JSON.stringify(headers));
    });
  }

  // ---------- cache ----------
  const cache = new Map();
  async function cached(key, ttl, fn) {
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) {
      if (hit.error) throw hit.error;
      return hit.value;
    }
    try {
      const value = await fn();
      cache.set(key, { exp: Date.now() + ttl, value });
      return value;
    } catch (error) {
      cache.set(key, { exp: Date.now() + ttl, error }); // don't hammer on misses
      throw error;
    }
  }

  const validPrice = (v) => typeof v === "number" && isFinite(v) && v > 0;

  // ---------- Yahoo ----------
  async function yahooChart(symbol, range = "1d", interval = "1d") {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
      `?range=${range}&interval=${interval}`;
    let data;
    try { data = JSON.parse(await httpGet(url)); } catch (e) { throw new Error(`Yahoo: ${symbol}: ${e.message}`); }
    const result = data.chart && data.chart.result && data.chart.result[0];
    if (!result) throw new Error(`Yahoo: ${symbol}: ${(data.chart?.error?.description) || "no data"}`);
    return result;
  }
  async function yahooPair(base, quote) {
    const meta = (await yahooChart(`${base}${quote}=X`)).meta || {};
    if (!validPrice(meta.regularMarketPrice)) throw new Error(`Yahoo: no price for ${base}/${quote}`);
    return [meta.regularMarketPrice, meta.regularMarketTime || null];
  }

  // ---------- Google (same patterns as server.py) ----------
  const G_ATTR = /data-last-price="([0-9.eE+-]+)"/;
  const G_DIV = /class="YMlKec fxKbKc">\s*([0-9][0-9,]*\.?[0-9]*)\s*</;
  const G_SPAN = /jsname="Pdsbrc"[^>]*>\s*<span>\s*([0-9][0-9,]*\.?[0-9]*)\s*</;
  const G_HEADING = />([^<>]{2,60}) \/ ([^<>]{2,60})<\/div>/g;
  const G_TIME = /data-last-normal-market-timestamp="(\d+)"/;

  function parseGooglePrice(html) {
    const m = G_ATTR.exec(html);
    if (m) return m[1];
    for (const head of html.matchAll(G_HEADING)) {
      const end = head.index + head[0].length;
      const window_ = html.slice(end, end + 600);
      const p = G_SPAN.exec(window_) || G_DIV.exec(window_);
      if (p) return p[1];
    }
    return null;
  }
  async function googlePair(base, quote) {
    const html = await httpGet(`https://www.google.com/finance/quote/${base}-${quote}?hl=en`,
      { Cookie: "CONSENT=YES+cb", "Accept-Language": "en" });
    const text = parseGooglePrice(html);
    const price = text === null ? NaN : parseFloat(text.replace(/,/g, ""));
    if (!validPrice(price)) throw new Error(`Google: no price for ${base}/${quote}`);
    const ts = G_TIME.exec(html);
    return [price, ts ? Number(ts[1]) : null];
  }

  const FETCHERS = { yahoo: yahooPair, google: googlePair };

  // ---------- rates ----------
  const directRate = (base, quote, source) =>
    cached(`rate|${source}|${base}|${quote}`, RATE_TTL, () => FETCHERS[source](base, quote));
  const usdTo = (ccy, source) => (ccy === "USD" ? Promise.resolve([1, null]) : directRate("USD", ccy, source));

  async function getRate(base, quote, source) {
    if (base === quote) return { rate: 1, method: "identity", time: Math.floor(Date.now() / 1000) };
    try {
      const [rate, time] = await directRate(base, quote, source);
      return { rate, method: "direct", time };
    } catch (directErr) {
      let b, q;
      try {
        [b, q] = await Promise.all([usdTo(base, source), usdTo(quote, source)]);
      } catch (crossErr) {
        throw new Error(`${directErr.message}; USD cross also failed: ${crossErr.message}`);
      }
      const times = [b[1], q[1]].filter(Boolean);
      return { rate: q[0] / b[0], method: "via USD", time: times.length ? Math.min(...times) : null };
    }
  }

  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    };
    await Promise.all(Array.from({ length: limit }, worker));
    return out;
  }

  async function allRates(base, source, codes) {
    const results = await mapLimit(codes, 8, (c) =>
      usdTo(c, source).then(([v]) => [c, v], () => [c, null]));
    const usd = Object.fromEntries(results.filter(([, v]) => v !== null));
    if (!(base in usd)) throw new Error(`No USD quote for ${base}`);
    const rates = {};
    for (const c in usd) rates[c] = usd[c] / usd[base];
    return { base, source, rates, unavailable: results.filter(([, v]) => v === null).map(([c]) => c).sort(),
      time: Math.floor(Date.now() / 1000) };
  }

  // ---------- history (Yahoo) ----------
  async function series(symbol, range, interval) {
    const r = await yahooChart(symbol, range, interval);
    const stamps = r.timestamp || [], closes = r.indicators?.quote?.[0]?.close || [];
    const out = new Map();
    stamps.forEach((t, i) => { if (validPrice(closes[i])) out.set(t, closes[i]); });
    return out;
  }

  async function crossSeries(base, quote, range, interval) {
    const bucket = interval === "30m" ? 1800 : 86400;
    const bucketed = async (code) => {
      if (code === "USD") return null;
      const m = new Map();
      for (const [t, v] of await series(`USD${code}=X`, range, interval)) m.set(Math.floor(t / bucket), [t, v]);
      return m;
    };
    const [sb, sq] = await Promise.all([bucketed(base), bucketed(quote)]);
    const keys = [...(sq || sb).keys()].filter((k) => !sb || !sq || sb.has(k));
    const points = keys.sort((a, b) => a - b).map((k) => {
      const b = sb ? sb.get(k)[1] : 1;
      const [t, q] = sq ? sq.get(k) : [sb.get(k)[0], 1];
      return [t, q / b];
    });
    if (!points.length) throw new Error(`Yahoo: no history for ${base}/${quote}`);
    return points;
  }

  async function getHistory(base, quote, range) {
    const interval = HISTORY_RANGES[range];
    if (!interval) throw new Error(`Unsupported range ${range}`);
    return cached(`hist|${base}|${quote}|${range}`, 300_000, async () => {
      let points = [];
      if (base !== quote) {
        try {
          const s = await series(`${base}${quote}=X`, range, interval);
          if (!s.size) throw new Error("empty");
          points = [...s.entries()].sort((a, b) => a[0] - b[0]);
        } catch {
          points = await crossSeries(base, quote, range, interval);
        }
      }
      return { base, quote, range, points };
    });
  }

  return { getRate, allRates, getHistory, parseGooglePrice };
})();
