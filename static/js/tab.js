/* Bass TAB lane.
 *
 * The transcription comes from the server (one pYIN pass, cached per job); this
 * module is the notation. It draws to a canvas rather than laying out monospace
 * text because the lane has to move with the audio: a character grid can only
 * put a note at a whole character, which at any readable font size is tens of
 * milliseconds of drift, and drift is exactly what makes a scrolling tab
 * useless to play along with.
 *
 * The playhead is fixed and the music moves past it, the way a player reads.
 */

import * as state from "./state.js";
import * as tabData from "./tabData.js";

const panel = document.getElementById("bass-tab");
const canvas = document.getElementById("tab-canvas");
const statusEl = document.getElementById("tab-status");
// The toggle lives on the Bass lane in the mixer, not in the chrome: the tab
// belongs to that stem, so its switch belongs on that stem's row.
let chip = null;
const closeBtn = document.getElementById("tab-close");
const exportBtn = document.getElementById("tab-export");
const redoBtn = document.getElementById("tab-redo");
const zoomInBtn = document.getElementById("tab-zoom-in");
const zoomOutBtn = document.getElementById("tab-zoom-out");

const STRINGS = 4;
const GUTTER = 30;            // left column holding the string letters
const PLAYHEAD_FRAC = 0.28;   // where "now" sits across the lane
const MIN_PPS = 30;
const MAX_PPS = 420;

let data = null;      // the transcription for `loadedJobId`
let loadedJobId = null;
let loading = false;
let open = false;
let raf = null;
let inlineCanvas = null;   // the canvas that lives in the bass lane
let controls = null;
let pps = 120;        // pixels per second
let dpr = 1;
// Paint only when the picture would differ — see fretboard.js for why an
// idle redraw every frame is not free on a machine decoding six stems.
let lastKey = "";

const css = getComputedStyle(document.documentElement);
const colour = (name, fallback) => (css.getPropertyValue(name) || "").trim() || fallback;

const PALETTE = {
  bg: colour("--panel", "#131a1f"),
  line: colour("--border-strong", "#2e3942"),
  faint: colour("--border", "#232c34"),
  text: colour("--fg", "#e8ecf0"),
  dim: colour("--muted", "#8a939c"),
  accent: colour("--accent", "#f4b740"),
  bass: colour("--bass", "#eab308"),
};

function setStatus(text) {
  if (statusEl) statusEl.textContent = text || "";
}

function currentTime() {
  const src = state.audioEngine ?? state.multitrack;
  const t = src?.getCurrentTime?.();
  return Number.isFinite(t) ? t : 0;
}

// ── data ─────────────────────────────────────────────────────────────────────

async function load(jobId, { refresh = false } = {}) {
  if (!jobId || loading) return;
  loading = true;
  data = null;
  loadedJobId = jobId;
  setStatus(
    tabData.peek(jobId) || refresh
      ? refresh ? "Transcribing again…" : "Reading the bass line…"
      : "Transcribing the bass stem — first time only, this takes a minute…",
  );
  draw();
  try {
    const payload = await tabData.load(jobId, { refresh });
    // The studio may have moved on while pYIN was running.
    if (state.currentJobId !== jobId) return;
    data = payload;
    const n = data.notes?.length ?? 0;
    setStatus(n ? `${n} notes · standard tuning · machine transcription, trust your ears` : "No bass line found in this stem");
  } catch (err) {
    data = null;
    setStatus(`Could not transcribe this track: ${err.message}`);
  } finally {
    loading = false;
    draw();
  }
}

function ensureLoaded() {
  const jobId = state.currentJobId;
  if (!jobId) {
    data = null;
    loadedJobId = null;
    setStatus("Open a track first");
    draw();
    return;
  }
  if (jobId !== loadedJobId || (!data && !loading)) load(jobId);
}

// ── drawing ──────────────────────────────────────────────────────────────────

/** The bass waveform lane, when the studio has one on screen. */
function bassLane() {
  return document.querySelector('.stem-waveform-row[data-stem="bass"]');
}

/** Put the tab where the bass audio is: in that lane, instead of its waveform.
 *
 * The lane's contents are rewritten whenever peaks are redrawn, so the canvas
 * is re-attached rather than attached once -- one containment check per frame
 * is cheaper than watching the subtree for changes.
 */
