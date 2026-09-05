/* "That song I'm listening to — open its stems."
 *
 * Spotify Soloist is Spotify's own headless Connect receiver. Pointed at its
 * local WebSocket, StemDeck can see what is playing and where the playhead is.
 * Metadata only: the audio stays inside Spotify's client, and the stems this
 * opens came from a source StemDeck was allowed to download.
 *
 * The chip appears when something is playing and this library has that
 * recording. Open puts it in the studio with the playhead at the same place
 * Spotify is -- paused, because two copies of one song playing at once is not
 * what anybody wants. Follow does that automatically as tracks change.
 *
 * The playhead is interpolated here from the anchor the server passes through
 * (position, the clock reading it was true at, and the rate) rather than
 * polled at speed. Soloist's own documentation recommends exactly this, and it
 * is the difference between a request every few seconds and a firehose.
 */

import * as state from "./state.js";
import { playheadAt } from "./soloistClock.js";

const FOLLOW_KEY = "stemdeck.soloist.follow";
// Playing: often enough that a track change is noticed within a verse. Idle or
// unreachable: rarely, because the answer is not going to change.
const POLL_LIVE_MS = 3000;
const POLL_IDLE_MS = 10000;
const POLL_OFF_MS = 30000;
// Below this the studio is already where Spotify is; re-seeking would only
// jitter the playhead.
const SEEK_TOLERANCE_SEC = 1.5;

const byId = (id) => (typeof document === "undefined" ? null : document.getElementById(id));
const chip = byId("soloist-chip");
const titleEl = byId("soloist-title");
const labelEl = byId("soloist-label");
const openBtn = byId("soloist-open");
const followBtn = byId("soloist-follow");

// Plain localStorage with a guard: a private window or a browser set to block
// site data throws on access, and a remembered toggle is not worth a crash.
const remember = (key, value) => { try { localStorage.setItem(key, value); } catch { /* not available */ } };
const recall = (key) => { try { return localStorage.getItem(key); } catch { return null; } };

let follow = recall(FOLLOW_KEY) === "1";
let snapshot = null;
// Client clock when the snapshot arrived, so the interpolation is not thrown
// off by however long the request took.
let takenAt = 0;
let timer = null;
let lastFollowed = "";

function position() {
  return playheadAt(snapshot, takenAt, Date.now());
}

async function openMatch({ auto = false } = {}) {
  const match = snapshot?.match;
  if (!match) return;
  if (auto) lastFollowed = match.job_id;
  // Imported here rather than at the top: catalog.js pulls in the whole studio
  // (and its vendored player), which would make this module impossible to load
  // anywhere but a browser. The browser has it cached by the time this runs.
  const { loadTrackIntoStudio } = await import("./catalog.js");
  await loadTrackIntoStudio(match.job_id);
  const target = position();
  if (target == null) return;
  // The engine is built as the stems decode, so this waits for it rather than
  // seeking into nothing. Gives up quietly if the track never comes up.
  for (let i = 0; i < 40; i++) {
    const engine = state.audioEngine;
    const length = engine?.getDuration?.() ?? 0;
    if (engine?.seek && length > 0) {
      const at = engine.getCurrentTime?.() ?? 0;
      const to = position() ?? target;
      if (Math.abs(at - to) > SEEK_TOLERANCE_SEC) engine.seek(Math.max(0, Math.min(to, length - 0.1)));
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

function render() {
  if (!chip) return;
  const track = snapshot?.track;
  const match = snapshot?.match;
  if (!snapshot?.enabled || !track || !track.title) {
    chip.hidden = true;
    return;
  }
  chip.hidden = false;
  chip.classList.toggle("playing", track.status === "playing");
  chip.classList.toggle("matched", !!match);
  titleEl.textContent = match ? match.title : track.title;
  labelEl.textContent = match
    ? track.status === "playing" ? "Playing on Spotify" : "Paused on Spotify"
    : "Not separated yet";
  openBtn.textContent = match ? "Open" : "Separate";
  followBtn.classList.toggle("on", follow);
  followBtn.setAttribute("aria-pressed", String(follow));

  if (follow && match && match.job_id !== lastFollowed && match.job_id !== state.currentJobId) {
    openMatch({ auto: true });
  }
}

async function separate() {
  const uri = snapshot?.track?.uri;
  if (!uri) return;
  openBtn.disabled = true;
  try {
    // The same path a pasted link takes: the URI names the song, the search
    // finds a recording of it, and the pipeline does the rest.
    await fetch("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: uri }),
    });
  } catch { /* the import form reports its own failures; this one is optional */ }
  openBtn.disabled = false;
}

async function poll() {
  try {
    const res = await fetch("/api/soloist", { cache: "no-store" });
    if (res.ok) {
      snapshot = await res.json();
      takenAt = Date.now();
    }
  } catch {
    snapshot = null;
  }
  render();
  const next = !snapshot?.enabled
    ? POLL_OFF_MS
    : snapshot.connected && snapshot.track?.status === "playing"
      ? POLL_LIVE_MS
      : POLL_IDLE_MS;
  clearTimeout(timer);
  timer = setTimeout(poll, next);
}

// Everything below is the browser half. Guarded so the interpolation above can
// be imported and tested under plain node (tests/js/soloist-playhead.test.mjs).
if (typeof document !== "undefined" && chip) {
  openBtn?.addEventListener("click", () => (snapshot?.match ? openMatch() : separate()));
  followBtn?.addEventListener("click", () => {
    follow = !follow;
    remember(FOLLOW_KEY, follow ? "1" : "0");
    // Turning it on should act on what is already playing, not wait for the
    // next track.
    lastFollowed = "";
    render();
  });

  // A hidden tab is not watching anything; resume promptly when it comes back.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    clearTimeout(timer);
    poll();
  });

  poll();
}
