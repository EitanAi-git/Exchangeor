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

async function api(path, params) {
  const res = await fetch(`/api/${path}?${new URLSearchParams(params)}`);
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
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
  els.loadAll.textContent = "Loading every currency… (first load can take ~20s)";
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
