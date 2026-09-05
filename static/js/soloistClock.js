/* Where Spotify's playhead is, given what the server last said.

   Its own module because it is the one piece of the Soloist bridge worth
   testing without a browser: three clocks, a rate, and an off-by-one waiting
   to happen. tests/js/soloist-clock.test.mjs runs it under plain node.
*/

/**
 * Where Spotify's playhead is, in seconds, at wall-clock time `nowMs`.
 *
 * Three clocks meet here and it is worth being explicit about which is which.
 * `timestamp_ms` is Soloist's reading when `position_ms` was true;
 * `server_time_ms` is StemDeck's reading when it answered; `takenAtMs` is this
 * browser's reading when that answer landed. Differencing the first two gives
 * the offset between the two machines (usually the same machine, and NTP-close
 * when it is not), and the third measures how long ago the snapshot was.
 *
 * A paused track has speed 0, so it does not drift while you look at it.
 *
 * @returns seconds, or null when nothing is playing.
 */
export function playheadAt(snapshot, takenAtMs, nowMs) {
  const track = snapshot?.track;
  if (!track || !track.timestamp_ms) return null;
  const machineOffset = (snapshot.server_time_ms || 0) - track.timestamp_ms;
  const since = Math.max(0, nowMs - takenAtMs);
  const speed = track.speed ?? (track.status === "playing" ? 1 : 0);
  const ms = track.position_ms + (machineOffset + since) * speed;
  const limit = track.duration ? track.duration * 1000 : Infinity;
  return Math.max(0, Math.min(ms, limit)) / 1000;
}
