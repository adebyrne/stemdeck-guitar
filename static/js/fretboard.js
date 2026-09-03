/* The neck, lit by the transcription, in the sidebar's dead space.
 *
 * The TAB lane says which note and when. This says *where* — and where is the
 * thing a player actually has to solve. A number on a line still has to be
 * translated into a position on the neck; a lit dot is the position.
 *
 * Drawn nut-at-the-top, strings E A D G left to right: the standard chord-box
 * orientation, and the one that matches looking down at your own bass. Frets
 * run down the panel because the space it fills is taller than it is wide.
 */

import * as state from "./state.js";
import * as tabData from "./tabData.js";

const panel = document.getElementById("fretboard");
const canvas = document.getElementById("fretboard-canvas");
const readout = document.getElementById("fretboard-readout");
const prompt = document.getElementById("fretboard-prompt");
const promptBtn = document.getElementById("fretboard-load");

// Left to right on the diagram. tab.js indexes strings from the G side (index
// 0 = G, as tab is written), so the two orders are mirror images: index 3 (E)
// is the leftmost column here.
const STRING_NAMES = ["E", "A", "D", "G"];
const OPEN_MIDI = [28, 33, 38, 43];
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const SINGLE_DOTS = [3, 5, 7, 9, 15, 17, 19, 21];
const DOUBLE_DOTS = [12, 24];
// How far ahead a note is still worth showing. Longer than this and the ghost
// is noise rather than preparation.
const LOOKAHEAD_SEC = 2.5;
// A plucked string keeps moving after the attack. Real bass strings run at
// 41-100 Hz, which at 60 frames a second aliases into a mess -- so the motion
// is drawn at a legible fraction of it and read as vibration rather than
// measured. It decays like the real thing, which is the part the eye believes.
const RING_SEC = 0.55;
const RING_DECAY = 0.22;
const RING_AMPLITUDE = 3.6;

let data = null;
let jobId = null;
let cursor = null;
let frets = 12;
let raf = null;
let dpr = 1;
// Last painted state. The loop runs at the display's refresh rate whether or
// not anything moved, and this machine also has six WAV stems to decode: an
// idle repaint 120 times a second is main-thread time taken from the audio.
let lastT = null;
let lastData = null;
let lastSize = "";
let dirty = true;
// column -> {attack, fret}: which strings are still sounding, and from which
// fret, since the vibrating length runs from the fretted point to the bridge.
const ringing = new Map();
let stalled = 0;

const css = getComputedStyle(document.documentElement);
const colour = (name, fallback) => (css.getPropertyValue(name) || "").trim() || fallback;
const PALETTE = {
  bg: colour("--panel", "#131a1f"),
  neck: colour("--bg-2", "#0f1418"),
  wire: colour("--border-strong", "#2e3942"),
  string: colour("--muted", "#8a939c"),
  faint: colour("--border", "#232c34"),
  text: colour("--fg", "#e8ecf0"),
  dim: colour("--muted", "#8a939c"),
  accent: colour("--accent", "#f4b740"),
  bass: colour("--bass", "#eab308"),
};

