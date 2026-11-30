"use strict";
// Searchable currency picker that enhances a native <select>.
//
// The <select> stays in the page (hidden) as the source of truth, so code can
// keep reading/setting select.value and listening for "change". The picker
// shows a dropdown on wide screens and a full-screen sheet on phones, with
// search over code and name (accent-insensitive), recent picks, keyboard
// navigation and the ARIA combobox/listbox pattern.

const CurrencyPicker = (() => {
  const MOBILE = window.matchMedia("(max-width: 640px)");
  const RECENT_KEY = "recentCurrencies";
  const RECENT_MAX = 5;
  let uid = 0;
  let openPicker = null;

  // ---------- helpers ----------
  const fold = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // Flag from the currency code's country prefix (USD -> US). Codes that are
  // not tied to one country (X.., precious metals) get a globe.
  const FLAG_OVERRIDES = { ANG: "CW", XCG: "CW", EUR: "EU" };
  function flag(code) {
    const cc = FLAG_OVERRIDES[code] || (code[0] === "X" ? null : code.slice(0, 2));
    if (!cc) return "🌐";
    return String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
  }

  function recents() {
    try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; }
  }
  function pushRecent(code) {
    const list = [code, ...recents().filter((c) => c !== code)].slice(0, RECENT_MAX);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* ignore */ }
  }

  // Rank: exact code, code prefix, name word prefix, code contains, name contains.
  function score(item, q) {
    if (!q) return 0;
    const code = item.code.toLowerCase();
    if (code === q) return 1;
    if (code.startsWith(q)) return 2;
    if (item.words.some((w) => w.startsWith(q))) return 3;
    if (code.includes(q)) return 4;
    if (item.folded.includes(q)) return 5;
    return -1;
  }

  function highlight(text, q) {
    if (!q) return esc(text);
    const i = fold(text).indexOf(q);
    if (i < 0) return esc(text);
    // Map the match in the folded text back to the original characters
    // (folding "ó" gives "o", so walk the text one character at a time).
    let start = 0, n = 0;
    for (const ch of text) {
      if (n === i) break;
      n += fold(ch).length; start += ch.length;
    }
    let end = start, m = 0;
    for (const ch of text.slice(start)) {
      if (m >= q.length) break;
      m += fold(ch).length; end += ch.length;
    }
    return `${esc(text.slice(0, start))}<mark>${esc(text.slice(start, end))}</mark>${esc(text.slice(end))}`;
  }

  // ---------- component ----------
  class Picker {
    constructor(select, { label }) {
      this.select = select;
      this.label = label;
      this.id = `cp${++uid}`;
      this.active = -1;
      this.visible = [];
      this.historyPushed = false;

      select.hidden = true;
      select.tabIndex = -1;

      this.trigger = document.createElement("button");
      this.trigger.type = "button";
      this.trigger.className = "cp-trigger";
      this.trigger.setAttribute("aria-haspopup", "listbox");
      this.trigger.setAttribute("aria-expanded", "false");
      const fieldLabel = document.querySelector(`label[for="${select.id}"]`);
      if (fieldLabel) {
        fieldLabel.id = fieldLabel.id || `${this.id}-label`;
        fieldLabel.htmlFor = "";
        fieldLabel.addEventListener("click", () => this.trigger.focus());
        this.trigger.setAttribute("aria-labelledby", `${fieldLabel.id} ${this.id}-value`);
      }
      select.after(this.trigger);

      this.panel = document.createElement("div");
      this.panel.className = "cp-panel";
      this.panel.hidden = true;
      this.panel.innerHTML = `
        <div class="cp-head">
          <span class="cp-title">${esc(label)}</span>
          <button type="button" class="cp-close" aria-label="Close">✕</button>
        </div>
        <div class="cp-search">
          <input type="search" role="combobox" autocomplete="off" autocapitalize="off"
            spellcheck="false" enterkeyhint="done" placeholder="Search currency or code"
            aria-label="Search ${esc(label.toLowerCase())}" aria-autocomplete="list"
            aria-expanded="true" aria-controls="${this.id}-list">
        </div>
        <ul class="cp-list" id="${this.id}-list" role="listbox" aria-label="${esc(label)}"></ul>`;
      document.body.append(this.panel);
      this.input = this.panel.querySelector("input");
      this.list = this.panel.querySelector(".cp-list");

      // Keep the trigger in sync when code sets select.value directly.
      const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
      const self = this;
      Object.defineProperty(select, "value", {
        configurable: true,
        get() { return desc.get.call(this); },
        set(v) { desc.set.call(this, v); self.renderTrigger(); },
      });

      this.trigger.addEventListener("click", () => (this.isOpen() ? this.close() : this.open()));
      this.trigger.addEventListener("keydown", (e) => this.onTriggerKey(e));
      this.panel.querySelector(".cp-close").addEventListener("click", () => this.close(true));
      this.input.addEventListener("input", () => this.filter());
      this.input.addEventListener("keydown", (e) => this.onKey(e));
      // pointerdown + preventDefault keeps focus (and the phone keyboard) put.
      this.list.addEventListener("pointerdown", (e) => {
        if (e.target.closest(".cp-option") && e.pointerType === "mouse") e.preventDefault();
      });
      this.list.addEventListener("click", (e) => {
        const li = e.target.closest(".cp-option");
        if (li) this.choose(li.dataset.code);
      });
      this.list.addEventListener("pointermove", (e) => {
        const li = e.target.closest(".cp-option");
        if (li && e.pointerType === "mouse") this.setActive(Number(li.dataset.index), false);
      });

      this.renderTrigger();
    }

    items() {
      // Built from the select's options each time it opens (options may be
      // filled after the picker is created).
      return [...this.select.options].map((o) => {
        const code = o.value;
        const name = o.textContent.replace(/^[A-Z]{3}\s*[—-]\s*/, "");
        return { code, name, folded: fold(name), words: fold(name).split(/[\s/()-]+/) };
      });
    }

    renderTrigger() {
      const opt = this.select.selectedOptions[0];
      if (!opt) {
        this.trigger.innerHTML = `<span class="cp-value" id="${this.id}-value">Choose…</span>`;
        return;
      }
      const name = opt.textContent.replace(/^[A-Z]{3}\s*[—-]\s*/, "");
      this.trigger.innerHTML = `
        <span class="cp-flag" aria-hidden="true">${flag(opt.value)}</span>
        <span class="cp-value" id="${this.id}-value"><b>${esc(opt.value)}</b>
          <span class="cp-name">${esc(name)}</span></span>
        <span class="cp-chevron" aria-hidden="true">▾</span>`;
      this.trigger.title = `${opt.value} — ${name}`;
    }

    isOpen() { return !this.panel.hidden; }

    open(initialQuery = "") {
      if (openPicker && openPicker !== this) openPicker.close();
      openPicker = this;
      this.all = this.items();
      this.sheet = MOBILE.matches;
      this.panel.classList.toggle("cp-sheet", this.sheet);
      this.panel.hidden = false;
      this.trigger.setAttribute("aria-expanded", "true");
      document.documentElement.classList.toggle("cp-lock", this.sheet);
      if (this.sheet) {
        // Let the phone/browser back button close the sheet.
        history.pushState({ cpOpen: this.id }, "");
        this.historyPushed = true;
      } else {
        this.position();
      }
      this.input.value = initialQuery;
      this.filter(true);
      this.input.focus({ preventScroll: true });
      document.addEventListener("pointerdown", this.onOutside, true);
      window.addEventListener("popstate", this.onPop);
      window.addEventListener("resize", this.onResize);
      window.addEventListener("scroll", this.onScroll, true);
    }

    close(focusTrigger = true, fromPop = false) {
      if (!this.isOpen()) return;
      this.panel.hidden = true;
      this.trigger.setAttribute("aria-expanded", "false");
      document.documentElement.classList.remove("cp-lock");
      document.removeEventListener("pointerdown", this.onOutside, true);
      window.removeEventListener("popstate", this.onPop);
      window.removeEventListener("resize", this.onResize);
      window.removeEventListener("scroll", this.onScroll, true);
      if (this.historyPushed && !fromPop) history.back();
      this.historyPushed = false;
      if (openPicker === this) openPicker = null;
      if (focusTrigger) this.trigger.focus({ preventScroll: true });
    }

    onOutside = (e) => {
      if (!this.panel.contains(e.target) && !this.trigger.contains(e.target)) this.close(false);
    };
    onPop = () => this.close(true, true);
    onResize = () => {
      if (MOBILE.matches !== this.sheet) this.close(false);
      else if (!this.sheet) this.position();
    };
    onScroll = (e) => { if (!this.sheet && !this.panel.contains(e.target)) this.position(); };

    position() {
      const r = this.trigger.getBoundingClientRect();
      const width = Math.max(r.width, 300);
      const left = Math.min(Math.max(8, r.left), window.innerWidth - width - 8);
      const below = window.innerHeight - r.bottom - 12;
      const above = r.top - 12;
      const up = below < 260 && above > below;
      const maxH = Math.min(420, up ? above : below);
      Object.assign(this.panel.style, {
        left: `${left}px`, width: `${width}px`, maxHeight: `${maxH}px`,
        top: up ? "" : `${r.bottom + 6}px`,
        bottom: up ? `${window.innerHeight - r.top + 6}px` : "",
      });
    }

    filter(scrollToSelected = false) {
      const q = fold(this.input.value.trim());
      const current = this.select.value;
      let html = "";
      if (!q) {
        const byCode = new Map(this.all.map((it) => [it.code, it]));
        const rec = recents().filter((c) => byCode.has(c));
        const recentItems = rec.map((c) => byCode.get(c));
        this.visible = [...recentItems, ...this.all];
        if (recentItems.length) {
          html += `<li class="cp-group" role="presentation">Recent</li>`;
          html += recentItems.map((it, i) => this.optionHtml(it, i, "", current)).join("");
          html += `<li class="cp-group" role="presentation">All currencies</li>`;
        }
        html += this.all.map((it, i) => this.optionHtml(it, i + recentItems.length, "", current)).join("");
      } else {
        this.visible = this.all
          .map((it) => [score(it, q), it])
          .filter(([s]) => s > 0)
          .sort((a, b) => a[0] - b[0] || a[1].code.localeCompare(b[1].code))
          .map(([, it]) => it);
        html = this.visible.map((it, i) => this.optionHtml(it, i, q, current)).join("") ||
          `<li class="cp-empty" role="presentation">No currency matches “${esc(this.input.value.trim())}”</li>`;
      }
      this.list.innerHTML = html;
      let idx = q ? 0 : this.visible.findIndex((it) => it.code === current);
      if (!this.visible.length) idx = -1;
      this.setActive(idx, true, scrollToSelected ? "center" : "nearest");
      if (!q && !scrollToSelected) this.list.scrollTop = 0;
    }

    optionHtml(it, index, q, current) {
      const sel = it.code === current;
      return `<li class="cp-option" role="option" id="${this.id}-o${index}" data-index="${index}"
        data-code="${it.code}" aria-selected="${sel}">
        <span class="cp-flag" aria-hidden="true">${flag(it.code)}</span>
        <span class="cp-code">${highlight(it.code, q)}</span>
        <span class="cp-oname">${highlight(it.name, q)}</span>
        ${sel ? '<span class="cp-check" aria-hidden="true">✓</span>' : ""}
      </li>`;
    }

    setActive(i, scroll = true, block = "nearest") {
      const prev = this.list.querySelector(".cp-active");
      if (prev) prev.classList.remove("cp-active");
      this.active = i;
      const li = i >= 0 ? this.list.querySelector(`[data-index="${i}"]`) : null;
      if (!li) { this.input.removeAttribute("aria-activedescendant"); return; }
      li.classList.add("cp-active");
      this.input.setAttribute("aria-activedescendant", li.id);
      if (scroll) li.scrollIntoView({ block });
    }

    choose(code) {
      const changed = code !== this.select.value;
      pushRecent(code);
      this.select.value = code;
      this.close(true);
      if (changed) this.select.dispatchEvent(new Event("change", { bubbles: true }));
    }

    onKey(e) {
      const n = this.visible.length;
      const page = Math.max(1, Math.floor(this.list.clientHeight / 48));
      const move = (i) => { e.preventDefault(); if (n) this.setActive(Math.max(0, Math.min(n - 1, i))); };
      switch (e.key) {
        case "ArrowDown": return move(this.active + 1);
        case "ArrowUp": return move(this.active - 1);
        case "PageDown": return move(this.active + page);
        case "PageUp": return move(this.active - page);
        case "Home": if (e.ctrlKey || !this.input.value) move(0); return;
        case "End": if (e.ctrlKey || !this.input.value) move(n - 1); return;
        case "Enter":
          e.preventDefault();
          if (this.active >= 0 && this.visible[this.active]) this.choose(this.visible[this.active].code);
          return;
        case "Escape":
          e.preventDefault();
          if (this.input.value) { this.input.value = ""; this.filter(true); } else this.close(true);
          return;
        case "Tab":
          this.close(false);
          return;
      }
    }

    onTriggerKey(e) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        this.open();
      } else if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // Typing on the closed picker starts a search with that letter.
        e.preventDefault();
        this.open(e.key);
      }
    }
  }

  return { attach: (select, opts) => new Picker(select, opts), flag, fold, score };
})();