function inlineHost() {
  const row = bassLane();
  if (!open || !row) {
    if (inlineCanvas?.isConnected) inlineCanvas.remove();
    if (controls?.isConnected) controls.remove();
    document.querySelectorAll(".tab-in-lane").forEach((el) => el.classList.remove("tab-in-lane"));
    return null;
  }
  row.classList.add("tab-in-lane");
  if (!inlineCanvas) {
    inlineCanvas = document.createElement("canvas");
    inlineCanvas.className = "tablane-inline";
  }
  if (!row.contains(inlineCanvas)) row.appendChild(inlineCanvas);
  if (!controls) {
    controls = document.createElement("div");
    controls.className = "tablane-controls";
    for (const [label, title, fn] of [
      ["\u2212", "Zoom out", () => { pps = Math.max(MIN_PPS, pps / 1.35); lastKey = ""; }],
      ["+", "Zoom in", () => { pps = Math.min(MAX_PPS, pps * 1.35); lastKey = ""; }],
      ["TXT", "Download this tab as text", () => state.currentJobId && window.open(`/api/jobs/${encodeURIComponent(state.currentJobId)}/bass-tab.txt`, "_blank")],
      ["\u21ba", "Transcribe again", () => state.currentJobId && load(state.currentJobId, { refresh: true })],
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(); draw(); });
      controls.appendChild(b);
    }
  }
  if (!row.contains(controls)) row.appendChild(controls);
  return inlineCanvas;
}

function resize(canvas) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

// Margins scale with the lane: the same drawing has to read at a 72px
// waveform row and at the full-height panel it falls back to.
function bounds(h) {
  const top = Math.max(9, Math.min(26, h * 0.2));
  const bottom = h - Math.max(7, Math.min(18, h * 0.14));
  return { top, bottom, gap: (bottom - top) / (STRINGS - 1) };
}

function stringY(i, h) {
  const { top, gap } = bounds(h);
  return top + gap * i;
}

function draw() {
  if (!open) return;
  const inline = inlineHost();
  const target = inline || canvas;
  // The full-height panel is the fallback for when there is no bass lane on
  // screen at all (no track, or the stem was not extracted).
  if (panel) panel.hidden = !!inline;
  if (!target) return;
  resize(target);
  const w = target.width / dpr;
  const h = target.height / dpr;
  const t0 = currentTime();
  const key = `${t0}|${pps}|${w}x${h}|${data ? data.notes?.length : -1}|${loading}|${!!inline}`;
  if (key === lastKey) return;
  lastKey = key;
  const ctx = target.getContext("2d");

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = PALETTE.bg;
  ctx.fillRect(0, 0, w, h);

  const t = t0;
  const playX = GUTTER + (w - GUTTER) * PLAYHEAD_FRAC;
  const timeAt = (x) => t + (x - playX) / pps;
  const xAt = (time) => playX + (time - t) * pps;
  const tStart = timeAt(GUTTER);
  const tEnd = timeAt(w);

  const names = data?.tuning ?? ["G", "D", "A", "E"];
  const { gap } = bounds(h);
  const small = Math.max(7, Math.min(10, gap * 0.5));
  const noteSize = Math.max(8, Math.min(12, gap * 0.62));

  // Bars and beats first, so the notes sit on top of the grid.
  ctx.font = `${small}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  if (data) {
    ctx.strokeStyle = PALETTE.faint;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const beat of data.beats ?? []) {
      if (beat < tStart || beat > tEnd) continue;
      const x = Math.round(xAt(beat)) + 0.5;
      ctx.moveTo(x, stringY(0, h) - 6);
      ctx.lineTo(x, stringY(STRINGS - 1, h) + 6);
    }
    ctx.stroke();

    ctx.strokeStyle = PALETTE.line;
    ctx.fillStyle = PALETTE.dim;
    ctx.textAlign = "left";
    (data.bars ?? []).forEach((bar, i) => {
      if (bar.t < tStart || bar.t > tEnd) return;
      const x = Math.round(xAt(bar.t)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, stringY(0, h) - 10);
      ctx.lineTo(x, stringY(STRINGS - 1, h) + 10);
      ctx.stroke();
      ctx.fillText(String(i + 1), x + 3, Math.max(9, stringY(0, h) - small - 3));
    });
  }

  // String lines and their letters.
  ctx.strokeStyle = PALETTE.line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i < STRINGS; i++) {
    const y = Math.round(stringY(i, h)) + 0.5;
    ctx.moveTo(GUTTER, y);
    ctx.lineTo(w, y);
  }
  ctx.stroke();

  ctx.fillStyle = PALETTE.bg;
  ctx.fillRect(0, 0, GUTTER, h);
  ctx.fillStyle = PALETTE.dim;
  ctx.font = `600 ${small}px ui-monospace, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let i = 0; i < STRINGS; i++) ctx.fillText(names[i] ?? "", GUTTER / 2, stringY(i, h));

  // Notes.
  if (data?.notes?.length) {
    ctx.font = `600 ${noteSize}px ui-monospace, monospace`;
    for (const n of data.notes) {
      const end = n.t + n.d;
      if (end < tStart || n.t > tEnd) continue;
      const x = xAt(n.t);
      const y = stringY(n.string, h);
      const label = String(n.fret);
      const wLabel = ctx.measureText(label).width;
      const boxW = wLabel + 6;
      const sounding = t >= n.t && t < end;

      // A held note draws a tail, so a whole note and a sixteenth do not look
      // identical on the page.
      if (n.d > 0.18) {
        ctx.strokeStyle = sounding ? PALETTE.accent : PALETTE.faint;
        ctx.lineWidth = sounding ? 2 : 1.5;
        ctx.beginPath();
        ctx.moveTo(x + boxW / 2, y);
        ctx.lineTo(Math.max(x + boxW / 2, xAt(end)), y);
        ctx.stroke();
      }

      ctx.fillStyle = PALETTE.bg;
      ctx.fillRect(x - boxW / 2, y - noteSize * 0.68, boxW, noteSize * 1.36);
      ctx.fillStyle = sounding ? PALETTE.accent : PALETTE.text;
      ctx.fillText(label, x, y);
    }
  } else if (!loading) {
    ctx.fillStyle = PALETTE.dim;
    ctx.font = `${Math.max(10, small + 1)}px system-ui, -apple-system, sans-serif`;
    ctx.textAlign = "center";
    ctx.fillText(data ? "No bass line detected in this stem" : "Loading…", (w + GUTTER) / 2, h / 2);
  }

  // Playhead last: it is the one thing that must never be occluded.
  ctx.strokeStyle = PALETTE.accent;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(Math.round(playX) + 0.5, 4);
  ctx.lineTo(Math.round(playX) + 0.5, h - 3);
  ctx.stroke();

  ctx.restore();
}

