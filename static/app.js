"use strict";

const $ = (sel) => document.querySelector(sel);
const els = {
  amount: $("#amount"), from: $("#from"), to: $("#to"), swap: $("#swap"),
  main: $("#result-main"), sub: $("#result-sub"), error: $("#error"),
  chart: $("#chart"), chartTitle: $("#chart-title"), ranges: $("#ranges"),
  table: $("#table"), tbody: $("#table tbody"), filter: $("#filter"),
  loadAll: $("#load-all"), tableNote: $("#table-note"), tableTitle: $("#table-title"),
};

const state = { names: {}, range: "1mo", allRates: null, convertSeq: 0, histSeq: 0 };

// ---------- storage (per-browser convenience only) ----------
const store = {
  get(key, fallback) {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* ignore */ }
  },
};

const source = () => document.querySelector('input[name="source"]:checked').value;

// Two back ends with the same answers:
//  - server.py's live /api (local run), or
//  - pre-built JSON in data/ (GitHub Pages, refreshed by a scheduled Action).
let staticData = null; // contents of data/latest.json when in static mode

async function getJson(url) {
  const res = await fetch(url, { cache: "no-cache" });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// Third back end: inside the Android app (window.ExchangeorNative), live.js
// fetches Yahoo/Google directly through the app's native HTTP bridge.
let mode = "server"; // "server" | "static" | "native"
let currencyList = null;

async function api(path, params) {
  if (mode === "native") return nativeApi(path, params);
  if (staticData) return staticApi(path, params);
  return getJson(`/api/${path}?${new URLSearchParams(params)}`);
}

async function nativeApi(path, p) {
  if (path === "currencies") return currencyList;
  const known = (c) => {
    if (!(c in state.names)) throw new Error(`Unknown currency: ${c}`);
    return c;
  };
  const src = p.source || "yahoo";
  if (path === "convert") {
    const from = known(p.from), to = known(p.to);
    const info = await Live.getRate(from, to, src);
    return { from, to, amount: p.amount, result: p.amount * info.rate, inverse: 1 / info.rate,
      source: src, ...info };
  }
  if (path === "rates") return Live.allRates(known(p.base), src, currencyList.map((c) => c.code));
  if (path === "history") return Live.getHistory(known(p.from), known(p.to), p.range);
  throw new Error(`unknown path ${path}`);
}

async function detectMode() {
  if (window.ExchangeorNative && typeof Live !== "undefined") {
    mode = "native";
    currencyList = await getJson("currencies.json");
    return;
  }
  try {
    staticData = await getJson("data/latest.json");
    mode = "static";
  } catch {
    staticData = null; // no pre-built data: use the live server
  }
}

function usdRates(src) {
  const s = staticData.sources[src];
  if (!s) throw new Error(`No data for source ${src}`);
  return { ...s.rates, USD: 1 };
}

const histCache = {};
async function usdHistory(code) {
  if (code === "USD") return null;
  if (!histCache[code]) {
    histCache[code] = getJson(`data/history/${code}.json`).catch((e) => {
      delete histCache[code];
      throw new Error(`no history for ${code} (${e.message})`);
    });
  }
  return histCache[code];
}

const RANGE_SECONDS = { "1mo": 31, "3mo": 92, "6mo": 183 };

function pickRange(hist, range) {
  const key = RANGE_SECONDS[range] ? "1y" : range;
  const pts = hist[key];
  if (!pts) throw new Error(`no ${range} history`);
  if (!RANGE_SECONDS[range]) return pts;
  const cutoff = pts[pts.length - 1][0] - RANGE_SECONDS[range] * 86400;
  return pts.filter((p) => p[0] >= cutoff);
}

async function staticApi(path, p) {
  const name = (c) => {
    if (!(c in state.names)) throw new Error(`Unknown currency: ${c}`);
    return c;
  };
  if (path === "currencies") return staticData.currencies;

  if (path === "convert") {
    const from = name(p.from), to = name(p.to), src = p.source || "yahoo";
    const r = usdRates(src), times = staticData.sources[src].times;
    const label = src === "google" ? "Google" : "Yahoo";
    if (!(from in r)) throw new Error(`${label} has no quote for ${from}`);
    if (!(to in r)) throw new Error(`${label} has no quote for ${to}`);
    const rate = r[to] / r[from];
    const ts = [times[from], times[to]].filter(Boolean);
    return {
      from, to, amount: p.amount, result: p.amount * rate, rate, inverse: 1 / rate, source: src,
      method: from === to ? "identity" : from === "USD" || to === "USD" ? "direct" : "via USD",
      time: ts.length ? Math.min(...ts) : staticData.generated,
    };
  }

  if (path === "rates") {
    const src = p.source || "yahoo", r = usdRates(src), base = name(p.base);
    if (!(base in r)) throw new Error(`No quote for ${base}`);
    const rates = {};
    for (const c in r) rates[c] = r[c] / r[base];
    return { base, source: src, rates, unavailable: staticData.sources[src].unavailable,
      time: staticData.generated };
  }

  if (path === "history") {
    const from = name(p.from), to = name(p.to);
    const [hb, hq] = await Promise.all([usdHistory(from), usdHistory(to)]);
    const sb = hb && pickRange(hb, p.range), sq = hq && pickRange(hq, p.range);
    // Match the two series by time bucket (30 min intraday, else one day).
    const bucket = p.range === "5d" ? 1800 : 86400;
    const index = (s) => s && new Map(s.map(([t, v]) => [Math.floor(t / bucket), [t, v]]));
    const ib = index(sb), iq = index(sq);
    const keys = [...(iq || ib).keys()].filter((k) => !ib || !iq || ib.has(k));
    const points = keys.sort((a, b) => a - b).map((k) => {
      const b = ib ? ib.get(k)[1] : 1, [t, q] = iq ? iq.get(k) : [ib.get(k)[0], 1];
      return [t, q / b];
    });
    return { base: from, quote: to, range: p.range, points };
  }
  throw new Error(`unknown path ${path}`);
}

// ---------- formatting ----------
function fmt(n, ccy) {
  if (!isFinite(n)) return "–";
  const abs = Math.abs(n);
  const digits = abs === 0 ? 2 : abs >= 1 ? 2 : Math.min(10, 2 - Math.floor(Math.log10(abs)) + 2);
  const num = n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: digits });
  return ccy ? `${num} ${ccy}` : num;
}
function fmtRate(n) {
  if (!isFinite(n)) return "–";
  return n.toLocaleString(undefined, { maximumSignificantDigits: 7 });
}
function fmtTime(ts) {
  return ts ? new Date(ts * 1000).toLocaleString() : "";
}

