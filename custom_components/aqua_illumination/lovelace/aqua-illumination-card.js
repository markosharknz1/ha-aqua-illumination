/* Aqua Illumination card - shows a Prime light's schedule, live levels and controls.
 *
 *   type: custom:aqua-illumination-card
 *   entity: sensor.ai_prime_0a82_schedule_data   # the "Schedule data" sensor
 *   name: Reef            # optional
 *
 * Every other entity is derived from the sensor's name, so one line is enough.
 *
 * The card is view-only until "Edit" is pressed, so a stray tap can't change the
 * light; it locks again after a couple of idle minutes. Options:
 *   always_unlocked: true     # no lock, controls always live
 *   lock_seconds: 120         # idle time before it relocks
 */
const CARD_VERSION = "0.10.0";
const LOCK_AFTER_SECONDS = 120;  // idle time before the card locks itself again
const BUILTIN_PRESETS = ["Standard day", "Coral growth", "Acclimation (gentle)"];

const COLORS = {
  deep_red: "#b3202a", red: "#e03a3a", far_red: "#8a1c1c", uv: "#8f5bff",
  violet: "#a06bd6", deep_blue: "#2740c9", blue: "#3b82f6", royal: "#2f5bd6",
  cool_white: "#d8e4f0", neutral_white: "#e8e2cf", warm_white: "#f1d9a0",
  green: "#3fb26b",
};
// Linear interpolation of a ramp, flat before the first / after the last point (same as the integration).
const valueAt = (pts, m) => {
  if (!pts.length) return 0;
  if (m <= pts[0].time) return pts[0].intensity;
  for (let i = 1; i < pts.length; i++) {
    if (m <= pts[i].time) {
      const a = pts[i - 1], b = pts[i], span = b.time - a.time;
      return span <= 0 ? b.intensity : a.intensity + ((b.intensity - a.intensity) * (m - a.time)) / span;
    }
  }
  return pts[pts.length - 1].intensity;
};
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const LABEL = (k) => k.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

class AquaIlluminationCard extends HTMLElement {
  setConfig(config) {
    if (!config.entity || !config.entity.endsWith("_schedule_data")) {
      throw new Error("Set 'entity' to the light's 'Schedule data' sensor (…_schedule_data)");
    }
    this._config = config;
    this._prefix = config.entity.split(".")[1].replace(/_schedule_data$/, "");
    if (!this._root) {
      this._root = this.attachShadow({ mode: "open" });
      this._root.innerHTML = `<style>${AquaIlluminationCard.css}</style><ha-card></ha-card>`;
      this._card = this._root.querySelector("ha-card");
      ["pointerdown", "keydown", "input"].forEach((t) => this._card.addEventListener(t, () => this._touch(), true));
    }
  }

  getCardSize() { return 8; }

  _isLocked() { return this._config.always_unlocked !== true && !this._unlocked; }

  // Any touch while unlocked restarts the idle clock; when it runs out the card
  // relocks (never while an editor is open - that would throw away a draft).
  _touch() {
    clearTimeout(this._lockTimer);
    if (!this._unlocked) return;
    const ms = (Number(this._config.lock_seconds) || LOCK_AFTER_SECONDS) * 1000;
    this._lockTimer = setTimeout(() => {
      if (this._edit || this._dz || this._sheet || this._dragging) { this._touch(); return; }
      this._unlocked = false;
      this._render();
    }, ms);
  }

  disconnectedCallback() { clearTimeout(this._lockTimer); }
  static getConfigElement() { return document.createElement("aqua-illumination-card-editor"); }
  // Start the picker on a real light when there is one (hass is passed in by the dashboard editor).
  static getStubConfig(hass) {
    const real = hass && Object.keys(hass.states || {}).find((id) => /^sensor\..+_schedule_data$/.test(id)
      && hass.states[id].attributes && "day_ramps" in hass.states[id].attributes);
    return { entity: real || "sensor.ai_prime_0000_schedule_data" };
  }

  set hass(hass) {
    this._hass = hass;
    // Don't rebuild while the user is dragging a slider.
    // ...or while the schedule editor is open (it draws itself).
    if (this._dragging || this._edit || this._sheet || this._dz) return;
    this._render();
  }

  _e(domain, suffix) { return this._hass.states[`${domain}.${this._prefix}_${suffix}`]; }

  _channels() {
    const out = [];
    for (const id of Object.keys(this._hass.states)) {
      if (!id.startsWith(`number.${this._prefix}_`)) continue;
      out.push({ key: id.slice(`number.${this._prefix}_`.length), id });
    }
    return out;
  }

