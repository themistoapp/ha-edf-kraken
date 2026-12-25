// EDF usage card, served by the EDF Energy (Kraken) integration.
// Daily peak and off-peak use from EDF's own half-hourly meter data, in kWh or £.
// It ends on the last day EDF has sent data for: nothing is estimated.

// Bright enough for the card's dark background.
const PALETTE = ["#6aa3ff", "#4cc9a0", "#ff8a3d", "#a99bff", "#f78fb6", "#5fe0d4", "#f2b84a"];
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

const OPEN_MS = 10000;
const DAY = 86400000;
const MARK = {
  up: '<svg class="mark up" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  down: '<svg class="mark down" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
};

/** A palette name or any CSS colour; the NSP cards' orange by default. */
function colourOf(name) {
  if (name && !(name in NAMED)) return name;
  return PALETTE[NAMED[name] ?? NAMED.orange];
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
    const first = !this._hass;
    this._hass = hass;
    // Statistics, not states, so state changes don't need a redraw.
    if (first) this._load();
  }

  getCardSize() {
    return 6;
  }

  getGridOptions() {
    return { columns: 12, rows: "auto", min_columns: 6, min_rows: 6 };
  }

  connectedCallback() {
    this._timer = setInterval(() => this._load(), REFRESH);
    this._ro = new ResizeObserver(() => {
      if (this.clientWidth !== this._width || this.clientHeight !== this._height) this._render();
    });
    this._ro.observe(this);
    if (this._hass) this._load();
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    clearTimeout(this._retry);
    this._ro?.disconnect();
    this._show(false);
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
    this._width = this.clientWidth;
    this._height = this.clientHeight;
    this._chart = 138;
    this._draw();
    // A card set to fewer rows than it needs gets a shorter chart.
    const inner = this.shadowRoot.querySelector(".inner"), over = inner.scrollHeight - inner.clientHeight;
    if (over > 0 && this._days) { this._chart = Math.max(138 - over, 84); this._draw(); }
  }

  _draw() {
    const title = esc(this._config.title ?? "Electricity use");
    const pill = `<div class="seg" role="group" aria-label="Unit">
      <button data-unit="kwh" aria-pressed="${this._unit === "kwh"}">kWh</button>
      <button data-unit="gbp" aria-pressed="${this._unit === "gbp"}">£</button></div>`;
    let body;
    if (this._error) body = `<div class="empty">${esc(this._error)}</div>`;
    else if (!this._meter) body = `<div class="empty">Loading…</div>`;
    else if (!this._days) body = `<div class="empty">EDF hasn't sent any meter data yet. It usually arrives a day or two late.</div>`;
    else body = this._body();
    this.shadowRoot.innerHTML = `<style>${STYLES}</style>
      <ha-card><div class="ttl"><b>${title}</b><span>${this._meter && !this._error ? this._status() : ""}${this._config.logo ? `<img class="logo" src="${esc(this._config.logo)}" alt="">` : ""}</span></div>${this._panel()}<div class="inner">
        ${body}</div>${this._days ? `<div class="ft">${pill}${this._key}</div>` : ""}</ha-card>`;
    const st = this.shadowRoot.querySelector(".st");
    if (st) {
      st.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") { this._mouse = true; this._show(true, true); } });
      st.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") { this._mouse = false; this._show(false); } });
      st.addEventListener("click", () => { if (!this._mouse) this._show(!this._open); });
      st.addEventListener("keydown", (e) => { if (e.key === "Escape") this._show(false); });
    }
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

  /** Today 06:40, Yesterday 18:10, 20 Dec 07:05. */
  _when(t) {
    const day = startOfDay(t), today = startOfDay(Date.now());
    const name = day === today ? "Today" : day === startOfDay(today, -1) ? "Yesterday" : new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" });
    return `${name} ${new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`;
  }

  /** When new data arrived, or how far it reaches until some has. */
  _status() {
    const m = this._meter, at = Date.parse(m.arrived), ok = m.ok !== false;
    const upTo = m.settled_to ? new Date(Date.parse(m.settled_to) - 1).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "";
    let text = upTo ? `<i>Up to</i> ${esc(upTo)}` : "No data yet";
    if (at) {
      // The same moment in three lengths, for the room there is.
      const when = this._when(at), recent = startOfDay(at) >= startOfDay(Date.now(), -1), today = startOfDay(at) === startOfDay(Date.now());
      const short = today ? when.slice(-5) : new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
      text = `<i class="l">New data ${esc(recent ? when[0].toLowerCase() + when.slice(1) : when)}</i><i class="m">${esc(when)}</i><i class="s">${esc(short)}</i>`;
    }
    const late = at && Date.now() - at > 3 * DAY;
    return `<button type="button" class="st${ok ? late ? " warn" : "" : " bad"}" aria-expanded="${!!this._open}"><span>${text}</span>${MARK[ok ? "up" : "down"]}</button>`;
  }

  _rows() {
    const m = this._meter;
    if (!m) return "";
    const rows = [["New data", m.arrived ? this._when(Date.parse(m.arrived)) : "None yet"]];
    if (m.settled_to) {
      const end = Date.parse(m.settled_to), last = new Date(end - 1).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" }).replace(",", "");
      rows.push(["Data up to", end === startOfDay(end) ? `End of ${last}` : `${last} ${new Date(end).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`]);
    }
    if (m.checked) {
      const min = Math.max(Math.round((Date.now() - Date.parse(m.checked)) / 60000), 0);
      rows.push(["Last checked", min < 1 ? "Just now" : min < 60 ? `${min} min ago` : this._when(Date.parse(m.checked))]);
    }
    if (m.ok === false) rows.push(["Latest check", "Failed", "bad"]);
    return rows.map(([l, v, c]) => `<div class="r"><span>${l}</span><b class="${c ?? ""}">${esc(v)}</b></div>`).join("");
  }

  _panel() {
    return `<div class="pop" role="status"${this._open ? "" : " hidden"}>${this._open ? this._rows() : ""}</div>`;
  }

  /** The details behind the tick: while a mouse is over it, or for 10 seconds from a tap. */
  _show(open, forGood = false) {
    clearTimeout(this._closing);
    window.removeEventListener("pointerdown", this._away, true);
    this._open = open;
    const pop = this.shadowRoot?.querySelector(".pop");
    if (pop) { pop.hidden = !open; pop.innerHTML = open ? this._rows() : ""; }
    this.shadowRoot?.querySelector(".st")?.setAttribute("aria-expanded", String(open));
    if (!open) return;
    this._away = (e) => { if (!e.composedPath().some((n) => n.classList?.contains("st"))) this._show(false); };
    window.addEventListener("pointerdown", this._away, true);
    if (!forGood) this._closing = setTimeout(() => this._show(false), OPEN_MS);
  }

  _body() {
    const days = this._days, colour = colourOf(this._config.colour);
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
          ${complete ? "" : `<div class="note">Data to ${esc(until)}</div>`}</div>
        <div><div class="lab">Off-peak</div><div class="big sm">${esc(this._fmt(off))}${small}</div>
          <div class="note">${share(off)}</div></div>
        <div><div class="lab">Peak</div><div class="big sm">${esc(this._fmt(peak))}${small}</div>
          <div class="note">${share(peak)}</div></div>
      </div>`;

    // Chart: one bar per day, off-peak below peak.
    const W = Math.max(this.clientWidth - (this.clientWidth < 300 ? 32 : 40), 140), H = this._chart, L = 38, B = 18, T = 6;
    const max = niceMax(Math.max(...days.map((d) => this._value(d, "peak") + this._value(d, "off_peak")), 0));
    const Y = (v) => T + (H - T - B) * (1 - v / max);
    const slot = (W - L) / days.length, barW = Math.min(slot * 0.6, 36);
    // Day labels only as often as they fit, counted back from the newest. The chosen day always has its own.
    const numbers = days.length > 10, every = Math.ceil((numbers ? 26 : 34) / slot), chosen = days.indexOf(sel);
    const labelled = (i) => i === chosen || ((days.length - 1 - i) % every === 0 && Math.abs(i - chosen) >= every);
    const parts = [];
    for (let i = 0; i <= 2; i++) {
      const v = (max / 2) * i, y = Y(v);
      parts.push(`<line class="grid" x1="${L}" x2="${W}" y1="${y}" y2="${y}"/>`);
      const n = String(Number(v.toFixed(2)));
      parts.push(`<text class="ax" x="${L - 6}" y="${y + 3}" text-anchor="end">${this._unit === "gbp" ? "£" + n : n}</text>`);
    }
    days.forEach((d, di) => {
      const x = L + slot * di + (slot - barW) / 2;
      const offV = this._value(d, "off_peak"), peakV = this._value(d, "peak");
      const yOff = Y(offV), yTop = Y(offV + peakV), base = Y(0);
      parts.push(`<g data-day="${d}" class="day ${d === sel ? "sel" : ""}"><rect class="hit" x="${L + slot * di}" y="0" width="${slot}" height="${H}" rx="8"/>`);
      if (offV > 0) parts.push(`<rect x="${x}" y="${yOff}" width="${barW}" height="${Math.max(base - yOff, 1)}" rx="1.5" fill="${esc(colour)}" fill-opacity=".45"/>`);
      if (peakV > 0) parts.push(`<rect x="${x}" y="${yTop}" width="${barW}" height="${Math.max(yOff - yTop, 1)}" rx="1.5" fill="${esc(colour)}"/>`);
      const lab = labelled(di) ? new Date(d).toLocaleDateString(undefined, numbers ? { day: "numeric" } : { weekday: "short" }) : "";
      parts.push(`<text class="ax ${d === sel ? "on" : ""}" x="${L + slot * (di + 0.5)}" y="${H - 4}" text-anchor="middle">${esc(lab)}</text></g>`);
    });
    const chart = `<div class="chart"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Daily use">${parts.join("")}</svg></div>`;
    const key = `<div class="key"><span><b class="k" style="background:${esc(colour)}"></b>Peak</span><span><b class="k light" style="background:${esc(colour)}"></b>Off-peak</span></div>`;
    this._key = key; return `${figs}${chart}`;
  }
}

