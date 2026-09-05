"""Export a separated job as something Logic Pro opens as a finished session.

Logic has no importer for "a folder of WAVs plus our idea of the tempo", so the
export carries the arrangement in the one interchange format Logic reads
losslessly: a Type-1 Standard MIDI File. Its tempo map is built from the job's
own beat grid, so the imported bars line up with the audio instead of drifting;
its named tracks with General MIDI programs give Logic something sensible to
instantiate rather than six anonymous channels; and the bass track carries the
actual transcribed line, so the player can see the notes on the piano roll and
hear them against the stem.

The audio goes in beside it, all files starting at 00:00:00, which is what makes
"drag the Audio folder into Logic" produce aligned tracks in one gesture.

The SMF is written by hand. A MIDI dependency for one file of tempo events and
one monophonic track is a dependency the packaged desktop build would have to
carry on three platforms.
"""

from __future__ import annotations

import logging
import zipfile
from pathlib import Path

log = logging.getLogger("stemdeck.logicexport")

TPQ = 480  # ticks per quarter note

# General MIDI program (0-based) per stem: what Logic should reach for when it
# instantiates the track. Drums are the exception -- channel 10 is the GM drum
# map, so the program byte there is irrelevant.
GM_PROGRAM = {
    "bass": 33,  # Electric Bass (finger)
    "guitar": 27,  # Electric Guitar (clean)
    "piano": 0,  # Acoustic Grand Piano
    "vocals": 52,  # Choir Aahs
    "lead_vocals": 52,
    "backing_vocals": 52,
    "other": 48,  # String Ensemble 1
    "drums": 0,
}
DRUM_CHANNEL = 9  # 0-based; "channel 10" in every manual


# ── Standard MIDI File primitives ────────────────────────────────────────────


def _vlq(n: int) -> bytes:
    """MIDI's variable-length quantity: 7 bits per byte, high bit = continue."""
    if n < 0:
        n = 0
    out = bytearray([n & 0x7F])
    n >>= 7
    while n:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    return bytes(reversed(out))


def _meta(kind: int, payload: bytes) -> bytes:
    return b"\xff" + bytes([kind]) + _vlq(len(payload)) + payload


def _text_meta(kind: int, text: str) -> bytes:
    return _meta(kind, text.encode("utf-8", "replace")[:127])


def _chunk(tag: bytes, body: bytes) -> bytes:
    return tag + len(body).to_bytes(4, "big") + body


def _track(events: list[tuple[int, int, bytes]]) -> bytes:
    """Delta-encode (tick, order, message) events into a track chunk.

    `order` breaks ties at the same tick deterministically -- meta and program
    changes before notes, note-offs before note-ons -- so a re-export of the
    same job is byte-identical and diffable.
    """
    body = bytearray()
    last = 0
    for tick, _order, msg in sorted(events, key=lambda e: (e[0], e[1])):
        body += _vlq(max(0, tick - last)) + msg
        last = max(last, tick)
    body += _vlq(0) + _meta(0x2F, b"")  # end of track
    return _chunk(b"MTrk", bytes(body))


# ── tempo / timing ───────────────────────────────────────────────────────────


def _tempo_events(
    beats: list[float], fallback_bpm: float, lead: float = 0.0
) -> list[tuple[int, int, bytes]]:
    """One tempo event per beat, so MIDI bars track the audio beat for beat.

    A single average BPM would be right at the downbeat and a bar out by the end
    of anything played by humans; the grid StemDeck already detected is exactly
    the correction needed.
    """
    events: list[tuple[int, int, bytes]] = []
    if len(beats) < 2:
        usec = int(round(60_000_000 / max(20.0, fallback_bpm)))
        return [(0, 0, _meta(0x51, usec.to_bytes(3, "big")))]

    prev_usec = None
    for i in range(len(beats)):
        # The last beat has no successor, so it inherits the interval that
        # led into it -- the tempo at the end of a track, not a division by zero.
        interval = beats[i + 1] - beats[i] if i + 1 < len(beats) else beats[i] - beats[i - 1]
        if interval <= 0.02:
            continue
        usec = int(round(interval * 1_000_000))
        usec = max(4_000, min(usec, 16_000_000))  # 3.75–15000 BPM guard rails
        if usec == prev_usec:
            continue
        events.append((_tick_of(i + lead), 0, _meta(0x51, usec.to_bytes(3, "big"))))
        prev_usec = usec

    # The lead-in before the first beat has no tempo of its own; without this
    # it plays at MIDI's default 120 BPM and drags every later event out of
    # sync with the audio by however long that fraction of a beat is.
    if events and events[0][0] > 0:
        events.insert(0, (0, 0, events[0][2]))
    return events