  _render() {
    const sched = this._hass.states[this._config.entity];
    if (!sched) {
      this._card.innerHTML = `<div class="pad warn">Entity ${this._config.entity} not found</div>`;
      return;
    }
    // Dropout detection: the Connection sensor stays available while the
    // light is down; fall back to "unavailable" states for older installs.
    const conn = this._e("binary_sensor", "connection");
    const ca = (conn && conn.attributes) || {};
    const offline = conn
      ? ["off", "unavailable"].includes(conn.state)
      : [sched.state, (this._e("switch", "schedule") || {}).state].includes("unavailable");
    // Entities blank out while offline - keep the last good schedule for the chart.
    if ((sched.attributes.ramps || []).length) this._lastRamps = sched.attributes.ramps;
    if ((sched.attributes.day_ramps || []).length) this._lastDay = sched.attributes.day_ramps;
    const night = sched.attributes.night || {};
    const lightsOff = this._e("switch", "lights_off");
    const ramps = sched.attributes.ramps || this._lastRamps || [];
    const temp = this._e("sensor", "temperature");
    const clock = this._e("sensor", "device_clock");
    const schedSw = this._e("switch", "schedule");
    const nightSw = this._e("switch", "night_feeding");
    const chans = this._channels();
    const locked = this._isLocked(), lk = locked ? " locked" : "", inertA = locked ? " inert" : "";
    const lockBtn = this._config.always_unlocked === true ? ""
      : `<button class="chip lockbtn ${this._unlocked ? "on" : ""}" data-act="lock">${this._unlocked ? "Done" : "Edit"}</button>`;
    const moon = this._e("sensor", "moon_phase");
    const presetSel = this._e("select", "schedule_preset");

    // "now" marker: minutes since midnight from the light's own clock.
    let nowMin = null;
    if (clock && /\d\d:\d\d$/.test(clock.state || "")) {
      const [h, m] = clock.state.slice(-5).split(":").map(Number);
      nowMin = h * 60 + m;
    }

    // The night glow window, so the chart can draw it apart from the schedule.
    const moonInfo = sched.attributes.moon || {};
    const glow = !night.enable ? null
      : night.follow_moon ? (moonInfo.window ? { start: moonInfo.window[0], end: moonInfo.window[1] } : null)
      : { start: night.start, end: night.end };
    const levels = {};
    for (const c of chans) {
      const st = this._hass.states[c.id];
      if (st && !Number.isNaN(Number(st.state))) levels[c.key] = Number(st.state);
    }
    const hot = this._e("binary_sensor", "overheating");
    const maint = this._e("switch", "maintenance_light");
    const view = this._e("switch", "viewing_light");
    const accl = this._e("switch", "acclimation");
    const storm = this._e("button", "lightning_storm");
    const baked = offline || night.enable ? [] : this._overnight(this._lastDay || []);

    const title = this._config.name || (sched.attributes.friendly_name || "").replace(/ Schedule data$/, "");
    this._card.innerHTML = `
      <div class="pad">
        <div class="head">
          <div class="title">${title}</div>
          <div class="meta">${moon && moon.state !== "unavailable" ? `🌙 ${LABEL(moon.state)} ${moon.attributes.illumination}%  ` : ""}${temp && temp.state !== "unavailable" ? temp.state + " °C" : ""} ${lockBtn}</div>
        </div>
        ${!offline && schedSw && schedSw.state === "off" && !(lightsOff && lightsOff.state === "on") && !this._prevActive
          ? `<div class="warn schedoff">⚠ Schedule is OFF - the light is not following its schedule.
              <span${inertA}><button class="chip on" data-act="schedon">Turn on</button></span>${locked ? ` <span class="foot">(press Edit first)</span>` : ""}</div>` : ""}
        ${offline ? `<div class="warn">⚠ Light offline${ca.offline_since ? " for " + this._ago(ca.offline_since) : ""} — check its power and WiFi${ca.dropouts ? ` · ${ca.dropouts} dropout${ca.dropouts > 1 ? "s" : ""} this session` : ""}</div>` : ""}
        ${hot && hot.state === "on" ? `<div class="warn">🌡 Light is running hot (${hot.attributes.celsius != null ? Math.round(hot.attributes.celsius) + " °C" : "thermal shutdown"}) - check its fan and airflow</div>` : ""}
        <div class="toggles ${offline ? "off" : ""}${lk}"${inertA}>
          <button class="chip ${schedSw && schedSw.state === "on" ? "on" : ""}" data-act="schedule">Schedule ${schedSw ? schedSw.state : "?"}</button>
          <button class="chip ${nightSw && nightSw.state === "on" ? "on" : ""}" data-act="feed">Night feeding</button>
          <button class="chip" data-act="clock">Sync clock</button>
        </div>
        <div class="${offline ? "off" : ""}">${this._chart(ramps, nowMin, glow, offline ? {} : levels)}</div>
        ${offline ? "" : `<div class="foot nowline">Output now: ${this._nowText(levels)}${glow ? " · 🌙 shaded = night glow (dashed)" : ""}</div>`}
        ${baked.length ? `<div class="foot baked">Your schedule itself keeps ${baked.map((b) => `${LABEL(b.color)} ${b.level / 10}%`).join(", ")} on overnight (not the night light).
          <span${inertA}><button class="chip" data-act="darken">Make nights dark</button></span></div>` : ""}
        <div class="presets ${offline ? "off" : ""}${lk}"${inertA}>
          ${presetSel ? `<select data-preset>${(presetSel.attributes.options || []).map((o) =>
            `<option ${o === presetSel.state ? "selected" : ""}>${o}</option>`).join("")}</select>
            <button class="chip" data-act="apply">Apply</button>` : ""}
          <button class="chip" data-act="edit">Edit schedule</button>
          <button class="chip" data-act="save">Save as preset…</button>
        </div>
        <div class="presets ${offline ? "off" : ""}${lk}"${inertA}>
          <button class="chip ${night.enable ? "on" : ""}" data-act="night">Night light${night.enable ? " on" : ""}</button>
          ${lightsOff ? `<button class="chip ${lightsOff.state === "on" ? "on" : ""}" data-act="off">${lightsOff.state === "on" ? "Resume" : "Lights off…"}</button>` : ""}
          <button class="chip" data-act="export">Export presets</button>
          <button class="chip" data-act="import">Import…</button>
        </div>
        <div class="presets ${offline ? "off" : ""}${lk}"${inertA}>
          ${maint ? `<button class="chip ${maint.state === "on" ? "on" : ""}" data-act="maint">${maint.state === "on" ? "End maintenance" : "Maintenance"}</button>` : ""}
          ${view ? `<button class="chip ${view.state === "on" ? "on" : ""}" data-act="view">${view.state === "on" ? "End viewing" : "Viewing"}</button>` : ""}
          ${storm ? `<button class="chip" data-act="storm">⚡ Storm</button>` : ""}
          ${accl ? `<button class="chip ${accl.state === "on" ? "on" : ""}" data-act="accl">Acclimation${accl.state === "on" ? " " + Math.round(accl.attributes.level) + "%" : "…"}</button>` : ""}
        </div>
        <div class="sliders ${offline ? "off" : ""}${lk}"${inertA}>
          ${chans.map((c) => this._slider(c)).join("")}
        </div>
        <div class="foot">${offline
          ? `Last seen ${ca.last_seen ? this._ago(ca.last_seen) + " ago" : "never"}${ca.last_error ? " · " + ca.last_error : ""}`
          : `Clock: ${clock ? clock.state : "?"}${ca.dropouts ? ` · ${ca.dropouts} dropout${ca.dropouts > 1 ? "s" : ""}${ca.last_outage_seconds ? ` (last ${this._dur(ca.last_outage_seconds)})` : ""}` : ""}`} · v${CARD_VERSION}</div>
      </div>`;
    this._wire();
  }

  // ---- point designer: every channel at each time point --------------------
  // The schedule is a list of time points; each point has a time and a level for
  // every channel, and the light fades between points. Selecting or editing a
  // point previews it on the light; nothing is kept until "Save to light"
  // (Cancel puts the light back).
  _pointsFromRamps(ramps, name) {
    const colors = ramps.map((r) => r.color);
    const times = new Set([0, 1439]);
    ramps.forEach((r) => r.points.forEach((p) => times.add(Math.min(p.time, 1439))));
    const pts = [...times].sort((a, b) => a - b).map((t) => ({
      time: t, ch: Object.fromEntries(ramps.map((r) => [r.color, Math.round(valueAt(r.points, t))])),
    }));
    return { colors, pts, sel: null, live: true, name: name || "default" };
  }

  _rampsFromPoints(dz) {
    return dz.colors.map((c) => ({ color: c, points: dz.pts.map((p) => ({ time: p.time, intensity: p.ch[c] })) }));
  }

  // A saved schedule only plays if the schedule switch is on. A preview switches it off
  // temporarily, so remember what it was when the editor opened and offer to turn it on.
  _schedIsOn() {
    const sw = this._e("switch", "schedule");
    return !!sw && sw.state === "on";
  }

  async _offerSchedule(wasOn) {
    if (wasOn) return;
    const sw = this._e("switch", "schedule");
    if (!sw) return;
    if (confirm("The schedule is switched off, so the light won't follow what you just saved.\n\nTurn the schedule on now?")) {
      try { await this._hass.callService("switch", "turn_on", { entity_id: sw.entity_id || `switch.${this._prefix}_schedule` }); }
      catch (err) { alert(`Could not turn the schedule on: ${err.message || err}`); }
    }
  }

  _startDesigner() {
    this._schedWasOn = this._schedIsOn();
    const ramps = this._lastDay || this._lastRamps || [];
    if (!ramps.length) { alert("No schedule loaded yet."); return; }
    const sched = this._hass.states[this._config.entity];
    this._dz = this._pointsFromRamps(ramps, sched && sched.state);
    this._renderDesigner();
  }

  _renderDesigner() {
    const dz = this._dz, sel = dz.sel === null ? null : dz.pts[dz.sel];
    const edge = sel && (dz.sel === 0 || dz.sel === dz.pts.length - 1);
    this._card.innerHTML = `<div class="pad">
      <div class="head"><div class="title">Schedule designer</div><div class="meta">${dz.name}</div></div>
      <svg viewBox="0 0 360 170" class="chart edit" data-dzchart></svg>
      <div class="presets">
        <button class="chip ${dz.live ? "on" : ""}" data-dz="live">Live preview ${dz.live ? "on" : "off"}</button>
        ${this._prevActive ? `<button class="chip" data-dz="endprev">End preview</button>` : ""}
        <span class="foot" style="margin:0">Tap a marker to edit it · drag it sideways to retime · tap empty space to add a point</span>
      </div>
      ${sel ? `<div class="presets"><span>Point at</span>
          <input type="time" data-dztime value="${hhmm(sel.time)}" ${edge ? "disabled" : ""}>
          <button class="chip" data-dz="copy" title="Give every other point these levels">Copy to all</button>
          <button class="chip" data-dz="del" ${edge ? "disabled" : ""}>Delete point</button></div>
        <div class="sliders">${dz.colors.map((c) => `<label class="row">
          <span class="dot" style="background:${COLORS[c] || "#888"}"></span><span class="lbl">${LABEL(c)}</span>
          <input type="range" min="0" max="100" step="0.5" value="${sel.ch[c] / 10}" data-dzch="${c}" style="--c:${COLORS[c] || "#888"};--p:${sel.ch[c] / 10}%">
          <span class="val">${sel.ch[c] / 10}%</span></label>`).join("")}</div>`
        : `<div class="foot">Select a point to set all channels at that time.</div>`}
      <div class="toggles">
        <button class="chip on" data-dz="save">Save to light</button>
        <button class="chip" data-dz="cancel">Cancel</button>
        <button class="chip" data-dz="curves">Per-channel curves</button>
      </div></div>`;
    this._drawDesigner();
    const q = (x) => this._card.querySelector(x);
    this._card.querySelectorAll("[data-dz]").forEach((b) => {
      b.onclick = () => this._dzAction(b.dataset.dz);
    });
    const ti = q("[data-dztime]");
    if (ti) {
      ti.onchange = () => {
        if (!ti.value) return;
        const [h, m] = ti.value.split(":").map(Number);
        const lo = dz.pts[dz.sel - 1].time + 1, hi = dz.pts[dz.sel + 1].time - 1;
        sel.time = Math.max(lo, Math.min(hi, h * 60 + m));
        ti.value = hhmm(sel.time);
        this._drawDesigner();
      };
    }
    this._card.querySelectorAll("[data-dzch]").forEach((inp) => {
      const val = inp.parentElement.querySelector(".val");
      inp.oninput = () => {
        sel.ch[inp.dataset.dzch] = Math.round(Number(inp.value) * 10);
        val.textContent = `${inp.value}%`;
        inp.style.setProperty("--p", `${inp.value}%`);
        this._drawDesigner();
        this._dzPreview();
      };
    });
    this._wireDesignerChart();
  }

