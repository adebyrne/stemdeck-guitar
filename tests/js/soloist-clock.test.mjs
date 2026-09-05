// Where the Spotify playhead is, from three clocks and a rate.
//
// This is the one part of the Soloist chip that can be wrong quietly. If the
// interpolation drifts, "Open" lands the studio a few seconds off and the tab
// is showing the wrong bar -- which reads as the tab being broken, not the
// clock. So the arithmetic gets asserted rather than eyeballed.
//
// Run:  node tests/js/soloist-clock.test.mjs

import { playheadAt } from "../../static/js/soloistClock.js";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`);
  }
};
const near = (a, b, tol = 0.001) => Math.abs(a - b) <= tol;

// Soloist said 45.000s at its clock reading T; StemDeck answered at the same
// reading (one machine), and the browser got it at its own 10_000.
const T = 1747654321000;
const snapshot = (over = {}, track = {}) => ({
  server_time_ms: T,
  track: {
    title: "Still Ill",
    status: "playing",
    position_ms: 45000,
    timestamp_ms: T,
    speed: 1.0,
    duration: 203,
    ...track,
  },
  ...over,
});

// ── 1. The moment the answer arrives ────────────────────────────────────────
{
  check("no snapshot is null, not zero", playheadAt(null, 0, 0) === null);
  check("nothing playing is null", playheadAt({ track: null }, 0, 0) === null);
  check(
    "a track with no anchor is null rather than a guess",
    playheadAt(snapshot({}, { timestamp_ms: 0 }), 0, 0) === null,
  );
  check("at the instant it lands, it is what Soloist said", near(playheadAt(snapshot(), 10000, 10000), 45));
}

// ── 2. It keeps moving between polls ────────────────────────────────────────
{
  const two = playheadAt(snapshot(), 10000, 12000);
  check("two seconds later the playhead is two seconds on", near(two, 47), `got ${two}`);
  const paused = playheadAt(snapshot({}, { status: "paused", speed: 0 }), 10000, 13000);
  check("a paused track does not drift while you look at it", near(paused, 45), `got ${paused}`);
  const half = playheadAt(snapshot({}, { speed: 0.5 }), 10000, 14000);
  check("half speed advances half as fast", near(half, 47), `got ${half}`);
}

// ── 3. Two machines, two clocks ─────────────────────────────────────────────
{
  // Soloist on a Pi whose clock reads 3s behind StemDeck's: the anchor is
  // older than it looks, so the true position is 3s further on.
  const skewed = playheadAt(snapshot({ server_time_ms: T + 3000 }), 10000, 10000);
  check("a Soloist clock behind the server is corrected for", near(skewed, 48), `got ${skewed}`);
  const ahead = playheadAt(snapshot({ server_time_ms: T - 3000 }), 10000, 10000);
  check("and one ahead of it, the other way", near(ahead, 42), `got ${ahead}`);
  check(
    "a missing server clock does not send the playhead to 1970",
    playheadAt({ track: snapshot().track }, 10000, 10000) === 0,
  );
}

// ── 4. It stays inside the song ─────────────────────────────────────────────
{
  // A tab left open for an hour must not ask the engine to seek past the end.
  const late = playheadAt(snapshot(), 10000, 10000 + 3600_000);
  check("it never runs past the end of the track", near(late, 203), `got ${late}`);
  const back = playheadAt(snapshot({}, { position_ms: -500 }), 10000, 10000);
  check("and never before the start", back === 0);
  const backwards = playheadAt(snapshot(), 10000, 9000);
  check("a browser clock that ticked backwards does not rewind the song", near(backwards, 45));
  const unbounded = playheadAt(snapshot({}, { duration: null }), 10000, 20000);
  check("without a known length it simply keeps counting", near(unbounded, 55), `got ${unbounded}`);
}

// ── 5. Missing speed is inferred from the status ────────────────────────────
{
  const noSpeed = { ...snapshot() };
  delete noSpeed.track.speed;
  check("a playing track with no speed field advances", near(playheadAt(noSpeed, 0, 2000), 47));
  const stopped = snapshot({}, { status: "paused" });
  delete stopped.track.speed;
  check("a paused one with no speed field does not", near(playheadAt(stopped, 0, 2000), 45));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