// Matches Halo Cards' NSP cards: always dark, flat, Roboto. Keep the colours in step with nspStyles there.
const STYLES = `
  :host { display: block; height: 100%; --pad: 20px; --ink: #f2f2f2; --soft: #b9b9bb; --quiet: #8f8f91; --line: #2b2b2d; --track: #4b4b4d; --card: #1d1d1e; }
  ha-card { position: relative; display: flex; flex-direction: column; height: 100%; container-type: inline-size; box-sizing: border-box; overflow: hidden; border: 0; border-radius: 8px; box-shadow: none; background: var(--card); color: var(--ink);
    font-family: Roboto, var(--ha-font-family-body, sans-serif); font-size: 16px; line-height: 1.2; font-variant-numeric: tabular-nums; -webkit-user-select: none; user-select: none; }
  .inner { flex: 1; min-height: 0; overflow: hidden; padding: 14px var(--pad) 12px; display: flex; flex-direction: column; gap: 10px; justify-content: space-between; box-sizing: border-box; }
  .ttl { flex: none; display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin: 0 var(--pad); padding: 14px 0 12px; font-size: 15px; line-height: 1.2; color: var(--soft); border-bottom: 1px solid var(--line); }
  .ttl b { font-size: 21px; font-weight: 500; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ttl > span { flex: none; white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; }
  .ttl i.m, .ttl i.s { display: none; }
  @container (max-width: 399px) { .ttl i.l { display: none; } .ttl i.m { display: inline; } }
  @container (max-width: 299px) { .ttl i.m { display: none; } .ttl i.s { display: inline; } }
  .st { all: unset; box-sizing: border-box; position: relative; display: flex; align-items: center; gap: 4px; height: 18px; cursor: pointer; -webkit-tap-highlight-color: transparent; }
  .st::after { content: ""; position: absolute; inset: -13px -12px; }
  .st:focus-visible { outline: 2px solid var(--ink); outline-offset: 4px; border-radius: 4px; }
  .mark { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2.5; stroke-linecap: round; stroke-linejoin: round; }
  .mark.up { color: #4cd964; } .bad { color: #ff7a70; } .st.warn > span { color: #ffb84d; }
  .pop { position: absolute; z-index: 3; top: 44px; right: calc(var(--pad) - 8px); box-sizing: border-box; min-width: 200px; max-width: calc(100% - 2 * var(--pad) + 16px); padding: 4px 14px; border-radius: 8px; background: #2f2f31; box-shadow: 0 6px 20px rgba(0, 0, 0, .5); font-size: 15px; color: var(--soft); pointer-events: none; }
  .pop[hidden] { display: none; }
  .r { min-height: 36px; display: flex; align-items: center; justify-content: space-between; gap: 20px; white-space: nowrap; }
  .r + .r { border-top: 1px solid var(--track); }
  .r b { font-weight: 500; color: var(--ink); }
  .r b.bad { color: #ff7a70; }
  @container (max-width: 299px) { .pop { min-width: 0; font-size: 13px; } .r { gap: 12px; } }
  .logo { height: 24px; margin: -3px 0 -3px 6px; width: auto; max-width: 72px; object-fit: contain; display: block; }
  .seg { flex: none; display: flex; border-radius: 18px; background: var(--line); }
  .seg button { border: 0; margin: 0; background: none; height: 36px; padding: 0 16px; border-radius: 18px; font: inherit; font-size: 14px; color: var(--soft); cursor: pointer; touch-action: manipulation; -webkit-tap-highlight-color: transparent; }
  .seg button[aria-pressed="true"] { background: var(--track); color: var(--ink); }
  .seg button:active { opacity: .5; }
  .stats { display: flex; gap: 8px; }
  .stats > div { flex: 1; min-width: 0; }
  .stats > div:first-child { flex: 1.3; }
  .lab { font-size: 14px; line-height: 18px; color: var(--soft); }
  .big { font-size: 40px; line-height: 44px; font-weight: 300; letter-spacing: -.5px; white-space: nowrap; }
  .big.sm { font-size: 26px; line-height: 44px; }
  .big small { font-size: 14px; line-height: 1; font-weight: 400; color: var(--quiet); margin-left: 4px; }
  .note { font-size: 13px; line-height: 16px; color: var(--quiet); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .chart svg { display: block; overflow: visible; }
  .grid { stroke: var(--line); stroke-width: 1; }
  .ax { fill: var(--quiet); font-size: 13px; }
  .ax.on { fill: var(--ink); font-weight: 500; }
  .day { cursor: pointer; -webkit-tap-highlight-color: transparent; }
  .hit { fill: transparent; }
  .day.sel .hit { fill: #262628; }
  .key { display: flex; gap: 16px; justify-content: center; font-size: 13px; line-height: 16px; color: var(--quiet); }
  .key span { display: inline-flex; align-items: center; gap: 6px; }
  .k { display: inline-block; width: 10px; height: 10px; border-radius: 2px; }
  .k.light { opacity: .45; }
  .ft { flex: none; height: 60px; box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 var(--pad); border-top: 1px solid var(--line); }
  .ttl i { font-style: normal; white-space: pre; }
  @container (max-width: 299px) {  ha-card > * { --pad: 16px; } .ttl { font-size: 13px; } .ttl b { font-size: 17px; } .stats { flex-wrap: wrap; } .stats > div:first-child { flex: 1 0 100%; } .big.sm { line-height: 30px; font-size: 21px; } .ft { flex-direction: column-reverse; padding: 10px var(--pad) 12px !important; height: auto !important; align-items: stretch !important; } .ft .seg button { flex: 1; } }
  .empty { margin: auto; padding: 0 20px; text-align: center; color: var(--quiet); }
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