// ---------- converter ----------
async function convert() {
  const seq = ++state.convertSeq;
  const from = els.from.value, to = els.to.value;
  const amount = parseFloat(els.amount.value);
  els.error.hidden = true;
  if (!isFinite(amount)) {
    els.main.textContent = "–";
    els.sub.textContent = "Enter an amount";
    return;
  }
  els.sub.textContent = "Fetching rate…";
  try {
    const d = await api("convert", { from, to, amount, source: source() });
    if (seq !== state.convertSeq) return;
    els.main.textContent = `${fmt(amount, from)} = ${fmt(d.result, to)}`;
    const parts = [
      `1 ${from} = ${fmtRate(d.rate)} ${to}`,
      `1 ${to} = ${fmtRate(d.inverse)} ${from}`,
      `${d.source === "google" ? "Google Finance" : "Yahoo Finance"}${d.method === "via USD" ? " (via USD)" : ""}`,
    ];
    if (d.time) parts.push(`as of ${fmtTime(d.time)}`);
    els.sub.textContent = parts.join(" · ");
  } catch (err) {
    if (seq !== state.convertSeq) return;
    els.main.textContent = "–";
    els.sub.textContent = "";
    els.error.textContent = `Couldn't get ${from}/${to}: ${err.message}`;
    els.error.hidden = false;
  }
}

// ---------- history chart ----------
async function loadHistory() {
  const seq = ++state.histSeq;
  const from = els.from.value, to = els.to.value;
  els.chartTitle.textContent = `${from} → ${to} history`;
  if (from === to) {
    els.chart.innerHTML = '<p class="muted">Pick two different currencies.</p>';
    return;
  }
  els.chart.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const d = await api("history", { from, to, range: state.range });
    if (seq !== state.histSeq) return;
    drawChart(d.points, to);
  } catch (err) {
    if (seq !== state.histSeq) return;
    els.chart.innerHTML = `<p class="muted">No history available: ${escapeHtml(err.message)}</p>`;
  }
}