const noteName = (midi) => `${NOTE_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
// tab.js counts strings from G; the diagram counts from E.
const column = (tabString) => 3 - tabString;

function currentTime() {
  const src = state.audioEngine ?? state.multitrack;
  const t = src?.getCurrentTime?.();
  return Number.isFinite(t) ? t : 0;
}

// ── data ─────────────────────────────────────────────────────────────────────

function adopt(payload) {
  data = payload;
  cursor = tabData.makeCursor(payload?.notes || []);
  // Size the neck to the song, once, rather than per frame: a range that
  // rescales mid-phrase makes the same note appear to move.
  const highest = (payload?.notes || []).reduce((m, n) => Math.max(m, n.fret), 0);
  frets = Math.max(7, Math.min(20, highest + 1));
  showPrompt(false);
  dirty = true;
  draw();
}

function showPrompt(on, text) {
  if (!prompt) return;
  prompt.hidden = !on;
  if (text) prompt.querySelector(".fretboard-prompt-text").textContent = text;
}

function sync() {
  const id = state.currentJobId;
  if (id === jobId) return;
  jobId = id;
  data = null;
  cursor = null;
  if (readout) readout.textContent = "";
  const have = tabData.peek(id);
  if (have) adopt(have);
  else {
    showPrompt(true, tabData.isLoading(id) ? "Transcribing…" : "Show this bass line on the neck");
    draw();
  }
}

promptBtn?.addEventListener("click", async () => {
  const id = state.currentJobId;
  if (!id) return;
  showPrompt(true, "Transcribing the bass stem — about a minute, once per track…");
  try {
    await tabData.load(id);
  } catch (err) {
    showPrompt(true, `Could not transcribe: ${err.message}`);
  }
});

tabData.subscribe(({ jobId: id, status, data: payload }) => {
  if (id !== state.currentJobId) return;
  if (status === "ready") adopt(payload);
  else if (status === "loading") showPrompt(true, "Transcribing the bass stem — about a minute, once per track…");
});

window.addEventListener("stemdeck:job-loaded", () => {
  jobId = null;
  sync();
});

// ── drawing ──────────────────────────────────────────────────────────────────

function resize() {
  const rect = canvas.getBoundingClientRect();
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

function geometry(w, h) {
  const left = 34;                 // gutter for fret numbers
  const right = w - 12;
  const top = 22;                  // room for the open-string row above the nut
  const bottom = h - 8;
  const colW = (right - left) / 4;
  return {
    left,
    right,
    top,
    bottom,
    colW,
    rowH: (bottom - top) / frets,
    x: (col) => left + colW * (col + 0.5),
    // Frets are drawn as bands; a note sits in the middle of its band, and an
    // open string sits above the nut entirely.
    y: (fret) => (fret === 0 ? top - 11 : top + (bottom - top) * ((fret - 0.5) / frets)),
    fretLineY: (fret) => top + (bottom - top) * (fret / frets),
  };
}

function draw() {
  // offsetParent is null while the sidebar is collapsed or no track is
  // loaded: there is nothing to paint on, and this runs every frame.
  if (!canvas || !panel || panel.hidden || panel.offsetParent === null) return;
  resize();
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;
  const t = currentTime();
  const size = `${w}x${h}`;
  if (!dirty && t === lastT && data === lastData && size === lastSize) return;
  dirty = false;
  lastT = t;
  lastData = data;
  lastSize = size;

  const ctx = canvas.getContext("2d");
  const g = geometry(w, h);

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = PALETTE.bg;
  ctx.fillRect(0, 0, w, h);

  // Fingerboard
  ctx.fillStyle = PALETTE.neck;
  ctx.fillRect(g.left, g.top, g.right - g.left, g.bottom - g.top);

  // Inlays, under the strings so they read as part of the wood.
  ctx.fillStyle = PALETTE.faint;
  for (let f = 1; f <= frets; f++) {
    const cy = g.y(f);
    if (DOUBLE_DOTS.includes(f)) {
      for (const c of [0.5, 2.5]) {
        ctx.beginPath();
        ctx.arc(g.left + g.colW * (c + 0.5), cy, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (SINGLE_DOTS.includes(f)) {
      ctx.beginPath();
      ctx.arc((g.left + g.right) / 2, cy, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Frets, and their numbers down the gutter. Only the positions a player
  // navigates by are labelled -- numbering all twenty turns the gutter into a
  // column of digits nobody reads, and the inlays already say where you are.
  const numberSize = Math.max(10, Math.min(13, g.rowH * 0.55));
  ctx.font = `600 ${numberSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (let f = 1; f <= frets; f++) {
    const fy = Math.round(g.fretLineY(f)) + 0.5;
    ctx.strokeStyle = PALETTE.wire;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(g.left, fy);
    ctx.lineTo(g.right, fy);
    ctx.stroke();
    if (f === 1 || SINGLE_DOTS.includes(f) || DOUBLE_DOTS.includes(f)) {
      ctx.fillStyle = PALETTE.dim;
      ctx.fillText(String(f), g.left - 8, g.y(f));
    }
  }

  // The nut: thicker than a fret, because it is the one the hand references.
  ctx.strokeStyle = PALETTE.text;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(g.left, g.top + 1);
  ctx.lineTo(g.right, g.top + 1);
  ctx.stroke();

  const { current, upcoming } = cursor ? cursor(t) : { current: null, upcoming: [] };
  if (current) ringing.set(column(current.string), { attack: current.t, fret: current.fret });
  for (const [col, ring] of ringing) {
    const age = t - ring.attack;
    if (age < 0 || age > RING_SEC) ringing.delete(col);
  }

  // Strings, thickest on the left, and their names above the nut.
  ctx.textAlign = "center";
  for (let c = 0; c < 4; c++) {
    const x = Math.round(g.x(c)) + 0.5;
    ctx.strokeStyle = PALETTE.string;
    ctx.lineWidth = 4.4 - c * 0.75;
    ctx.lineJoin = "round";
    const ring = ringing.get(c);
    if (ring) pluck(ctx, g, x, t - ring.attack, ring.fret, c);
    else {
      ctx.beginPath();
      ctx.moveTo(x, g.top);
      ctx.lineTo(x, g.bottom);
      ctx.stroke();
    }
    ctx.fillStyle = PALETTE.dim;
    ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(STRING_NAMES[c], x, 8);
  }

  // What is coming, faintest first, so the eye reads the order.
  upcoming.forEach((n, i) => {
    const wait = n.t - t;
    if (wait > LOOKAHEAD_SEC) return;
    const alpha = Math.max(0.12, (1 - i * 0.28) * (1 - wait / LOOKAHEAD_SEC) * 0.55);
    marker(ctx, g, n, { fill: false, alpha });
  });

  if (current) marker(ctx, g, current, { fill: true, alpha: 1 });

  ctx.restore();

  if (readout && data) {
    readout.textContent = current
      ? `${noteName(current.midi)} · ${STRING_NAMES[column(current.string)]} string · ${current.fret === 0 ? "open" : "fret " + current.fret}`
      : "";
  }
}

