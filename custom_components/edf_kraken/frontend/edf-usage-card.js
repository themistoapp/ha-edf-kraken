// EDF usage card, served by the EDF Energy (Kraken) integration.
// Daily peak and off-peak use from EDF's own half-hourly meter data, in kWh or £.
// It ends on the last day EDF has sent data for: nothing is estimated.

const PALETTE = [
  ["#2f7bff", "#6aa3ff"], ["#1f9d63", "#4cc9a0"], ["#e8742f", "#f4a36a"],
  ["#6f5cff", "#a99bff"], ["#d6457f", "#f78fb6"], ["#1a9f95", "#5fe0d4"], ["#c28a0c", "#f2b84a"],
];
const NAMED = { blue: 0, green: 1, orange: 2, purple: 3, pink: 4, teal: 5, yellow: 6 };
const KINDS = ["peak_energy", "off_peak_energy", "peak_cost", "off_peak_cost"];
const REFRESH = 10 * 60000;
const STORE_KEY = "edf-usage-card-unit";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function startOfDay(t, offset = 0) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d.getTime();
}

/** A palette name or any CSS colour; blue by default. */
function colourOf(name, dark) {
  if (name && !(name in NAMED)) return name;
  return PALETTE[NAMED[name] ?? 0][dark ? 1 : 0];
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

class EdfUsageCard extends HTMLElement {
  static getStubConfig() {
    return { days: 7 };
  }

  static getConfigElement() {
    return document.createElement("edf-usage-card-editor");
  }

  setConfig(config) {
    this._config = { days: 7, ...config };
    let saved;
    try { saved = localStorage.getItem(STORE_KEY); } catch { saved = null; }
    this._unit = saved || this._config.unit || "kwh";
    this._sel = undefined;
    this._render();
  }

  set hass(hass) {
    const first = !this._hass, dark = !!hass?.themes?.darkMode;
    this._hass = hass;
    // Statistics, not states, so only a theme change needs a redraw.
    if (first) this._load();
    else if (dark !== this._dark) this._render();
  }

  getCardSize() {
    return 6;
  }

  getGridOptions() {
    return { columns: 12, rows: 6, min_columns: 6, min_rows: 5 };
  }

  connectedCallback() {
    this._timer = setInterval(() => this._load(), REFRESH);
    this._ro = new ResizeObserver(() => {
      if (this.clientWidth !== this._width) this._render();
    });
    this._ro.observe(this);
    if (this._hass) this._load();
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    clearTimeout(this._retry);
    this._ro?.disconnect();
  }

  async _load() {
    if (!this._hass || this._loading) return;
    this._loading = true;
    try {
      const { meters } = await this._hass.callWS({ type: "edf_kraken/usage" });
      const meter = meters.find((m) => m.mpan === this._config.mpan) ?? meters[0];
      if (!meter) { this._error = "No EDF meter found."; return; }
      this._meter = meter;
      // Nothing from EDF yet (a new install, or the first import is still running).
      if (!meter.settled_to) { this._days = undefined; this._error = undefined; return; }
      const days = Math.min(Math.max(Math.round(Number(this._config.days)) || 7, 3), 31);
      const start = startOfDay(Date.parse(meter.settled_to) - 1, -(days - 1));
      const ids = KINDS.map((k) => `${meter.id}_${k}`);
      const stats = await this._hass.callWS({
        type: "recorder/statistics_during_period",
        start_time: new Date(start).toISOString(),
        statistic_ids: ids,
        period: "day",
        types: ["change"],
      });
      this._days = Array.from({ length: days }, (_, i) => startOfDay(start, i));
      this._data = {};
      for (const [id, rows] of Object.entries(stats ?? {})) {
        const byDay = {};
        for (const r of rows) {
          const t = typeof r.start === "number" ? r.start : Date.parse(r.start);
          byDay[startOfDay(t)] = (byDay[startOfDay(t)] ?? 0) + (r.change ?? 0);
        }
        this._data[id] = byDay;
      }
      this._error = undefined;
    } catch (err) {
      this._error = err?.message ?? String(err);
    } finally {
      this._loading = false;
      this._render();
    }
    // Just after a restart the integration may still be loading: look again soon.
    clearTimeout(this._retry);
    if (this._error || !this._meter?.settled_to) this._retry = setTimeout(() => this._load(), 60000);
  }

  _value(day, band) {
    const kind = this._unit === "gbp" ? `${band}_cost` : `${band}_energy`;
    return this._data?.[`${this._meter.id}_${kind}`]?.[day] ?? 0;
  }

  _fmt(v) {
    return this._unit === "gbp" ? `£${v.toFixed(2)}` : v.toFixed(v >= 10 ? 1 : 2);
  }

  /** Whether EDF's data covers the whole of the day starting at `day`. */
  _complete(day) {
    return Date.parse(this._meter.settled_to) >= startOfDay(day, 1);
  }

  _render() {
    if (!this._config) return;
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    const hass = this._hass, dark = !!hass?.themes?.darkMode;
    this._dark = dark;
    this._width = this.clientWidth;
    const title = esc(this._config.title ?? "Electricity use");
    const pill = `<div class="seg" role="group" aria-label="Unit">
      <button data-unit="kwh" aria-pressed="${this._unit === "kwh"}">kWh</button>
      <button data-unit="gbp" aria-pressed="${this._unit === "gbp"}">£</button></div>`;
    let body;
    if (this._error) body = `<div class="empty">${esc(this._error)}</div>`;
    else if (!this._meter) body = `<div class="empty">Loading…</div>`;
    else if (!this._days) body = `<div class="empty">EDF hasn't sent any meter data yet. It usually arrives a day or two late.</div>`;
    else body = this._body(dark);
    this.shadowRoot.innerHTML = `<style>${STYLES}</style>
      <ha-card class="${dark ? "dark" : ""}"><div class="inner">
        <header><h2>${title}</h2><div class="end">${pill}${this._config.logo ? `<img class="logo" src="${esc(this._config.logo)}" alt="">` : ""}</div></header>${body}
      </div></ha-card>`;
    for (const b of this.shadowRoot.querySelectorAll("[data-unit]")) {
      b.addEventListener("click", () => {
        this._unit = b.dataset.unit;
        try { localStorage.setItem(STORE_KEY, this._unit); } catch { /* private mode */ }
        this._render();
      });
    }
    for (const g of this.shadowRoot.querySelectorAll("[data-day]")) {
      g.addEventListener("click", () => { this._sel = Number(g.dataset.day); this._render(); });
    }
  }

  _body(dark) {
    const days = this._days, colour = colourOf(this._config.colour, dark);
    const full = days.filter((d) => this._complete(d));
    const sel = days.includes(this._sel) ? this._sel : full[full.length - 1] ?? days[days.length - 1];

    // Figures for the chosen day.
    const peak = this._value(sel, "peak"), off = this._value(sel, "off_peak"), all = peak + off;
    const label = new Date(sel).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
    const complete = this._complete(sel);
    const until = new Date(this._meter.settled_to).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    const small = this._unit === "kwh" ? "<small>kWh</small>" : "";
    const share = (v) => `${all > 0 ? Math.round((v / all) * 100) : 0}% of the day`;
    const figs = `<div class="stats">
        <div><div class="lab">${esc(label)}</div><div class="big">${esc(this._fmt(all))}${small}</div>
          <div class="note ${complete ? "good" : ""}">${complete ? "EDF meter data" : `Data to ${esc(until)}`}</div></div>
        <div><div class="lab">Off-peak</div><div class="big sm">${esc(this._fmt(off))}${small}</div>
          <div class="note">${share(off)}</div></div>
        <div><div class="lab">Peak</div><div class="big sm">${esc(this._fmt(peak))}${small}</div>
          <div class="note">${share(peak)}</div></div>
      </div>`;

    // Chart: one bar per day, off-peak below peak.
    const W = Math.max(this.clientWidth - 32, 240), H = 150, L = 34, B = 18, T = 6;
    const max = niceMax(Math.max(...days.map((d) => this._value(d, "peak") + this._value(d, "off_peak")), 0));
    const Y = (v) => T + (H - T - B) * (1 - v / max);
    const slot = (W - L) / days.length, barW = Math.min(slot * 0.6, 36);
    const parts = [];
    for (let i = 0; i <= 2; i++) {
      const v = (max / 2) * i, y = Y(v);
      parts.push(`<line class="grid ${i ? "dash" : ""}" x1="${L}" x2="${W}" y1="${y}" y2="${y}"/>`);
      const n = String(Number(v.toFixed(2)));
      parts.push(`<text class="ax" x="${L - 6}" y="${y + 3}" text-anchor="end">${this._unit === "gbp" ? "£" + n : n}</text>`);
    }
    days.forEach((d, di) => {
      const x = L + slot * di + (slot - barW) / 2;
      const offV = this._value(d, "off_peak"), peakV = this._value(d, "peak");
      const yOff = Y(offV), yTop = Y(offV + peakV), base = Y(0);
      parts.push(`<g data-day="${d}" class="day ${d === sel ? "sel" : ""}"><rect class="hit" x="${L + slot * di}" y="0" width="${slot}" height="${H}"/>`);
      if (offV > 0) parts.push(`<rect x="${x}" y="${yOff}" width="${barW}" height="${Math.max(base - yOff, 1)}" rx="1.5" fill="${esc(colour)}" fill-opacity=".45"/>`);
      if (peakV > 0) parts.push(`<rect x="${x}" y="${yTop}" width="${barW}" height="${Math.max(yOff - yTop, 1)}" rx="1.5" fill="${esc(colour)}"/>`);
      const lab = new Date(d).toLocaleDateString(undefined, days.length > 10 ? { day: "numeric" } : { weekday: "short" });
      parts.push(`<text class="ax ${d === sel ? "on" : ""}" x="${L + slot * (di + 0.5)}" y="${H - 4}" text-anchor="middle">${esc(lab)}</text></g>`);
    });
    const chart = `<div class="chart"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Daily use">${parts.join("")}</svg></div>`;
    const key = `<div class="key"><span><b class="k" style="background:${esc(colour)}"></b>Peak</span><span><b class="k light" style="background:${esc(colour)}"></b>Off-peak</span></div>`;
    return `${figs}${chart}${key}`;
  }
}

const STYLES = `
  :host { display: block; height: 100%; }
  ha-card {
    --surface: var(--ha-card-background, var(--card-background-color, #fff));
    --ink: var(--primary-text-color, #1b1b1f);
    --ink-2: var(--secondary-text-color, #5c5c66);
    --line: var(--divider-color, rgba(0,0,0,.12));
    --sunken: color-mix(in srgb, var(--ink) 9%, transparent);
    --good: #1f8a5b;
    --press: 0 1px 2px rgba(0,0,0,.28), 0 2px 6px rgba(0,0,0,.14);
    display: block; height: 100%; box-sizing: border-box; overflow: hidden; background: var(--surface); color: var(--ink);
    border-radius: var(--ha-card-border-radius, 12px);
    font-family: var(--paper-font-body1_-_font-family, system-ui, sans-serif);
    box-shadow: 0 14px 36px -4px rgba(20, 20, 40, .22), 0 3px 8px rgba(20, 20, 40, .12);
  }
  ha-card.dark { --sunken: color-mix(in srgb, var(--ink) 14%, transparent); --good: #4cc9a0; --press: 0 1px 2px rgba(0,0,0,.6), 0 2px 8px rgba(0,0,0,.4);
    box-shadow: 0 14px 36px -4px rgba(0,0,0,.65), 0 3px 8px rgba(0,0,0,.45); }
  .inner { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; height: 100%; box-sizing: border-box; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 24px; }
  h2 { margin: 0; font-size: 16px; line-height: 22px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .seg { flex: none; display: flex; padding: 3px; border-radius: 99px; background: var(--sunken); }
  .seg button { border: 0; background: none; padding: 5px 14px; border-radius: 99px; font: inherit; font-size: 13px; line-height: 18px; font-weight: 500; color: var(--ink-2); cursor: pointer; transition: background .2s ease, color .2s ease; }
  .seg button[aria-pressed="true"] { background: var(--ink); color: var(--surface); box-shadow: var(--press); }
  .lab { font-size: 10px; line-height: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: .06em; color: var(--ink-2); font-family: var(--code-font-family, ui-monospace, monospace); }
  .stats { display: flex; gap: 8px; }
  .stats > div { flex: 1; min-width: 0; }
  .stats > div:first-child { flex: 1.3; }
  .big { font-size: 26px; line-height: 30px; font-weight: 600; letter-spacing: -.04em; margin-top: 2px; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .big.sm { font-size: 20px; line-height: 30px; }
  .big small { font-size: 12px; font-weight: 500; letter-spacing: 0; color: var(--ink-2); margin-left: 3px; }
  .note { font-size: 12px; line-height: 16px; color: var(--ink-2); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .note.good { color: var(--good); }
  .end { display: flex; align-items: center; gap: 10px; flex: none; }
  .logo { height: 28px; width: auto; max-width: 72px; object-fit: contain; display: block; }
  .chart svg { display: block; overflow: visible; }
  .grid { stroke: var(--line); stroke-width: 1; }
  .grid.dash { stroke-dasharray: 2 4; }
  .ax { fill: var(--ink-2); opacity: .8; font: 500 10px var(--code-font-family, ui-monospace, monospace); }
  .ax.on { fill: var(--ink); opacity: 1; font-weight: 700; }
  .day { cursor: pointer; }
  .hit { fill: transparent; }
  .day.sel .hit { fill: var(--sunken); }
  .key { display: flex; gap: 12px; justify-content: center; font: 500 11px/14px var(--code-font-family, ui-monospace, monospace); color: var(--ink-2); }
  .key span { display: inline-flex; align-items: center; gap: 5px; }
  .k { display: inline-block; width: 10px; height: 10px; border-radius: 2px; background: var(--ink-2); }
  .k.light { opacity: .45; }
  .empty { padding: 24px 8px; text-align: center; color: var(--ink-2); font-size: 13px; line-height: 18px; }
  @media (prefers-reduced-motion: reduce) { .seg button { transition: none; } }
`;

const BASIC_SCHEMA = [
  { name: "title", selector: { text: {} } },
  {
    type: "grid", name: "", schema: [
      { name: "days", selector: { number: { min: 3, max: 31, mode: "box" } } },
      { name: "unit", selector: { select: { mode: "dropdown", options: [{ value: "kwh", label: "kWh" }, { value: "gbp", label: "£" }] } } },
      { name: "colour", selector: { select: { mode: "dropdown", custom_value: true, options: Object.keys(NAMED).map((n) => ({ value: n, label: n[0].toUpperCase() + n.slice(1) })) } } },
    ],
  },
  { name: "logo", selector: { text: {} } },
];
const LABELS = { title: "Title", days: "Days shown", unit: "Start in", colour: "Colour", logo: "Logo image URL (e.g. /local/edf.svg)" };

/** Visual editor. */
class EdfUsageCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...config };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._form) this._form.hass = hass;
  }

  _changed(config) {
    // Options from before 0.3.0, when the card also drew circuits and devices.
    for (const old of ["series", "figures", "day"]) delete config[old];
    this._config = config;
    this.dispatchEvent(new CustomEvent("config-changed", { detail: { config }, bubbles: true, composed: true }));
    this._render();
  }

  _render() {
    if (!this._config) return;
    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.computeLabel = (s) => LABELS[s.name] ?? s.name;
      this._form.addEventListener("value-changed", (e) => this._changed({ ...this._config, ...e.detail.value }));
      this.appendChild(this._form);
    }
    this._form.hass = this._hass;
    this._form.schema = BASIC_SCHEMA;
    this._form.data = this._config;
  }
}

if (!customElements.get("edf-usage-card-editor")) customElements.define("edf-usage-card-editor", EdfUsageCardEditor);
if (!customElements.get("edf-usage-card")) {
  customElements.define("edf-usage-card", EdfUsageCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "edf-usage-card",
    name: "EDF usage",
    description: "Daily peak and off-peak use from EDF's meter data, in kWh or £.",
    preview: false,
  });
}