function drawChart(points, quote) {
  state.lastChart = [points, quote];
  if (!points || points.length < 2) {
    els.chart.innerHTML = '<p class="muted">Not enough data for this range.</p>';
    return;
  }
  const W = Math.max(els.chart.clientWidth, 280), H = 240, padL = 8, padR = 64, padT = 10, padB = 24;
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const x0 = xs[0], x1 = xs[xs.length - 1];
  let lo = Math.min(...ys), hi = Math.max(...ys);
  if (lo === hi) { lo *= 0.999; hi *= 1.001; }
  const sx = (t) => padL + ((t - x0) / (x1 - x0 || 1)) * (W - padL - padR);
  const sy = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);

  const line = points.map((p, i) => `${i ? "L" : "M"}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join("");
  const area = `${line}L${sx(x1).toFixed(1)},${H - padB}L${sx(x0).toFixed(1)},${H - padB}Z`;

  const ticks = [0, 0.5, 1].map((f) => lo + f * (hi - lo));
  const grid = ticks.map((v) =>
    `<line class="grid" x1="${padL}" x2="${W - padR}" y1="${sy(v)}" y2="${sy(v)}"/>` +
    `<text class="axis" x="${W - padR + 6}" y="${sy(v) + 4}">${fmtRate(v)}</text>`).join("");
  const dateOpts = state.range === "5d" ? { month: "short", day: "numeric", hour: "2-digit" }
    : { year: "numeric", month: "short", day: "numeric" };
  const dl = (t) => new Date(t * 1000).toLocaleDateString(undefined, dateOpts);
  const xLabels =
    `<text class="axis" x="${padL}" y="${H - 6}">${dl(x0)}</text>` +
    `<text class="axis" x="${W - padR}" y="${H - 6}" text-anchor="end">${dl(x1)}</text>`;

  const first = ys[0], last = ys[ys.length - 1];
  const change = last - first, pct = (change / first) * 100;
  const cls = change >= 0 ? "up" : "down";

  els.chart.innerHTML = `
    <div class="chart-stats">
      <span>Last <b>${fmtRate(last)} ${quote}</b></span>
      <span>Change <b class="${cls}">${change >= 0 ? "+" : ""}${fmtRate(change)} (${pct.toFixed(2)}%)</b></span>
      <span>Low <b>${fmtRate(Math.min(...ys))}</b></span>
      <span>High <b>${fmtRate(Math.max(...ys))}</b></span>
    </div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Exchange rate history">
      ${grid}
      <path class="area" d="${area}"/>
      <path class="line" d="${line}" vector-effect="non-scaling-stroke"/>
      ${xLabels}
      <line class="hover-line" y1="${padT}" y2="${H - padB}" visibility="hidden"/>
      <circle class="hover-dot" r="4" visibility="hidden"/>
    </svg>
    <div class="tooltip" hidden></div>`;

  const svg = els.chart.querySelector("svg");
  const hl = svg.querySelector(".hover-line"), dot = svg.querySelector(".hover-dot");
  const tip = els.chart.querySelector(".tooltip");
  svg.addEventListener("pointermove", (e) => {
    const r = svg.getBoundingClientRect();
    const vx = ((e.clientX - r.left) / r.width) * W;
    const t = x0 + ((vx - padL) / (W - padL - padR)) * (x1 - x0);
    let best = 0;
    for (let i = 1; i < xs.length; i++) if (Math.abs(xs[i] - t) < Math.abs(xs[best] - t)) best = i;
    const px = sx(xs[best]), py = sy(ys[best]);
    hl.setAttribute("x1", px); hl.setAttribute("x2", px); hl.setAttribute("visibility", "visible");
    dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.setAttribute("visibility", "visible");
    tip.hidden = false;
    tip.textContent = `${dl(xs[best])}: ${fmtRate(ys[best])}`;
    const left = (px / W) * r.width;
    tip.style.left = `${Math.min(Math.max(left - tip.offsetWidth / 2, 0), r.width - tip.offsetWidth)}px`;
    tip.style.top = `${(py / H) * r.height + svg.offsetTop - 34}px`;
  });
  svg.addEventListener("pointerleave", () => {
    hl.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); tip.hidden = true;
  });
}

// ---------- all-currencies table ----------
async function loadAll() {
  const base = els.from.value;
  els.loadAll.disabled = true;
  els.loadAll.textContent = staticData ? "Loading…" : "Loading every currency… (first load can take ~20s)";
  els.tableNote.textContent = "";
  try {
    state.allRates = await api("rates", { base, source: source() });
    renderTable();
    els.loadAll.textContent = "Refresh all rates";
  } catch (err) {
    els.tableNote.textContent = `Couldn't load rates: ${err.message}`;
    els.loadAll.textContent = "Load rates for every currency";
  } finally {
    els.loadAll.disabled = false;
  }
}

