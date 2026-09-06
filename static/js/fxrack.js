/* The FX rack: doubled lanes and the effects on them.
 *
 * This replaces a panel that was inserted into the mixer column under its
 * lane. That column is a ~500px scrolling strip holding ~770px of lanes, so
 * the panel for anything below the third stem opened underneath the fold: the
 * switch lit up and the controls were nowhere to be seen. It also had no way
 * to express "another delay" -- three fixed sliders is not a chain.
 *
 * So the rack is one panel, at the bottom, always in view, with a tab per
 * doubled lane and an ordered chain per tab. One panel also makes the
 * duplicate-panel bug structurally impossible rather than merely fixed.
 */

import * as state from "./state.js";
import { EFFECTS } from "./laneDouble.js";

const panel = document.getElementById("fx-rack");
const tabsEl = document.getElementById("fxrack-tabs");
const bodyEl = document.getElementById("fxrack-body");
const closeBtn = document.getElementById("fxrack-close");
const collapseBtn = document.getElementById("fxrack-collapse");
const summaryEl = document.getElementById("fxrack-summary");

// Collapsed is a view state, not an audio state: the effects carry on. It is
// remembered because someone who wants the neck and the tab to have the room
// wants that every time, not once.
const COLLAPSE_KEY = "stemdeck.fxrack.collapsed";
let collapsed = (() => {
  try { return localStorage.getItem(COLLAPSE_KEY) === "1"; } catch { return false; }
})();

const HARMONIES = [
  { semitones: -5, label: "5th ↓" },
  { semitones: -4, label: "3rd ↓" },
  { semitones: -3, label: "♭3 ↓" },
  { semitones: 0, label: "unison" },
  { semitones: 3, label: "♭3" },
  { semitones: 4, label: "3rd" },
  { semitones: 5, label: "4th" },
];

const engine = () => state.audioEngine;
const doubled = () => engine()?.listDoubles?.() ?? [];
let selected = null;

// ── remembering a chain ──────────────────────────────────────────────────────
//
// Switching the chip off used to throw the chain away, so switching it back on
// gave you a fresh chorus and the work was gone. A double is a live audio graph
// and cannot simply be paused, so instead the *description* of it is kept here
// and replayed when it comes back. That is also what makes a Save button
// unnecessary: there is no moment at which the rack holds something that is not
// already written down.
//
// Keyed by job, so two tracks do not inherit each other's effects, and held in
// localStorage so a reload does not lose them either.
const SAVE_KEY = "stemdeck.fx.chains";
const MAX_JOBS = 12;

let jobId = null;
/** name -> {pitch, level, effects: [{type, params}]} for the current job. */
let saved = new Map();

const readStore = () => {
  try { return JSON.parse(localStorage.getItem(SAVE_KEY) || "{}") || {}; } catch { return {}; }
};

function persist() {
  if (!jobId) return;
  try {
    const store = readStore();
    if (saved.size) store[jobId] = Object.fromEntries(saved);
    else delete store[jobId];
    // Oldest-first eviction: the object keeps insertion order, and a job whose
    // chains were last touched longest ago is the one to forget.
    const keys = Object.keys(store);
    for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_JOBS))) delete store[stale];
    localStorage.setItem(SAVE_KEY, JSON.stringify(store));
  } catch { /* private window, or storage full: the session still works */ }
}

/** Write down whatever the rack currently holds for one lane. */
function remember(name) {
  const info = engine()?.getDouble?.(name);
  if (!info) return;
  saved.set(name, {
    pitch: info.pitch,
    level: info.level,
    effects: info.effects.map((e) => ({ type: e.type, params: { ...e.params } })),
  });
  persist();
}

function loadSaved(id) {
  jobId = id || null;
  saved = new Map(Object.entries((jobId && readStore()[jobId]) || {}));
}

const laneRow = (name) => document.querySelector(`.lane-header[data-stem="${CSS.escape(name)}"]`);
const pretty = (name) => name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// ── rendering ────────────────────────────────────────────────────────────────

