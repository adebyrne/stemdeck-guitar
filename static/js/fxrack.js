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

const laneRow = (name) => document.querySelector(`.lane-header[data-stem="${CSS.escape(name)}"]`);
const pretty = (name) => name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// ── rendering ────────────────────────────────────────────────────────────────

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
        onInput: (v) => engine()?.setEffect?.(name, fx.id, { [p.key]: v }),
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
    return;
  }
  if (!names.includes(selected)) selected = names[0];
  panel.hidden = false;

  renderTabs();
  bodyEl.replaceChildren();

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
      onInput: (v) => engine()?.setDouble?.(selected, { level: v }),
    }),
  );
  const drop = el("button", "fxrack-drop", "Remove double");
  drop.type = "button";
  drop.addEventListener("click", () => {
    engine()?.removeDouble?.(selected);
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
      render();
    });
    add.append(b);
  }
  chain.append(add);
  bodyEl.append(chain);

  syncChips();
}

// ── the switch on each lane ──────────────────────────────────────────────────

function syncChips() {
  const on = new Set(doubled());
  for (const chip of document.querySelectorAll(".fx-chip")) {
    const name = chip.closest(".lane-header")?.dataset.stem;
    chip.classList.toggle("on", on.has(name));
    chip.setAttribute("aria-pressed", String(on.has(name)));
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
        if (e.hasDouble(name)) e.removeDouble(name);
        else {
          e.addDouble(name);
          selected = name;
        }
        render();
      });
      host.append(chip);
    }
    chip.disabled = !eng?.canDouble?.(name);
  }
  syncChips();
}

closeBtn?.addEventListener("click", () => {
  for (const name of doubled()) engine()?.removeDouble?.(name);
  render();
});

const host = document.querySelector(".mixer-column") || document.getElementById("mixer");
if (host) new MutationObserver(mountChips).observe(host, { childList: true, subtree: true });
mountChips();
render();

// A new track means a new engine, and every double went with the old one. The
// stems take a few seconds to decode, so the switches are re-checked as the
// engine comes up rather than once while it is still empty.
window.addEventListener("stemdeck:job-loaded", () => {
  selected = null;
  render();
  for (const delay of [0, 600, 1500, 3000, 6000, 10000]) {
    setTimeout(() => { mountChips(); render(); }, delay);
  }
});