function renderTable() {
  const d = state.allRates;
  if (!d) return;
  // Rebase locally if the "from" currency changed since the fetch.
  const base = els.from.value;
  const factor = d.rates[base];
  const amount = parseFloat(els.amount.value) || 0;
  const q = els.filter.value.trim().toLowerCase();
  els.tableTitle.textContent = `All currencies vs ${base}`;

  const rows = Object.keys(d.rates)
    .filter((c) => c !== base)
    .filter((c) => !q || c.toLowerCase().includes(q) || (state.names[c] || "").toLowerCase().includes(q))
    .map((c) => {
      const rate = factor ? d.rates[c] / factor : NaN;
      return `<tr data-code="${c}"><td><b>${c}</b></td><td>${escapeHtml(state.names[c] || "")}</td>` +
        `<td class="num">${fmtRate(rate)}</td><td class="num">${fmt(rate * amount)}</td></tr>`;
    });
  els.tbody.innerHTML = rows.join("") || '<tr><td colspan="4" class="muted">No match</td></tr>';
  els.table.hidden = false;

  const src = d.source === "google" ? "Google Finance" : "Yahoo Finance";
  const missing = d.unavailable.length ? ` Not quoted by ${src}: ${d.unavailable.join(", ")}.` : "";
  els.tableNote.textContent = `${src}, fetched ${fmtTime(d.time)}. Click a row to convert to it.${missing}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------- wiring ----------
function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function onPairChange() {
  store.set("from", els.from.value);
  store.set("to", els.to.value);
  convert();
  loadHistory();
  renderTable();
}

async function init() {
  await detectMode();
  if (mode === "native") {
    $("#mode-note").textContent = "Live quotes, fetched directly from the selected source.";
    $("#footer").hidden = true;
  } else if (staticData) {
    $("#mode-note").textContent =
      `Rates are snapshots refreshed about every hour (last update ${fmtTime(staticData.generated)}).`;
    els.loadAll.textContent = "Show rates for every currency";
  }
  const list = await api("currencies", {});
  const opts = list.map((c) => `<option value="${c.code}">${c.code} — ${escapeHtml(c.name)}</option>`).join("");
  els.from.innerHTML = opts;
  els.to.innerHTML = opts;
  list.forEach((c) => { state.names[c.code] = c.name; });

  const has = (c) => c in state.names;
  const from = store.get("from", "USD"), to = store.get("to", "EUR");
  els.from.value = has(from) ? from : "USD";
  els.to.value = has(to) ? to : "EUR";
  els.amount.value = store.get("amount", "1");
  const src = store.get("source", "yahoo");
  const radio = document.querySelector(`input[name="source"][value="${src}"]`);
  if (radio) radio.checked = true;

  CurrencyPicker.attach(els.from, { label: "From currency" });
  CurrencyPicker.attach(els.to, { label: "To currency" });

  els.from.addEventListener("change", onPairChange);
  els.to.addEventListener("change", onPairChange);
  els.amount.addEventListener("input", debounce(() => {
    store.set("amount", els.amount.value);
    convert();
    renderTable();
  }, 250));
  els.swap.addEventListener("click", () => {
    [els.from.value, els.to.value] = [els.to.value, els.from.value];
    onPairChange();
  });
  document.querySelectorAll('input[name="source"]').forEach((r) =>
    r.addEventListener("change", () => {
      store.set("source", source());
      state.allRates = null;
      els.table.hidden = true;
      els.tableNote.textContent = "";
      els.loadAll.textContent = "Load rates for every currency";
      convert();
    }));
  els.ranges.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-range]");
    if (!b) return;
    state.range = b.dataset.range;
    els.ranges.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    loadHistory();
  });
  els.loadAll.addEventListener("click", loadAll);
  els.filter.addEventListener("input", renderTable);
  els.tbody.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-code]");
    if (!tr) return;
    els.to.value = tr.dataset.code;
    onPairChange();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  window.addEventListener("resize", debounce(() => {
    if (state.lastChart) drawChart(...state.lastChart);
  }, 150));

  convert();
  loadHistory();
  setInterval(convert, 60_000); // keep the quote fresh
}

init().catch((err) => {
  els.error.textContent = `Failed to start: ${err.message}`;
  els.error.hidden = false;
});