  _drawDesigner() {
    const dz = this._dz, W = 360, H = 170, TOP = 22, PLOT = H - TOP - 14;
    const x = (t) => 8 + (t / 1440) * (W - 16), y = (i) => TOP + PLOT - (Math.min(i, 1000) / 1000) * PLOT;
    let g = "";
    for (let h = 0; h <= 24; h += 3) {
      g += `<line x1="${x(h * 60)}" x2="${x(h * 60)}" y1="${TOP}" y2="${TOP + PLOT}" class="grid"/><text x="${x(h * 60) + 2}" y="${H - 3}" class="tick">${String(h).padStart(2, "0")}</text>`;
    }
    for (const c of dz.colors) {
      const d = dz.pts.map((p, n) => `${n ? "L" : "M"}${x(p.time).toFixed(1)},${y(p.ch[c]).toFixed(1)}`).join(" ");
      g += `<path d="${d}" fill="none" stroke="${COLORS[c] || "#888"}" stroke-width="1.8" opacity="0.9"/>`;
    }
    dz.pts.forEach((p, n) => {
      const on = n === dz.sel;
      g += `<line x1="${x(p.time)}" x2="${x(p.time)}" y1="${TOP}" y2="${TOP + PLOT}" stroke="var(--primary-color)" stroke-width="${on ? 1.5 : 0.7}" stroke-dasharray="3 2" opacity="${on ? 1 : 0.4}"/>`
        + `<circle cx="${x(p.time)}" cy="11" r="${on ? 7 : 5.5}" fill="${on ? "var(--primary-color)" : "var(--card-background-color,#fff)"}" stroke="var(--primary-color)" stroke-width="2"/>`;
    });
    this._card.querySelector("[data-dzchart]").innerHTML = g;
  }

  _wireDesignerChart() {
    const svg = this._card.querySelector("[data-dzchart]"), dz = this._dz, W = 360;
    const tAt = (ev) => {
      const b = svg.getBoundingClientRect(), k = b.width / W;
      return { t: (((ev.clientX - b.left) / k - 8) / (W - 16)) * 1440, k };
    };
    let drag = null;
    svg.onpointerdown = (ev) => {
      const { t, k } = tAt(ev);
      let best = -1, bd = 1e9;
      dz.pts.forEach((p, n) => { const d = Math.abs(((p.time - t) / 1440) * (W - 16) * k); if (d < bd) { bd = d; best = n; } });
      if (bd > 12) {  // empty space: add a point here with the levels the curve already has
        const tt = Math.max(1, Math.min(1438, Math.round(t / 5) * 5));
        if (dz.pts.some((p) => p.time === tt)) return;
        const ch = Object.fromEntries(dz.colors.map((c) => [c, Math.round(valueAt(dz.pts.map((p) => ({ time: p.time, intensity: p.ch[c] })), tt))]));
        dz.pts.push({ time: tt, ch });
        dz.pts.sort((a, b) => a.time - b.time);
        best = dz.pts.findIndex((p) => p.time === tt);
      }
      dz.sel = best; drag = best;
      svg.setPointerCapture(ev.pointerId);
      this._drawDesigner();
    };
    svg.onpointermove = (ev) => {
      if (drag === null || drag === 0 || drag === dz.pts.length - 1) return;
      const { t } = tAt(ev), p = dz.pts[drag];
      const nt = Math.max(dz.pts[drag - 1].time + 1, Math.min(dz.pts[drag + 1].time - 1, Math.round(t / 5) * 5));
      if (nt !== p.time) { p.time = nt; this._drawDesigner(); }
    };
    const end = () => { if (drag !== null) { drag = null; this._renderDesigner(); this._dzPreview(); } };
    svg.onpointerup = end;
    svg.onpointercancel = end;
  }

  _dzPreview() {
    const dz = this._dz;
    if (!dz || !dz.live || dz.sel === null) return;
    clearTimeout(this._dzTimer);
    this._dzTimer = setTimeout(async () => {
      const p = dz.pts[dz.sel];
      if (!p) return;
      const levels = Object.fromEntries(dz.colors.map((c) => [c, p.ch[c] / 10]));
      try {
        await this._hass.callService("aqua_illumination", "preview_levels", { entity_id: this._config.entity, levels, duration: 10 });
        if (!this._prevActive) { this._prevActive = true; if (this._dz) this._renderDesigner(); }
      } catch (err) { dz.live = false; alert(`Preview failed: ${err.message || err}`); this._renderDesigner(); }
    }, 350);
  }

  async _dzAction(a) {
    const dz = this._dz;
    if (a === "live") {
      dz.live = !dz.live;
      if (!dz.live) await this._endPreview(); else this._dzPreview();
      this._renderDesigner();
    }
    if (a === "endprev") { await this._endPreview(); this._renderDesigner(); }
    if (a === "copy" && dz.sel !== null) {
      const src = dz.pts[dz.sel].ch;
      dz.pts.forEach((p) => { p.ch = { ...src }; });
      this._renderDesigner();
    }
    if (a === "del" && dz.sel !== null && dz.sel > 0 && dz.sel < dz.pts.length - 1) {
      dz.pts.splice(dz.sel, 1); dz.sel = null; this._renderDesigner();
    }
    if (a === "cancel") { clearTimeout(this._dzTimer); await this._endPreview(); this._dz = null; this._render(); }
    if (a === "curves") {
      clearTimeout(this._dzTimer);
      const ramps = this._rampsFromPoints(dz);
      this._dz = null;
      this._edit = { ramps, sel: ramps[0].color, pt: null, name: dz.name };
      this._renderEdit();
    }
    if (a === "save") {
      clearTimeout(this._dzTimer);
      if (dz.pts.length < 2) { alert("Need at least 2 points."); return; }
      const ramps = this._rampsFromPoints(dz);
      try {
        await this._hass.callService("aqua_illumination", "set_schedule", { entity_id: this._config.entity, name: dz.name, ramps });
      } catch (err) { alert(`Could not save: ${err.message || err}`); return; }
      this._lastDay = ramps;
      await this._endPreview();
      this._dz = null;
      this._render();
      await this._offerSchedule(this._schedWasOn);
    }
  }

  // ---- schedule editor ------------------------------------------------
  _startEdit() {
    this._schedWasOn = this._schedIsOn();
    const ramps = (this._lastDay || this._lastRamps || []).map((r) => ({
      color: r.color, points: (r.points || []).map((p) => ({ time: p.time, intensity: p.intensity })),
    }));
    if (!ramps.length) { alert("No schedule loaded yet."); return; }
    const sched = this._hass.states[this._config.entity];
    this._edit = { ramps, sel: ramps[0].color, pt: null, name: (sched && sched.state) || "default" };
    this._renderEdit();
  }