// A slider drag fires on every pixel; writing to localStorage that often is
// pointless. The audio still changes immediately -- only the note of it waits.
let rememberTimer = 0;
function rememberSoon(name) {
  clearTimeout(rememberTimer);
  rememberTimer = setTimeout(() => remember(name), 250);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function slider({ label, min, max, step, value, onInput }) {
  const wrap = el("label", "fxrack-slider");
  wrap.append(el("span", null, label));
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.addEventListener("input", () => onInput(Number(input.value)));
  wrap.append(input);
  return wrap;
}

function renderTabs() {
  tabsEl.replaceChildren();
  for (const name of doubled()) {
    const tab = el("button", "fxrack-tab", pretty(name));
    tab.type = "button";
    tab.classList.toggle("on", name === selected);
    tab.addEventListener("click", () => {
      selected = name;
      render();
    });
    tabsEl.append(tab);
  }
}

function effectCard(name, fx) {
  const card = el("div", "fxrack-card");
  const head = el("div", "fxrack-card-head");
  head.append(el("span", "fxrack-card-title", EFFECTS[fx.type]?.label ?? fx.type));
  const kill = el("button", "fxrack-card-remove", "×");
  kill.type = "button";
  kill.title = `Remove this ${EFFECTS[fx.type]?.label ?? fx.type}`;
  kill.addEventListener("click", () => {
    engine()?.removeEffect?.(name, fx.id);
    remember(name);
    render();
  });
  head.append(kill);
  card.append(head);
  card.title = EFFECTS[fx.type]?.blurb ?? "";

  for (const p of EFFECTS[fx.type]?.params ?? []) {
    card.append(
      slider({
        ...p,
        value: fx.params[p.key] ?? p.value,
        onInput: (v) => {
          engine()?.setEffect?.(name, fx.id, { [p.key]: v });
          rememberSoon(name);
        },
      }),
    );
  }
  return card;
}

function render() {
  if (!panel) return;
  const names = doubled();
  if (!names.length) {
    panel.hidden = true;
    selected = null;
    syncChips();
    announceLayout();
    return;
  }
  if (!names.includes(selected)) selected = names[0];
  panel.hidden = false;

  panel.classList.toggle("collapsed", collapsed);
  collapseBtn?.setAttribute("aria-expanded", String(!collapsed));
  collapseBtn?.setAttribute(
    "title",
    collapsed ? "Show the rack" : "Collapse the rack — the effects keep playing",
  );
  if (summaryEl) summaryEl.textContent = names.map(pretty).join(", ");

  renderTabs();
  bodyEl.replaceChildren();
  if (collapsed) {
    syncChips();
    announceLayout();
    return;
  }

  const info = engine()?.getDouble?.(selected);
  if (!info) return;

  // Left: what the double *is* — how loud, and at what interval.
  const voice = el("div", "fxrack-voice");
  voice.append(el("div", "fxrack-legend", "Double of " + pretty(selected)));
  const harmony = el("div", "fxrack-harmony");
  for (const h of HARMONIES) {
    const b = el("button", "fxrack-interval", h.label);
    b.type = "button";
    b.classList.toggle("on", info.pitch === h.semitones);
    if (h.semitones !== 0 && engine()?.supportsPitchShift && !engine().supportsPitchShift()) {
      b.disabled = true;
      b.title = "Needs the pitch-shift worklet, which did not load";
    }
    b.addEventListener("click", () => {
      engine()?.setDouble?.(selected, { pitch: h.semitones });
      remember(selected);
      render();
    });
    harmony.append(b);
  }
  voice.append(harmony);
  voice.append(
    slider({
      label: "Level",
      min: 0,
      max: 1.4,
      step: 0.02,
      value: info.level,
      onInput: (v) => {
        engine()?.setDouble?.(selected, { level: v });
        rememberSoon(selected);
      },
    }),
  );
  const drop = el("button", "fxrack-drop", "Remove double");
  drop.type = "button";
  drop.addEventListener("click", () => {
    // An explicit Remove means forget it, unlike the chip, which only
    // switches it off.
    engine()?.removeDouble?.(selected);
    saved.delete(selected);
    persist();
    selected = null;
    render();
  });
  voice.append(drop);
  bodyEl.append(voice);

  // Right: the chain, in order, however many of whatever you like.
  const chain = el("div", "fxrack-chain");
  for (const fx of info.effects) chain.append(effectCard(selected, fx));

  const add = el("div", "fxrack-add");
  add.append(el("span", "fxrack-add-label", "Add"));
  for (const [type, spec] of Object.entries(EFFECTS)) {
    const b = el("button", "fxrack-add-btn", spec.label);
    b.type = "button";
    b.title = spec.blurb;
    b.addEventListener("click", () => {
      engine()?.addEffect?.(selected, type);
      remember(selected);
      render();
    });
    add.append(b);
  }
  chain.append(add);
  bodyEl.append(chain);

  syncChips();
  announceLayout();
}

// The bass view shares this column and sizes itself to what is left, so it has
// to be told when the rack appears, collapses or goes. Its own box never
// changes, which is why watching for it does not work.
function announceLayout() {
  window.dispatchEvent(new CustomEvent("stemdeck:layout"));
}

// ── the switch on each lane ──────────────────────────────────────────────────

function syncChips() {
  const on = new Set(doubled());
  for (const chip of document.querySelectorAll(".fx-chip")) {
    const name = chip.closest(".lane-header")?.dataset.stem;
    chip.classList.toggle("on", on.has(name));
    chip.setAttribute("aria-pressed", String(on.has(name)));
    // A lane that is switched off but has a chain waiting is worth marking:
    // otherwise the only way to find out is to switch it on.
    const waiting = !on.has(name) && saved.has(name);
    chip.classList.toggle("has-saved", waiting);
    chip.title = waiting
      ? "Switch the saved effects back on"
      : "Double this stem and put effects on the copy";
  }
}

function mountChips() {
  const eng = engine();
  for (const row of document.querySelectorAll(".lane-header[data-stem]")) {
    const name = row.dataset.stem;
    if (!name || row.classList.contains("unavailable")) continue;
    const host = row.querySelector(".lane-name-vu") || row;
    let chip = host.querySelector(".fx-chip");
    if (!chip) {
      chip = el("button", "fx-chip", "FX");
      chip.type = "button";
      chip.title = "Double this stem and put effects on the copy";
      chip.addEventListener("click", (event) => {
        event.stopPropagation();
        const e = engine();
        if (!e?.addDouble) return;
        if (e.hasDouble(name)) {
          // Write it down before it is torn down, so the switch is a switch
          // and not a delete.
          remember(name);
          e.removeDouble(name);
        } else {
          e.addDouble(name, saved.get(name) ?? undefined);
          selected = name;
          remember(name);
        }
        render();
      });
      host.append(chip);
    }
    chip.disabled = !eng?.canDouble?.(name);
  }
  syncChips();
}

collapseBtn?.addEventListener("click", () => {
  collapsed = !collapsed;
  try { localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0"); } catch { /* not available */ }
  render();
});

closeBtn?.addEventListener("click", () => {
  // Closing the rack switches the doubles off; it does not throw the chains
  // away. Every chip lights again with what it had.
  for (const name of doubled()) {
    remember(name);
    engine()?.removeDouble?.(name);
  }
  render();
});

const host = document.querySelector(".mixer-column") || document.getElementById("mixer");
if (host) new MutationObserver(mountChips).observe(host, { childList: true, subtree: true });
mountChips();
render();

// A new track means a new engine, and every double went with the old one. The
// stems take a few seconds to decode, so the switches are re-checked as the
// engine comes up rather than once while it is still empty.
window.addEventListener("stemdeck:job-loaded", (event) => {
  loadSaved(event?.detail?.jobId);
  selected = null;
  render();
  for (const delay of [0, 600, 1500, 3000, 6000, 10000]) {
    setTimeout(() => { mountChips(); render(); }, delay);
  }
});