def _timesig_events(bars: list[dict], lead: float = 0.0) -> list[tuple[int, int, bytes]]:
    events: list[tuple[int, int, bytes]] = []
    last_n = None
    for bar in bars:
        n = max(1, min(255, int(bar.get("beats", 4))))
        if n == last_n:
            continue
        tick = _tick_of(float(bar.get("beat", 0)) + lead)
        # nn dd cc bb: dd=2 -> quarter-note denominator, 24 clocks/click, 8 32nds/quarter
        events.append((tick, 1, _meta(0x58, bytes([n, 2, 24, 8]))))
        last_n = n
    if not events:
        return [(0, 1, _meta(0x58, bytes([4, 2, 24, 8])))]
    # The meter has to be in force from tick 0, or everything before the first
    # bar mark inherits Logic's default 4/4.
    if events[0][0] > 0:
        events.insert(0, (0, 1, events[0][2]))
    return events


def _tick_of(beat: float) -> int:
    return max(0, int(round(beat * TPQ)))


def _lead_beats(beats: list[float], bpm: float) -> float:
    """How much of a beat sits between 00:00:00 and the grid's first beat.

    Tick 0 of the MIDI file is time zero in Logic, and the stems also start at
    time zero -- so unless the whole tempo map is pushed forward by this much,
    every transcribed note lands early by however long the track takes to get
    going. It is a fraction of a beat, but a bass line a third of a beat ahead
    of the recording is unusable.
    """
    if not beats:
        return 0.0
    return max(0.0, -_beat_at(0.0, beats, bpm))


def _beat_at(t: float, beats: list[float], fallback_bpm: float) -> float:
    if len(beats) < 2:
        return max(0.0, t) * max(20.0, fallback_bpm) / 60.0
    if t <= beats[0]:
        step = beats[1] - beats[0]
        return (t - beats[0]) / step if step > 0 else 0.0
    if t >= beats[-1]:
        step = beats[-1] - beats[-2]
        return (len(beats) - 1) + ((t - beats[-1]) / step if step > 0 else 0.0)
    lo, hi = 0, len(beats) - 1
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if beats[mid] <= t:
            lo = mid
        else:
            hi = mid
    step = beats[hi] - beats[lo]
    return lo + ((t - beats[lo]) / step if step > 0 else 0.0)


# ── the file itself ──────────────────────────────────────────────────────────