  _editRamp() { return this._edit.ramps.find((r) => r.color === this._edit.sel); }

  _renderEdit() {
    const e = this._edit, r = this._editRamp();
    const canDel = e.pt !== null && e.pt > 0 && e.pt < r.points.length - 1;
    this._card.innerHTML = `<div class="pad">
      <div class="head"><div class="title">Edit schedule</div><div class="meta">${e.name}</div></div>
      <div class="toggles">${e.ramps.map((x) => `<button class="chip ${x.color === e.sel ? "on" : ""}" data-sel="${x.color}"
        style="${x.color === e.sel ? `background:${COLORS[x.color] || "#888"};border-color:${COLORS[x.color] || "#888"}` : ""}">${LABEL(x.color)}</button>`).join("")}</div>
      <svg viewBox="0 0 360 150" class="chart edit" data-chart></svg>
      <div class="presets">
        <span>Preview on light at</span>
        <input type="range" min="0" max="1439" step="5" value="${e.prevAt ?? 720}" data-prev style="flex:1">
        <span data-prevt>${hhmm(e.prevAt ?? 720)}</span>
        ${this._prevActive ? `<button class="chip on" data-edit="endprev">End preview</button>` : ""}
      </div>
      <div class="foot" data-pt>${e.pt !== null ? this._pointText() : "Drag a point · click empty space to add one"}</div>
      <div class="toggles">
        <button class="chip" data-edit="del" ${canDel ? "" : "disabled"}>Delete point</button>
        <button class="chip" data-edit="designer">Point designer</button>
        <button class="chip on" data-edit="save">Save to light</button>
        <button class="chip" data-edit="cancel">Cancel</button>
      </div></div>`;
    this._drawEdit();
    this._card.querySelectorAll("[data-sel]").forEach((b) => {
      b.onclick = () => { e.sel = b.dataset.sel; e.pt = null; this._renderEdit(); };
    });
    this._card.querySelectorAll("[data-edit]").forEach((b) => {
      b.onclick = () => {
        const a = b.dataset.edit;
        if (a === "cancel") { this._endPreview().then(() => { this._edit = null; this._render(); }); }
        if (a === "del" && canDel) { r.points.splice(e.pt, 1); e.pt = null; this._renderEdit(); }
        if (a === "save") this._saveEdit();
        if (a === "endprev") this._endPreview().then(() => this._renderEdit());
        if (a === "designer") {
          this._dz = this._pointsFromRamps(e.ramps, e.name);
          this._edit = null;
          this._renderDesigner();
        }
      };
    });
    const pv = this._card.querySelector("[data-prev]");
    if (pv) {
      pv.oninput = () => { this._card.querySelector("[data-prevt]").textContent = hhmm(Number(pv.value)); };
      pv.onchange = async () => {
        e.prevAt = Number(pv.value);
        const levels = {};
        for (const r of e.ramps) levels[r.color] = Math.round(valueAt(r.points, e.prevAt)) / 10;
        try {
          await this._hass.callService("aqua_illumination", "preview_levels", {
            entity_id: this._config.entity, levels, duration: 10 });
          if (!this._prevActive) { this._prevActive = true; this._renderEdit(); }
        } catch (err) { alert(`Preview failed: ${err.message || err}`); }
      };
    }
    this._wireChart();
  }

  _drawEdit() {
    const e = this._edit, W = 360, H = 150;
    const x = (t) => (t / 1440) * W, y = (i) => H - 14 - (i / 1000) * (H - 22);
    const svg = this._card.querySelector("[data-chart]");
    let g = "";
    for (let h = 0; h <= 24; h += 3) {
      g += `<line x1="${x(h * 60)}" x2="${x(h * 60)}" y1="0" y2="${H - 14}" class="grid"/><text x="${x(h * 60) + 2}" y="${H - 3}" class="tick">${String(h).padStart(2, "0")}</text>`;
    }
    for (const r of e.ramps) {
      const sel = r.color === e.sel;
      const d = r.points.map((q, n) => `${n ? "L" : "M"}${x(q.time).toFixed(1)},${y(q.intensity).toFixed(1)}`).join(" ");
      g += `<path d="${d}" fill="none" stroke="${COLORS[r.color] || "#888"}" stroke-width="${sel ? 2.4 : 1}" opacity="${sel ? 1 : 0.25}"/>`;
    }
    this._editRamp().points.forEach((q, n) => {
      g += `<circle cx="${x(q.time)}" cy="${y(q.intensity)}" r="${n === e.pt ? 6 : 4.5}" fill="${n === e.pt ? "var(--primary-color)" : "var(--card-background-color,#fff)"}" stroke="${COLORS[e.sel] || "#888"}" stroke-width="2"/>`;
    });
    svg.innerHTML = g;
  }

  _wireChart() {
    const svg = this._card.querySelector("[data-chart]"), e = this._edit;
    const W = 360, H = 150, PLOT = H - 22;
    const pos = (ev) => {
      const b = svg.getBoundingClientRect(), k = b.width / W;
      const vy = ((ev.clientY - b.top) / k);  // y in viewBox units
      return { t: ((ev.clientX - b.left) / b.width) * 1440, i: ((H - 14 - vy) / PLOT) * 1000, k };
    };
    const snapT = (t) => Math.max(0, Math.min(1439, Math.round(t / 5) * 5));
    const snapI = (i) => Math.max(0, Math.min(1000, Math.round(i / 5) * 5));
    const info = () => { const el = this._card.querySelector("[data-pt]"); if (el) el.textContent = this._pointText(); };
    let drag = null;
    svg.onpointerdown = (ev) => {
      const r = this._editRamp(), p = pos(ev);
      // Nearest existing point within ~14 px grabs; otherwise add a new point.
      let best = -1, bd = 1e9;
      r.points.forEach((q, n) => {
        const dx = ((q.time - p.t) / 1440) * W * p.k, dy = ((q.intensity - p.i) / 1000) * PLOT * p.k;
        const d = Math.hypot(dx, dy);
        if (d < bd) { bd = d; best = n; }
      });
      if (bd > 14) {
        const t = snapT(p.t);
        if (r.points.some((q) => q.time === t)) return;
        r.points.push({ time: t, intensity: snapI(p.i) });
        r.points.sort((a, b) => a.time - b.time);
        best = r.points.findIndex((q) => q.time === t);
      }
      e.pt = best; drag = best;
      svg.setPointerCapture(ev.pointerId);
      this._drawEdit(); info();
    };
    svg.onpointermove = (ev) => {
      if (drag === null) return;
      const r = this._editRamp(), p = pos(ev), q = r.points[drag];
      q.intensity = snapI(p.i);
      // First/last points keep their time; the others stay between their neighbours.
      if (drag > 0 && drag < r.points.length - 1) {
        q.time = Math.max(r.points[drag - 1].time + 1, Math.min(r.points[drag + 1].time - 1, snapT(p.t)));
      }
      this._drawEdit(); info();
    };
    const end = () => { if (drag !== null) { drag = null; this._renderEdit(); } };
    svg.onpointerup = end;
    svg.onpointercancel = end;
  }

  _pointText() {
    const p = this._editRamp().points[this._edit.pt];
    if (!p) return "";
    const m = p.time;
    return `Point ${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")} · ${(p.intensity / 10).toFixed(1)}%`;
  }

  async _saveEdit() {
    const e = this._edit;
    if (e.ramps.some((r) => r.points.length < 2)) { alert("Every channel needs at least 2 points."); return; }
    try {
      await this._hass.callService("aqua_illumination", "set_schedule", {
        entity_id: this._config.entity, name: e.name, ramps: e.ramps,
      });
    } catch (err) { alert(`Could not save: ${err.message || err}`); return; }
    this._lastDay = e.ramps;
    await this._endPreview();
    this._edit = null;
    this._render();
    await this._offerSchedule(this._schedWasOn);
  }

  async _endPreview() {
    if (!this._prevActive) return;
    this._prevActive = false;
    try { await this._hass.callService("aqua_illumination", "cancel_lights_off", { entity_id: this._config.entity }); }
    catch (err) { alert(`Could not end the preview: ${err.message || err}`); }
  }

  // ---- night light ------------------------------------------------------
  _startNight() {
    const sched = this._hass.states[this._config.entity];
    const n = (sched && sched.attributes.night) || {};
    this._sheet = {
      enable: !!n.enable, start: n.start ?? 1200, end: n.end ?? 420,
      level: n.level ?? 5, channels: [...(n.channels || [])],
      follow: !!n.follow_moon, moonMin: n.moon_min ?? 10,
    };
    this._renderNight();
  }

  _renderNight() {
    const n = this._sheet;
    const chans = this._channels().map((c) => c.key);
    this._card.innerHTML = `<div class="pad">
      <div class="head"><div class="title">Night light</div></div>
      <div class="foot">A low glow on the channels you pick, laid over the schedule at night.</div>
      <div class="presets"><label><input type="checkbox" data-n="enable" ${n.enable ? "checked" : ""}> Enabled</label></div>
      <div class="presets"><label><input type="checkbox" data-n="follow" ${n.follow ? "checked" : ""}> Follow the moon</label></div>
      ${n.follow ? this._moonInfo() : ""}
      <div class="presets"><span>${n.follow ? "Night hours" : "From"}</span><input type="time" data-n="start" value="${hhmm(n.start)}">
        <span>to</span><input type="time" data-n="end" value="${hhmm(n.end)}"></div>
      <div class="presets"><span>${n.follow ? "Level at full moon" : "Level"}</span><input type="range" min="0" max="30" step="0.5" value="${n.level}" data-n="level" style="flex:1"><span data-lv>${n.level}%</span></div>
      ${n.follow ? `<div class="presets"><span>Never below</span><input type="range" min="0" max="50" step="1" value="${n.moonMin}" data-n="moonmin" style="flex:1"><span data-mm>${n.moonMin}% of that</span></div>` : ""}
      <div class="toggles">${chans.map((c) => `<button class="chip ${n.channels.includes(c) ? "on" : ""}" data-ch="${c}">${LABEL(c)}</button>`).join("")}</div>
      <div class="toggles"><button class="chip on" data-nsave>Save</button><button class="chip" data-ncancel>Cancel</button></div></div>`;
    const q = (sel) => this._card.querySelector(sel);
    const mins = (v) => { const [h, m] = v.split(":").map(Number); return h * 60 + m; };
    q('[data-n=enable]').onchange = (ev) => { n.enable = ev.target.checked; };
    q('[data-n=follow]').onchange = (ev) => { n.follow = ev.target.checked; this._renderNight(); };
    const mm = q('[data-n=moonmin]');
    if (mm) mm.oninput = (ev) => { n.moonMin = Number(ev.target.value); q("[data-mm]").textContent = `${n.moonMin}% of that`; };
    q('[data-n=start]').onchange = (ev) => { if (ev.target.value) n.start = mins(ev.target.value); };
    q('[data-n=end]').onchange = (ev) => { if (ev.target.value) n.end = mins(ev.target.value); };
    q('[data-n=level]').oninput = (ev) => { n.level = Number(ev.target.value); q("[data-lv]").textContent = `${n.level}%`; };
    this._card.querySelectorAll("[data-ch]").forEach((b) => {
      b.onclick = () => {
        const c = b.dataset.ch;
        n.channels = n.channels.includes(c) ? n.channels.filter((x) => x !== c) : [...n.channels, c];
        b.classList.toggle("on");
      };
    });
    q("[data-ncancel]").onclick = () => { this._sheet = null; this._render(); };
    q("[data-nsave]").onclick = async () => {
      if (n.enable && !n.channels.length) { alert("Pick at least one channel."); return; }
      const t = (m) => `${hhmm(m)}:00`;
      try {
        await this._hass.callService("aqua_illumination", "set_night_light", {
          entity_id: this._config.entity, enable: n.enable, start: t(n.start), end: t(n.end),
          level: n.level, channels: n.channels, follow_moon: n.follow, moon_min: n.moonMin });
      } catch (err) { alert(`Could not save: ${err.message || err}`); return; }
      this._sheet = null; this._render();
    };
  }

  // What "follow the moon" will do tonight, from the integration's own calculation.
  _moonInfo() {
    const sched = this._hass.states[this._config.entity];
    const m = (sched && sched.attributes.moon) || {};
    const nice = (k) => (k ? LABEL(k) : "");
    let line;
    if (!m.follow) line = "Save to see tonight's moon.";
    else if (!m.window) line = `${nice(m.phase)} ${m.illumination ?? ""}% lit - the moon isn't up during your night hours, so no glow tonight.`;
    else line = `${nice(m.phase)} ${m.illumination}% lit · moon up ${hhmm(m.window[0])}-${hhmm(m.window[1])} · glow about ${m.level_effective}%`;
    return `<div class="foot" style="margin:2px 0 6px">🌙 ${line}<br>The glow runs only while the moon is up inside your night hours, dimmer near a new moon. The light's own Lunar cycle is switched off while this is on (it would dim twice) and restored afterwards.</div>`;
  }

  // ---- preset import / export -------------------------------------------
  async _exportPresets() {
    const sched = this._hass.states[this._config.entity];
    const saved = (sched && sched.attributes.saved_presets) || {};
    const names = Object.keys(saved);
    if (!names.length) { alert("No saved presets yet - use \"Save as preset…\" first."); return; }
    const presets = {};
    for (const n of names) presets[n] = { ramps: saved[n].ramps };
    const text = JSON.stringify({ aqua_illumination_presets: 1, presets });
    try { await navigator.clipboard.writeText(text); alert(`Copied ${names.length} preset(s) to the clipboard.`); }
    catch (err) { prompt("Copy this text:", text); }
  }

  async _importPresets() {
    const text = prompt("Paste exported presets:");
    if (!text) return;
    const go = (replace) => this._hass.callService("aqua_illumination", "import_presets", {
      entity_id: this._config.entity, data: text, replace });
    try { await go(false); alert("Imported."); }
    catch (err) {
      const msg = String((err && err.message) || err);
      if (/already saved/.test(msg) && confirm(`${msg}\n\nReplace them?`)) {
        try { await go(true); alert("Imported."); } catch (e2) { alert(`Import failed: ${e2.message || e2}`); }
      } else if (!/already saved/.test(msg)) alert(`Import failed: ${msg}`);
    }
  }

  _dur(sec) {
    sec = Math.round(sec);
    if (sec < 90) return `${sec}s`;
    if (sec < 5400) return `${Math.round(sec / 60)} min`;
    return `${(sec / 3600).toFixed(1)} h`;
  }

  _ago(iso) {
    const t = Date.parse(iso);
    return Number.isNaN(t) ? "?" : this._dur(Math.max(0, (Date.now() - t) / 1000));
  }

  _chart(ramps, nowMin, glow, levels) {
    const W = 360, H = 120;
    const x = (t) => (t / 1440) * W;
    const y = (i) => H - (Math.min(i, 1000) / 1000) * (H - 6) - 3;
    let paths = "";
    for (const r of ramps) {
      const pts = r.points || [];
      if (pts.length < 2) continue;
      const d = pts.map((p, n) => `${n ? "L" : "M"}${x(p.time).toFixed(1)},${y(p.intensity).toFixed(1)}`).join(" ");
      paths += `<path d="${d}" fill="none" stroke="${COLORS[r.color] || "#888"}" stroke-width="1.8" opacity="0.9"/>`;
    }
    let grid = "";
    for (let h = 0; h <= 24; h += 6) {
      grid += `<line x1="${x(h * 60)}" x2="${x(h * 60)}" y1="0" y2="${H}" class="grid"/>`
        + `<text x="${x(h * 60) + 2}" y="${H - 2}" class="tick">${String(h).padStart(2, "0")}</text>`;
    }
    // Night glow: its stretches of the day are shaded and drawn dashed.
    let body = paths, shade = "";
    if (glow && glow.start !== glow.end) {
      const spans = glow.start < glow.end ? [[glow.start, glow.end]] : [[glow.start, 1440], [0, glow.end]];
      const rect = ([a, b]) => `<rect x="${x(a)}" y="0" width="${x(b - a)}" height="${H}"/>`;
      const outside = [[0, 1440]].flatMap(() => (glow.start < glow.end
        ? [[0, glow.start], [glow.end, 1440]] : [[glow.end, glow.start]]));
      shade = `<g class="glow">${spans.map(rect).join("")}</g>`;
      body = `<defs><clipPath id="gin">${spans.map(rect).join("")}</clipPath><clipPath id="gout">${outside.map(rect).join("")}</clipPath></defs>`
        + `<g clip-path="url(#gout)">${paths}</g><g clip-path="url(#gin)" stroke-dasharray="4 3">${paths}</g>`;
    }
    const now = nowMin === null ? "" : `<line x1="${x(nowMin)}" x2="${x(nowMin)}" y1="0" y2="${H}" class="now"/>`
      + Object.entries(levels || {}).filter(([, v]) => v > 0).map(([k, v]) =>
        `<circle class="live" cx="${x(nowMin)}" cy="${y(v * 10)}" r="3" fill="${COLORS[k] || "#888"}"/>`).join("");
    return `<svg viewBox="0 0 ${W} ${H}" class="chart">${grid}${shade}${body}${now}</svg>`;
  }

  _nowText(levels) {
    const on = Object.entries(levels).filter(([, v]) => v > 0);
    if (!on.length) return "all channels off";
    return on.map(([k, v]) => `${LABEL(k)} ${v}%`).join(" · ");
  }

  // Channels the DAY schedule itself leaves on at midnight, below their daytime peak.
  _overnight(ramps) {
    return ramps.map((r) => ({ color: r.color, level: valueAt(r.points || [], 0),
      peak: Math.max(0, ...(r.points || []).map((p) => p.intensity)) }))
      .filter((b) => b.level > 0 && b.level < b.peak);
  }

  async _darkenNights() {
    const ramps = this._lastDay || [];
    const found = this._overnight(ramps);
    if (!found.length || !confirm("Set the schedule's overnight levels to zero?")) return;
    const zero = Object.fromEntries(found.map((b) => [b.color, b.level]));
    const dark = ramps.map((r) => ({ color: r.color, points: r.points.map((p) => ({
      time: p.time, intensity: r.color in zero && p.intensity <= zero[r.color] ? 0 : p.intensity })) }));
    const sched = this._hass.states[this._config.entity];
    try {
      await this._hass.callService("aqua_illumination", "set_schedule", {
        entity_id: this._config.entity, name: (sched && sched.state) || "default", ramps: dark });
      this._lastDay = dark;
    } catch (err) { alert(`Could not save: ${err.message || err}`); }
  }

  // ---- acclimation -----------------------------------------------------
  _startAccl() {
    const sched = this._hass.states[this._config.entity];
    const a = (sched && sched.attributes.acclimation) || {};
    this._sheet = { accl: true, enable: !!a.enable, start: a.start_percent ?? 40, days: a.days ?? 28 };
    const s = this._sheet;
    this._card.innerHTML = `<div class="pad">
      <div class="head"><div class="title">Acclimation</div></div>
      <div class="foot">Start the whole schedule dimmer and raise it to full a little each day. Good for new corals.</div>
      <div class="presets"><label><input type="checkbox" data-a="enable" ${s.enable ? "checked" : ""}> Enabled</label></div>
      <div class="presets"><span>Start at</span><input type="range" min="10" max="100" step="5" value="${s.start}" data-a="start" style="flex:1"><span data-sv>${s.start}%</span></div>
      <div class="presets"><span>Over</span><input type="number" min="1" max="180" value="${s.days}" data-a="days" style="width:70px"><span>days</span></div>
      ${a.enable ? `<div class="foot">Today: ${a.level}% of full (started ${a.started}). Changing these keeps the start date.</div>` : ""}
      <div class="toggles"><button class="chip on" data-asave>Save</button><button class="chip" data-acancel>Cancel</button></div></div>`;
    const q = (sel) => this._card.querySelector(sel);
    q("[data-a=enable]").onchange = (ev) => { s.enable = ev.target.checked; };
    q("[data-a=start]").oninput = (ev) => { s.start = Number(ev.target.value); q("[data-sv]").textContent = `${s.start}%`; };
    q("[data-a=days]").onchange = (ev) => { s.days = Math.max(1, Math.min(180, Number(ev.target.value) || 28)); };
    q("[data-acancel]").onclick = () => { this._sheet = null; this._render(); };
    q("[data-asave]").onclick = async () => {
      try {
        await this._hass.callService("aqua_illumination", "set_acclimation", {
          entity_id: this._config.entity, enable: s.enable, start_percent: s.start, days: s.days });
      } catch (err) { alert(`Could not save: ${err.message || err}`); return; }
      this._sheet = null; this._render();
    };
  }

  _slider(c) {
    const st = this._hass.states[c.id];
    if (!st) return "";
    const gone = st.state === "unavailable" || st.state === "unknown";
    const v = gone ? 0 : Number(st.state) || 0;
    const colour = COLORS[c.key] || "#888";
    return `<label class="row">
      <span class="dot" style="background:${colour}"></span>
      <span class="lbl">${LABEL(c.key)}</span>
      <input type="range" min="0" max="100" step="0.5" value="${v}" data-id="${c.id}" ${gone ? "disabled" : ""} style="--c:${colour};--p:${v}%">
      <span class="val">${gone ? "—" : v + "%"}</span>
    </label>`;
  }

  _wire() {
    const call = (d, s, data) => this._hass.callService(d, s, data);
    this._card.querySelectorAll("[data-act]").forEach((b) => {
      b.onclick = () => {
        const a = b.dataset.act;
        if (a === "lock") { this._unlocked = !this._unlocked; this._touch(); this._render(); return; }
        if (a === "schedule") call("switch", "toggle", { entity_id: `switch.${this._prefix}_schedule` });
        if (a === "schedon") call("switch", "turn_on", { entity_id: `switch.${this._prefix}_schedule` });
        if (a === "feed") call("switch", "toggle", { entity_id: `switch.${this._prefix}_night_feeding` });
        if (a === "clock") call("button", "press", { entity_id: `button.${this._prefix}_sync_clock` });
        if (a === "apply") {
          const sel = this._card.querySelector("[data-preset]");
          if (sel && confirm(`Replace the light's schedule with "${sel.value}"?`)) {
            call("select", "select_option", { entity_id: `select.${this._prefix}_schedule_preset`, option: sel.value });
            this._offerSchedule(this._schedIsOn());
          }
        }
        if (a === "save") {
          const name = (prompt("Name for the current schedule:") || "").trim();
          if (!name) return;
          if (BUILTIN_PRESETS.includes(name)) { alert("That name is a built-in preset."); return; }
          call("aqua_illumination", "save_preset", { entity_id: this._config.entity, name });
        }
        if (a === "edit") this._startDesigner();
        if (a === "night") this._startNight();
        if (a === "accl") this._startAccl();
        if (a === "maint") call("switch", "toggle", { entity_id: `switch.${this._prefix}_maintenance_light` });
        if (a === "view") call("switch", "toggle", { entity_id: `switch.${this._prefix}_viewing_light` });
        if (a === "storm") call("button", "press", { entity_id: `button.${this._prefix}_lightning_storm` });
        if (a === "darken") this._darkenNights();
        if (a === "off") {
          const sw = this._e("switch", "lights_off");
          if (sw && sw.state === "on") { call("aqua_illumination", "cancel_lights_off", { entity_id: this._config.entity }); return; }
          const txt = prompt("Lights off for how many minutes? (blank = until you resume)", "30");
          if (txt === null) return;
          const mins = parseFloat(txt);
          call("aqua_illumination", "lights_off", Object.assign({ entity_id: this._config.entity }, mins > 0 ? { duration: mins } : {}));
        }
        if (a === "export") this._exportPresets();
        if (a === "import") this._importPresets();
      };
    });
    this._card.querySelectorAll("input[type=range]").forEach((inp) => {
      const val = inp.parentElement.querySelector(".val");
      inp.oninput = () => { this._dragging = true; val.textContent = `${inp.value}%`; inp.style.setProperty("--p", `${inp.value}%`); };
      inp.onchange = () => {
        call("number", "set_value", { entity_id: inp.dataset.id, value: Number(inp.value) });
        this._dragging = false;
      };
    });
  }
}