function tick() {
  if (!open) return;
  if (state.currentJobId && state.currentJobId !== loadedJobId && !loading) ensureLoaded();
  draw();
  raf = requestAnimationFrame(tick);
}

// ── controls ─────────────────────────────────────────────────────────────────

function setOpen(next) {
  open = next;
  lastKey = "";
  if (panel) panel.hidden = true;
  if (!next) inlineHost();
  syncChip();
  if (next) {
    ensureLoaded();
    if (!raf) raf = requestAnimationFrame(tick);
  } else if (raf) {
    cancelAnimationFrame(raf);
    raf = null;
  }
}

function syncChip() {
  if (!chip) return;
  chip.setAttribute("aria-pressed", String(open));
  chip.classList.toggle("on", open);
}

/** Put the TAB switch under the Bass lane's name, and keep it there.
 *
 * The mixer rebuilds its rows whenever the track or the stem selection
 * changes, which throws the button away with them -- hence the observer
 * rather than a one-time insert. */
function mountChip() {
  const row = document.querySelector('.lane-header[data-stem="bass"]');
  if (!row) return;
  const host = row.querySelector(".lane-name-vu") || row;
  if (chip && host.contains(chip)) {
    syncChip();
    return;
  }
  chip = document.createElement("button");
  chip.type = "button";
  chip.className = "tab-chip";
  chip.textContent = "TAB";
  chip.title = "Show this bass line as scrolling tablature";
  chip.setAttribute("aria-controls", "bass-tab");
  chip.addEventListener("click", (event) => {
    event.stopPropagation();   // the lane row has its own click handling
    setOpen(!open);
  });
  host.appendChild(chip);
  syncChip();
}

const mixerHost = document.querySelector(".mixer-column") || document.getElementById("mixer");
if (mixerHost) new MutationObserver(mountChip).observe(mixerHost, { childList: true, subtree: true });
mountChip();
closeBtn?.addEventListener("click", () => setOpen(false));
redoBtn?.addEventListener("click", () => state.currentJobId && load(state.currentJobId, { refresh: true }));
exportBtn?.addEventListener("click", () => {
  if (state.currentJobId) window.open(`/api/jobs/${encodeURIComponent(state.currentJobId)}/bass-tab.txt`, "_blank");
});
zoomInBtn?.addEventListener("click", () => { pps = Math.min(MAX_PPS, pps * 1.35); draw(); });
zoomOutBtn?.addEventListener("click", () => { pps = Math.max(MIN_PPS, pps / 1.35); draw(); });

canvas?.addEventListener("wheel", (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  pps = Math.max(MIN_PPS, Math.min(MAX_PPS, pps * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
  draw();
}, { passive: false });

window.addEventListener("resize", () => draw());

// A new track invalidates the transcription; reload it only if anyone is looking.
window.addEventListener("stemdeck:job-loaded", () => {
  data = null;
  loadedJobId = null;
  if (open) ensureLoaded();
});

// The fretboard can trigger the same analysis. Pick it up rather than asking
// for it again -- the store dedupes the request, but not the render.
tabData.subscribe(({ jobId, status, data: payload }) => {
  if (status !== "ready" || jobId !== state.currentJobId || jobId === loadedJobId) return;
  data = payload;
  loadedJobId = jobId;
  const n = payload.notes?.length ?? 0;
  setStatus(n ? `${n} notes · standard tuning · machine transcription, trust your ears` : "No bass line found in this stem");
  draw();
});