/** A struck string, drawn in its fundamental mode.
 *
 * The moving part runs from the fretted point to the bridge -- above the
 * finger the string is dead, which is why the wobble starts at the fret rather
 * than at the nut. Amplitude follows sin(pi*u) along that length, so the ends
 * stay pinned and the belly does the moving, and decays exponentially from the
 * attack.
 */
function pluck(ctx, g, x, age, fret, col) {
  const yTop = fret === 0 ? g.top : g.fretLineY(fret);
  const yBottom = g.bottom;
  const amp = RING_AMPLITUDE * Math.exp(-age / RING_DECAY);
  const swing = Math.sin(age * (9 + col * 1.6) * Math.PI * 2);

  ctx.beginPath();
  ctx.moveTo(x, g.top);
  ctx.lineTo(x, yTop);
  const steps = 20;
  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    ctx.lineTo(x + amp * Math.sin(Math.PI * u) * swing, yTop + (yBottom - yTop) * u);
  }
  ctx.stroke();
}

function marker(ctx, g, note, { fill, alpha }) {
  const x = g.x(column(note.string));
  const y = g.y(note.fret);
  const r = Math.min(13, g.colW * 0.34, g.rowH * 0.42);

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  if (fill) {
    ctx.fillStyle = PALETTE.accent;
    ctx.fill();
  } else {
    ctx.strokeStyle = PALETTE.accent;
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }
  ctx.fillStyle = fill ? "#0b0f12" : PALETTE.accent;
  ctx.font = `600 ${Math.round(r * 0.95)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(note.fret), x, y + 0.5);
  ctx.restore();
}

// ── loop ─────────────────────────────────────────────────────────────────────

function tick() {
  sync();
  // draw() only paints when the clock has moved, so a pause freezes whatever
  // was on screen -- including a string caught mid-swing. Let the strings
  // settle once the transport has clearly stopped.
  if (currentTime() === lastT && ringing.size && ++stalled > 3) {
    ringing.clear();
    dirty = true;
  } else if (currentTime() !== lastT) {
    stalled = 0;
  }
  draw();
  raf = requestAnimationFrame(tick);
}

if (panel && canvas) {
  window.addEventListener("resize", () => { dirty = true; draw(); });
  raf = requestAnimationFrame(tick);
}