AquaIlluminationCard.css = `
  .pad{padding:14px 16px}
  .head{display:flex;justify-content:space-between;align-items:baseline}
  .title{font-size:1.15em;font-weight:600}
  .meta{opacity:.7}
  .warn{color:var(--error-color,#c33);margin:6px 0}
  .off{opacity:.4;pointer-events:none}
  .glow rect{fill:var(--primary-color,#03a9f4);opacity:.12}
  .live{stroke:var(--card-background-color,#fff);stroke-width:1}
  .nowline{margin-top:4px}
  .baked{margin-top:4px}
  .locked{opacity:.7;pointer-events:none}
  .lockbtn{margin-left:6px;padding:2px 12px}
  .meta{display:flex;align-items:center;flex-wrap:wrap;justify-content:flex-end;gap:2px 6px}
  .presets{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0 0}
  .presets select{background:var(--card-background-color);color:inherit;border:1px solid var(--divider-color,#888);border-radius:8px;padding:4px 6px;font:inherit}
  .chip[disabled]{opacity:.4;cursor:default}
  .edit{touch-action:none;cursor:crosshair}
  .toggles{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
  .chip{border:1px solid var(--divider-color,#888);background:none;color:inherit;border-radius:14px;padding:4px 12px;cursor:pointer;font:inherit}
  .chip.on{background:var(--primary-color);color:var(--text-primary-color,#fff);border-color:var(--primary-color)}
  .chart{width:100%;height:auto;background:var(--secondary-background-color,#0001);border-radius:8px}
  .grid{stroke:var(--divider-color,#8884);stroke-width:.5}
  .tick{font-size:8px;fill:var(--secondary-text-color,#888)}
  .now{stroke:var(--primary-color);stroke-width:1;stroke-dasharray:3 2}
  .sliders{margin-top:10px;display:grid;gap:4px}
  .row{display:grid;grid-template-columns:12px 92px 1fr 48px;align-items:center;gap:8px}
  .dot{width:10px;height:10px;border-radius:50%}
  .val{text-align:right;font-variant-numeric:tabular-nums}
  input[type=range]{width:100%;-webkit-appearance:none;appearance:none;height:6px;border-radius:3px;outline:none;margin:6px 0;
    background:linear-gradient(to right,var(--c,var(--primary-color,#888)) var(--p,0%),var(--divider-color,#8885) var(--p,0%))}
  input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:16px;height:16px;border-radius:50%;cursor:pointer;
    background:var(--c,var(--primary-color,#888));border:2px solid var(--card-background-color,#fff);box-shadow:0 0 3px #0007}
  input[type=range]::-moz-range-thumb{width:12px;height:12px;border-radius:50%;cursor:pointer;
    background:var(--c,var(--primary-color,#888));border:2px solid var(--card-background-color,#fff);box-shadow:0 0 3px #0007}
  input[type=range]::-moz-range-track{background:transparent}
  input[type=range]:disabled{opacity:.4}
  .foot{margin-top:8px;font-size:.8em;opacity:.6}
`;

