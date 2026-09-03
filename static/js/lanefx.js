/* Double a lane and put effects on the copy.
 *
 * The engine does the doubling as a post-fader send onto a different semitone
 * bus (see audioEngine.js); this is the panel that drives it. It mounts into
 * the mixer column, which -- unlike the waveform layer -- is a plain scrolling
 * stack of rows, so an inserted panel sits under its lane without disturbing
 * anything below it.
 */

import * as state from "./state.js";

// What the worklet can actually reach. It offers one input per semitone from
// -6 to +6, so a fifth *above* (+7) is out of range -- but -5 is the same
// pitch class an octave down, and a low fifth is a real voicing rather than a
// consolation prize.
const HARMONIES = [
  { semitones: -5, label: "5th ↓", title: "A fifth below" },
  { semitones: -4, label: "3rd ↓", title: "A major third below" },
  { semitones: -3, label: "♭3 ↓", title: "A minor third below" },
  { semitones: 0, label: "unison", title: "No transpose — the double thickens the part" },
  { semitones: 3, label: "♭3", title: "A minor third above" },
  { semitones: 4, label: "3rd", title: "A major third above" },
  { semitones: 5, label: "4th", title: "A fourth above" },
];

const SLIDERS = [
  { key: "level", label: "Level", min: 0, max: 1.4, step: 0.02, value: 0.7 },
  { key: "chorus", label: "Chorus", min: 0, max: 1, step: 0.02, value: 0.35 },
  { key: "drive", label: "Growl", min: 0, max: 1, step: 0.02, value: 0 },
  { key: "delay", label: "Delay", min: 0, max: 1, step: 0.02, value: 0 },
];

const panels = new Map();   // stem name -> panel element

const engine = () => state.audioEngine;

function laneRow(name) {
  return document.querySelector(`.lane-header[data-stem="${CSS.escape(name)}"]`);
}

function close(name) {
  engine()?.removeDouble?.(name);
  panels.get(name)?.remove();
  panels.delete(name);
  syncChip(name);
}

function open(name) {
  const eng = engine();
  const row = laneRow(name);
  if (!eng?.addDouble || !row) return;

  const settings = Object.fromEntries(SLIDERS.map((s) => [s.key, s.value]));
  eng.addDouble(name, settings);
  eng.setDouble(name, { pitch: 0 });

  const panel = document.createElement("div");
  panel.className = "lanefx";
  panel.dataset.stem = name;

  const harmony = document.createElement("div");
  harmony.className = "lanefx-harmony";
  for (const h of HARMONIES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "lanefx-interval";
    b.textContent = h.label;
    b.title = h.title;
    if (h.semitones === 0) b.classList.add("on");
    if (h.semitones !== 0 && eng.supportsPitchShift && !eng.supportsPitchShift()) {
      b.disabled = true;
      b.title = "Needs the pitch-shift worklet, which did not load";
    }
    b.addEventListener("click", () => {
      for (const other of harmony.children) other.classList.remove("on");
      b.classList.add("on");
      engine()?.setDouble?.(name, { pitch: h.semitones });
    });
    harmony.appendChild(b);
  }
  panel.appendChild(harmony);

  for (const s of SLIDERS) {
    const wrap = document.createElement("label");
    wrap.className = "lanefx-slider";
    const label = document.createElement("span");
    label.textContent = s.label;
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(s.min);
    input.max = String(s.max);
    input.step = String(s.step);
    input.value = String(s.value);
    input.addEventListener("input", () => {
      engine()?.setDouble?.(name, { [s.key]: Number(input.value) });
    });
    wrap.append(label, input);
    panel.appendChild(wrap);
  }

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "lanefx-remove";
  remove.textContent = "Remove";
  remove.title = "Delete the doubled lane";
  remove.addEventListener("click", () => close(name));
  panel.appendChild(remove);

  row.insertAdjacentElement("afterend", panel);
  panels.set(name, panel);
  syncChip(name);
}

function syncChip(name) {
  const chip = laneRow(name)?.querySelector(".fx-chip");
  if (!chip) return;
  const on = panels.has(name);
  chip.classList.toggle("on", on);
  chip.setAttribute("aria-pressed", String(on));
}

/** Put an FX switch on every lane that can carry one, and keep it there. */
function mount() {
  const eng = engine();
  for (const row of document.querySelectorAll(".lane-header[data-stem]")) {
    const name = row.dataset.stem;
    if (!name || row.classList.contains("unavailable")) continue;
    const host = row.querySelector(".lane-name-vu") || row;
    let chip = host.querySelector(".fx-chip");
    if (!chip) {
      chip = document.createElement("button");
      chip.type = "button";
      chip.className = "fx-chip";
      chip.textContent = "FX";
      chip.title = "Double this stem and put effects on the copy";
      chip.addEventListener("click", (event) => {
        event.stopPropagation();
        if (panels.has(name)) close(name);
        else open(name);
      });
      host.appendChild(chip);
    }
    chip.disabled = !eng?.canDouble?.(name);
    // A panel whose row was rebuilt has been orphaned: drop it rather than
    // leaving a control floating over the wrong lane.
    const panel = panels.get(name);
    if (panel && panel.previousElementSibling !== row) {
      panel.remove();
      panels.delete(name);
      engine()?.removeDouble?.(name);
    }
    syncChip(name);
  }
}

const host = document.querySelector(".mixer-column") || document.getElementById("mixer");
if (host) new MutationObserver(mount).observe(host, { childList: true, subtree: true });
mount();

// A new track means a new engine, so every double went with the old one.
// The engine also takes a few seconds to fetch and decode its stems, and until
// it has there is nothing to double -- so the switches are re-checked as it
// comes up rather than once, immediately, while it is still empty.
window.addEventListener("stemdeck:job-loaded", () => {
  for (const [name, panel] of panels) {
    panel.remove();
    syncChip(name);
  }
  panels.clear();
  for (const delay of [0, 600, 1500, 3000, 6000, 10000]) setTimeout(mount, delay);
});