def build_midi(
    *,
    title: str,
    stem_names: list[str],
    tab: dict | None,
    beats: list[float],
    bars: list[dict],
    bpm: float,
    sections: list[dict] | None = None,
) -> bytes:
    """A Type-1 SMF: conductor track, then one named track per stem."""
    lead = _lead_beats(beats, bpm)
    conductor: list[tuple[int, int, bytes]] = [(0, 0, _text_meta(0x03, title or "StemDeck"))]
    conductor += _tempo_events(beats, bpm, lead)
    conductor += _timesig_events(bars, lead)
    for s in sections or []:
        try:
            start = float(s.get("start", 0.0))
        except (TypeError, ValueError):
            continue
        name = str(s.get("name") or s.get("kind") or "section")
        conductor.append((_tick_of(_beat_at(start, beats, bpm) + lead), 2, _text_meta(0x06, name)))

    tracks = [_track(conductor)]

    notes_by_stem = {"bass": (tab or {}).get("notes") or []}
    channel = 0
    for name in stem_names:
        ch = DRUM_CHANNEL if name == "drums" else channel
        if name != "drums":
            channel += 1
            if channel == DRUM_CHANNEL:
                channel += 1
        program = GM_PROGRAM.get(name, 0)

        events: list[tuple[int, int, bytes]] = [
            (0, 0, _text_meta(0x03, name.replace("_", " ").title())),
            (0, 1, bytes([0xC0 | ch, program & 0x7F])),
        ]
        for n in notes_by_stem.get(name, []):
            try:
                start = float(n["t"])
                dur = max(0.03, float(n.get("d", 0.1)))
                pitch = max(0, min(127, int(n["midi"])))
            except (KeyError, TypeError, ValueError):
                continue
            on = _tick_of(_beat_at(start, beats, bpm) + lead)
            off = max(on + 20, _tick_of(_beat_at(start + dur, beats, bpm) + lead))
            events.append((on, 3, bytes([0x90 | ch, pitch, 96])))
            events.append((off, 2, bytes([0x80 | ch, pitch, 64])))
        tracks.append(_track(events))

    header = _chunk(
        b"MThd", (1).to_bytes(2, "big") + len(tracks).to_bytes(2, "big") + TPQ.to_bytes(2, "big")
    )
    return header + b"".join(tracks)


README = """\
{title} — StemDeck export for Logic Pro
{rule}

WHAT IS IN HERE
  {slug}.mid    Tempo map, bar lines, markers, and one named track per stem.
                The Bass track holds the transcribed bass line as real notes.
  Audio/        The separated stems, all starting at 00:00:00.

IMPORT INTO LOGIC (about 30 seconds)
  1. File > New > Empty Project.
  2. File > Import > MIDI File… and choose {slug}.mid.
     Answer "Yes" when Logic offers to use the file's tempo — that is what
     makes the bars line up with the audio.
     You get one software-instrument track per stem, with the bass line
     already played in.
  3. Drag the whole Audio folder into the arrange area, below those tracks.
     Choose "Create new tracks" and leave the position at bar 1 / 00:00:00.
  4. Mute or delete any instrument track you only wanted the audio for.

NOTES
  The stems are full-length and share a start time, so they stay in sync no
  matter which ones you import.
  The recording starts {leadin} before its first beat, so bar 1 is where the
  audio starts, not where the band comes in. Notes and audio line up exactly;
  if you want Logic's bar lines on the downbeats too, nudge everything later
  by that much.
  Track names carry over; the General MIDI patch is a starting point, so swap
  in whatever bass or keys patch you actually want.
  The bass transcription is machine-made. It is close, and it is not gospel —
  check anything you are about to play on stage.
"""


def build_logic_zip(
    dest: Path,
    *,
    slug: str,
    title: str,
    sources: list[tuple[str, Path]],
    tab: dict | None,
    beats: list[float],
    bars: list[dict],
    bpm: float,
    sections: list[dict] | None = None,
) -> None:
    """Write the export archive. Runs in a thread; WAVs are stored, not deflated."""
    folder = slug or "StemDeck"
    midi = build_midi(
        title=title or folder,
        stem_names=[name for name, _ in sources],
        tab=tab,
        beats=beats,
        bars=bars,
        bpm=bpm,
        sections=sections,
    )
    lead_seconds = beats[0] if beats else 0.0
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_STORED) as zf:
        zf.writestr(f"{folder}/{folder}.mid", midi)
        for name, path in sources:
            zf.write(path, arcname=f"{folder}/Audio/{folder}_{name}.wav")
        if tab is not None:
            from app.pipeline.bass_tab import tab_text

            zf.writestr(
                f"{folder}/{folder}_bass_tab.txt",
                tab_text(tab, title=title, sections=sections, bpm=bpm),
            )
        zf.writestr(
            f"{folder}/READ ME — Import into Logic.txt",
            README.format(
                title=title or folder,
                slug=folder,
                rule="=" * 60,
                leadin=f"{lead_seconds:.3f} s" if lead_seconds > 0.001 else "no time at all",
            ),
        )
    log.info("logic export: %s (%d stems, %d bytes of MIDI)", folder, len(sources), len(midi))