class AquaIlluminationCardEditor extends HTMLElement {
  setConfig(config) { this._config = config; this._draw(); }
  set hass(hass) { this._hass = hass; this._draw(); }
  _draw() {
    if (!this._hass || !this._config) return;
    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.computeLabel = (sch) => ({ entity: "Light (its 'Schedule data' sensor)", name: "Name (optional)", always_unlocked: "Always allow changes (no Edit lock)" }[sch.name] || sch.name);
      this._form.addEventListener("value-changed", (ev) => {
        const cfg = Object.assign({}, this._config, ev.detail.value);
        if (!cfg.name) delete cfg.name;
        if (!cfg.always_unlocked) delete cfg.always_unlocked;
        this._config = cfg;
        this.dispatchEvent(new CustomEvent("config-changed", { detail: { config: cfg }, bubbles: true, composed: true }));
      });
      this.appendChild(this._form);
    }
    this._form.hass = this._hass;
    this._form.schema = [
      { name: "entity", required: true, selector: { entity: { domain: "sensor", integration: "aqua_illumination" } } },
      { name: "name", selector: { text: {} } },
      { name: "always_unlocked", selector: { boolean: {} } },
    ];
    this._form.data = this._config;
  }
}

customElements.define("aqua-illumination-card", AquaIlluminationCard);
customElements.define("aqua-illumination-card-editor", AquaIlluminationCardEditor);
window.customCards = window.customCards || [];
window.customCards.push({
  type: "aqua-illumination-card",
  name: "Aqua Illumination",
  description: "Schedule chart, live channel levels and controls for an AI Prime light",
});

/* AI pump card - timeline and step editor in the style of the Jebao pump card.
 *
 *   type: custom:aqua-illumination-pump-card
 *   entity: sensor.ai_pump_1122_program    # the pump's "Program" sensor
 *
 * View-only until "Edit" is pressed (always_unlocked: true removes the lock).
 */
const pumpEsc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// Preview only: mirrors program.py, which validates whatever is saved.
const pumpPeriods = (prog) => {
  const total = prog.steps.reduce((a, s) => a + s.minutes, 0);
  if (!prog.steps.length || prog.steps.some((s) => !(s.minutes >= 1))) return { error: "Each step needs a length." };
  if (!prog.repeat && total > 1440) return { error: `The steps add up to ${(total / 60).toFixed(1)} h - more than a day.` };
  const limit = prog.repeat ? 1440 : total;
  const periods = [];
  for (let i = 0, cursor = prog.start, placed = 0; placed < limit; i++) {
    const step = prog.steps[i % prog.steps.length];
    const len = Math.min(step.minutes, limit - placed);
    const a = cursor % 1440, b = a + len;
    for (const [s, e] of b <= 1440 ? [[a, b]] : [[a, 1440], [0, b - 1440]]) periods.push({ start: s, end: e, flow: step.flow });
    cursor += len; placed += len;
    if (periods.length > 96) return { error: "Too many periods - use longer steps." };
  }
  return { periods };
};

class AquaPumpCard extends HTMLElement {
  setConfig(config) {
    if (!config.entity || !config.entity.startsWith("sensor.")) throw new Error("Set 'entity' to the pump's 'Program' sensor");
    this._config = config;
    this._prefix = config.entity.split(".")[1].replace(/_program$/, "");
    if (!this._root) {
      this._root = this.attachShadow({ mode: "open" });
      this._root.innerHTML = `<style>${AquaIlluminationCard.css}${AquaPumpCard.css}</style><ha-card></ha-card>`;
      this._card = this._root.querySelector("ha-card");
    }
  }

  getCardSize() { return 6; }
  static getStubConfig(hass) {
    const found = hass && Object.keys(hass.states || {}).find((id) => id.startsWith("sensor.") && id.endsWith("_program")
      && hass.states[id].attributes && "periods" in hass.states[id].attributes);
    return { entity: found || "sensor.ai_pump_program" };
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._edit) this._render();  // never redraw under someone's typing
  }

  _locked() { return this._config.always_unlocked !== true && !this._unlocked; }

  _render() {
    const st = this._hass.states[this._config.entity];
    if (!st) { this._card.innerHTML = `<div class="pad warn">Entity ${pumpEsc(this._config.entity)} not found</div>`; return; }
    if (this._edit) { this._renderEditor(); return; }
    const a = st.attributes, locked = this._locked(), inert = locked ? " inert" : "", lk = locked ? " locked" : "";
    const title = this._config.name || (a.friendly_name || "Pump").replace(/ Program$/, "");
    const status = a.hold ? { feed: "Feeding", off: "Off", flow: "Manual flow" }[a.hold.kind] : a.target_flow != null ? "Running program" : "On its own schedule";
    const until = a.hold && a.hold.until ? ` until ${new Date(a.hold.until).toTimeString().slice(0, 5)}` : "";
    this._card.innerHTML = `<div class="pad">
      <div class="head"><div class="title">${pumpEsc(title)}</div>
        <div class="meta">${a.online ? `${a.flow}% · ${a.rpm} rpm` : ""}
          ${this._config.always_unlocked === true ? "" : `<button class="chip lockbtn ${locked ? "" : "on"}" data-act="lock">${locked ? "Edit" : "Done"}</button>`}</div></div>
      ${a.online ? "" : `<div class="warn">⚠ Pump out of reach - close the myAI app and check Bluetooth range</div>`}
      ${a.last_command_ok === false ? `<div class="warn">⚠ The pump did not take the last command</div>` : ""}
      <div class="foot">${status}${until}</div>
      ${this._timeline(a.periods || [])}
      <div class="toggles${lk}"${inert}>
        <button class="chip ${a.enabled ? "on" : ""}" data-act="sched">Schedule ${a.enabled ? "on" : "off"}</button>
        <button class="chip" data-act="program">${a.program ? "Edit program" : "Build program"}</button>
      </div>
      <div class="toggles${lk}"${inert}>
        <button class="chip" data-act="feed">Feed</button>
        <button class="chip" data-act="off">Off</button>
        <button class="chip" data-act="full">Full flow</button>
        <button class="chip ${a.hold ? "on" : ""}" data-act="resume">Resume</button>
      </div></div>`;
    this._card.querySelectorAll("[data-act]").forEach((b) => { b.onclick = () => this._act(b.dataset.act, a); });
  }

  async _call(domain, service, data) {
    try { await this._hass.callService(domain, service, data); return true; }
    catch (err) { alert(err.message || String(err)); return false; }
  }

  _act(act, a) {
    if (act === "lock") { this._unlocked = !this._unlocked; this._render(); return; }
    if (act === "sched") this._call("switch", "toggle", { entity_id: `switch.${this._prefix}_schedule` });
    if (["feed", "off", "resume"].includes(act)) this._call("button", "press", { entity_id: `button.${this._prefix}_${act}` });
    if (act === "full") this._call("button", "press", { entity_id: `button.${this._prefix}_full_flow` });
    if (act === "program") {
      const p = a.program || { start: 480, repeat: false, steps: [{ flow: 80, minutes: 240 }, { flow: 40, minutes: 360 }] };
      this._edit = { start: p.start, repeat: p.repeat, steps: p.steps.map((s) => ({ ...s })) };
      this._renderEditor();
    }
  }

  _timeline(periods) {
    const now = new Date(), mins = now.getHours() * 60 + now.getMinutes();
    const bars = periods.map((p) => `<rect class="bar" x="${p.start}" y="${100 - p.flow}" width="${Math.max(1, p.end - p.start)}" height="${p.flow}"><title>${hhmm(p.start)}-${p.end === 1440 ? "24:00" : hhmm(p.end)} · ${p.flow}%</title></rect>`).join("");
    return `<svg viewBox="0 0 1440 100" preserveAspectRatio="none" class="chart bars">
      ${[360, 720, 1080].map((x) => `<line class="grid" x1="${x}" x2="${x}" y1="0" y2="100"/>`).join("")}${bars}
      <line class="now" x1="${mins}" x2="${mins}" y1="0" y2="100"/></svg>
      <div class="ticks"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>`;
  }

  _renderEditor() {
    const e = this._edit, preview = pumpPeriods(e);
    this._card.innerHTML = `<div class="pad">
      <div class="head"><div class="title">Pump program</div></div>
      <div class="presets"><span>Start</span><input type="time" data-f="start" value="${hhmm(e.start)}">
        <label><input type="checkbox" data-f="repeat" ${e.repeat ? "checked" : ""}> Repeat all day</label></div>
      ${e.steps.map((s, i) => `<div class="step" data-step="${i}">
        <div class="presets"><b>${i + 1}</b><input type="range" min="10" max="100" step="5" value="${s.flow}" data-f="flow" style="--p:${s.flow}%;flex:1"><span data-v>${s.flow}%</span></div>
        <div class="presets"><input type="number" min="0" max="24" data-f="hours" value="${Math.floor(s.minutes / 60)}"><span>h</span>
          <input type="number" min="0" max="59" data-f="mins" value="${s.minutes % 60}"><span>min</span>
          <button class="chip" data-s="up" ${i ? "" : "disabled"}>↑</button><button class="chip" data-s="down" ${i < e.steps.length - 1 ? "" : "disabled"}>↓</button>
          <button class="chip" data-s="del" ${e.steps.length > 1 ? "" : "disabled"}>✕</button></div></div>`).join("")}
      <div class="presets"><button class="chip" data-s="add">+ Step</button></div>
      ${preview.error ? `<div class="warn">${preview.error}</div>` : this._timeline(preview.periods)}
      <div class="foot">Flows are 10-100%. Outside the program the pump follows its own schedule.</div>
      <div class="toggles"><button class="chip on" data-s="save" ${preview.error ? "disabled" : ""}>Save</button>
        <button class="chip" data-s="cancel">Cancel</button>
        <button class="chip" data-s="clear">Delete program</button></div></div>`;
    this._card.querySelectorAll("[data-f]").forEach((el) => {
      const row = el.closest("[data-step]"), step = row && e.steps[Number(row.dataset.step)];
      const f = el.dataset.f;
      if (f === "flow") el.oninput = () => {
        step.flow = Number(el.value);
        el.style.setProperty("--p", `${el.value}%`);
        row.querySelector("[data-v]").textContent = `${el.value}%`;
      };
      el.onchange = () => {
        if (f === "start" && el.value) { const [h, m] = el.value.split(":").map(Number); e.start = h * 60 + m; }
        if (f === "repeat") e.repeat = el.checked;
        if (f === "hours" || f === "mins") {
          const n = (k) => Math.max(0, Number(row.querySelector(`[data-f=${k}]`).value) || 0);
          step.minutes = Math.min(1440, n("hours") * 60 + n("mins"));
        }
        this._renderEditor();
      };
    });
    this._card.querySelectorAll("[data-s]").forEach((b) => {
      b.onclick = async () => {
        const s = b.dataset.s, row = b.closest("[data-step]"), i = row ? Number(row.dataset.step) : -1;
        const close = () => { this._edit = null; this._render(); };
        if (s === "add") e.steps.push({ flow: e.steps[e.steps.length - 1].flow, minutes: 60 });
        if (s === "del") e.steps.splice(i, 1);
        if (s === "up") [e.steps[i - 1], e.steps[i]] = [e.steps[i], e.steps[i - 1]];
        if (s === "down") [e.steps[i + 1], e.steps[i]] = [e.steps[i], e.steps[i + 1]];
        if (s === "cancel") return close();
        if (s === "clear") {
          if (confirm("Delete the program? The pump goes back to its own schedule.")
            && await this._call("aqua_illumination", "clear_program", { entity_id: this._config.entity })) close();
          return;
        }
        if (s === "save") {
          if (await this._call("aqua_illumination", "set_program", {
            entity_id: this._config.entity, start: `${hhmm(e.start)}:00`, repeat: e.repeat, steps: e.steps })) close();
          return;
        }
        this._renderEditor();
      };
    });
  }
}

AquaPumpCard.css = `
  .bars{height:90px}
  .bar{fill:var(--primary-color,#03a9f4);opacity:.75}
  .ticks{display:flex;justify-content:space-between;font-size:.7em;opacity:.6}
  .step{border-top:1px solid var(--divider-color,#8884);padding:4px 0}
  input[type=number]{width:52px}
`;

customElements.define("aqua-illumination-pump-card", AquaPumpCard);
window.customCards.push({
  type: "aqua-illumination-pump-card",
  name: "Aqua Illumination pump",
  description: "Program timeline and controls for an AI pump",
});
