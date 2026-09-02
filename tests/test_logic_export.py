"""The Logic export is only useful if its MIDI agrees with the audio.

Everything here is about that one property: a note the file says happens at
1:23.4 has to happen at 1:23.4 when a DAW plays it, through whatever tempo map
the export invented. The tests parse the bytes back rather than trusting the
writer, because a plausible-looking SMF that drifts is exactly the bug that
survives a code review.
"""

from __future__ import annotations

import struct
import zipfile
from pathlib import Path

import pytest

from app.pipeline.logic_export import TPQ, build_logic_zip, build_midi


# ── a minimal SMF reader, so the test does not depend on the writer ──────────


def _read_vlq(buf: bytes, i: int) -> tuple[int, int]:
    n = 0
    while True:
        b = buf[i]
        i += 1
        n = (n << 7) | (b & 0x7F)
        if not b & 0x80:
            return n, i


def _tracks(data: bytes) -> list[list[tuple[int, bytes]]]:
    assert data[:4] == b"MThd"
    fmt, ntracks, division = struct.unpack(">HHH", data[8:14])
    assert fmt == 1
    assert division == TPQ
    out = []
    i = 14
    while i < len(data):
        assert data[i : i + 4] == b"MTrk"
        length = struct.unpack(">I", data[i + 4 : i + 8])[0]
        body = data[i + 8 : i + 8 + length]
        i += 8 + length
        events: list[tuple[int, bytes]] = []
        j = 0
        tick = 0
        running = None
        while j < len(body):
            delta, j = _read_vlq(body, j)
            tick += delta
            status = body[j]
            if status < 0x80:
                status = running
            else:
                j += 1
            if status == 0xFF:
                kind = body[j]
                j += 1
                length_, j = _read_vlq(body, j)
                payload = body[j : j + length_]
                j += length_
                events.append((tick, bytes([0xFF, kind]) + payload))
                running = None
            elif status & 0xF0 in (0xC0, 0xD0):
                events.append((tick, bytes([status, body[j]])))
                j += 1
                running = status
            else:
                events.append((tick, bytes([status, body[j], body[j + 1]])))
                j += 2
                running = status
        out.append(events)
    assert len(out) == ntracks
    return out


def _seconds(events: list[tuple[int, bytes]], tempos: list[tuple[int, int]]) -> list[tuple[float, bytes]]:
    """Convert ticks to seconds through the tempo map, the way a DAW would."""
    out = []
    for tick, msg in events:
        t = 0.0
        prev_tick = 0
        usec = 500_000
        for ttick, tusec in tempos:
            if ttick >= tick:
                break
            t += (ttick - prev_tick) / TPQ * usec / 1e6
            prev_tick, usec = ttick, tusec
        t += (tick - prev_tick) / TPQ * usec / 1e6
        out.append((t, msg))
    return out


def _tempo_map(conductor: list[tuple[int, bytes]]) -> list[tuple[int, int]]:
    return [
        (tick, int.from_bytes(msg[2:5], "big"))
        for tick, msg in conductor
        if msg[:2] == b"\xff\x51"
    ]


# ── fixtures ─────────────────────────────────────────────────────────────────

# A grid that starts a third of a beat into the recording and speeds up, which
# is the case a single average BPM gets wrong.
BEATS = [0.11 + sum(0.50 - 0.002 * k for k in range(i)) for i in range(33)]
BARS = [{"beat": i, "beats": 4} for i in range(0, 32, 4)]
TAB = {
    "notes": [
        {"t": BEATS[0], "d": 0.4, "midi": 33},
        {"t": BEATS[7] + 0.13, "d": 0.2, "midi": 40},
        {"t": BEATS[20], "d": 1.0, "midi": 28},
        {"t": BEATS[31], "d": 0.3, "midi": 45},
    ]
}
STEMS = ["vocals", "drums", "bass", "guitar", "piano", "other"]


def _build() -> bytes:
    return build_midi(
        title="Test Song",
        stem_names=STEMS,
        tab=TAB,
        beats=BEATS,
        bars=BARS,
        bpm=120.0,
        sections=[{"name": "Chorus", "start": BEATS[16]}],
    )


# ── the tests ────────────────────────────────────────────────────────────────


def test_every_stem_gets_its_own_named_track():
    tracks = _tracks(_build())
    assert len(tracks) == len(STEMS) + 1  # conductor first
    names = [
        msg[2:].decode()
        for track in tracks
        for tick, msg in track
        if msg[:2] == b"\xff\x03"
    ]
    assert names == ["Test Song", "Vocals", "Drums", "Bass", "Guitar", "Piano", "Other"]


def test_drums_land_on_the_gm_drum_channel_and_bass_on_a_melodic_one():
    tracks = _tracks(_build())
    programs = {}
    for track in tracks[1:]:
        name = next(msg[2:].decode() for _, msg in track if msg[:2] == b"\xff\x03")
        pc = next((msg for _, msg in track if msg[0] & 0xF0 == 0xC0), None)
        programs[name] = (pc[0] & 0x0F, pc[1])
    assert programs["Drums"][0] == 9
    assert programs["Bass"][0] != 9 and programs["Bass"][1] == 33
    assert programs["Piano"][1] == 0


def test_notes_play_at_the_same_second_as_the_audio_they_were_heard_in():
    tracks = _tracks(_build())
    tempos = _tempo_map(tracks[0])
    bass = next(
        track for track in tracks[1:]
        if any(msg[:2] == b"\xff\x03" and msg[2:] == b"Bass" for _, msg in track)
    )
    ons = [t for t, msg in _seconds(bass, tempos) if msg[0] & 0xF0 == 0x90 and msg[2] > 0]
    assert len(ons) == len(TAB["notes"])
    for played, note in zip(ons, TAB["notes"]):
        # A millisecond is a tick and a half here; anything larger is drift.
        assert played == pytest.approx(note["t"], abs=0.005), f"{played} vs {note['t']}"


def test_the_lead_in_before_the_first_beat_has_a_tempo_of_its_own():
    # Without one, MIDI's default 120 BPM governs the gap and everything after
    # it slides. The symptom is a constant offset, which is why it is easy to
    # ship: the file looks right, it is just early.
    tempos = _tempo_map(_tracks(_build())[0])
    assert tempos[0][0] == 0


def test_the_meter_is_in_force_from_the_first_tick():
    conductor = _tracks(_build())[0]
    sigs = [(tick, msg) for tick, msg in conductor if msg[:2] == b"\xff\x58"]
    assert sigs and sigs[0][0] == 0
    assert sigs[0][1][2] == 4  # 4/4


def test_sections_become_markers_at_their_own_time():
    conductor = _tracks(_build())[0]
    tempos = _tempo_map(conductor)
    marks = [(t, msg[2:].decode()) for t, msg in _seconds(conductor, tempos) if msg[:2] == b"\xff\x06"]
    assert len(marks) == 1
    assert marks[0][1] == "Chorus"
    assert marks[0][0] == pytest.approx(BEATS[16], abs=0.01)


def test_a_track_with_no_beat_grid_still_exports_at_a_single_tempo():
    data = build_midi(title="No grid", stem_names=["bass"], tab=TAB, beats=[], bars=[], bpm=90.0)
    tempos = _tempo_map(_tracks(data)[0])
    assert len(tempos) == 1
    assert tempos[0][1] == pytest.approx(60_000_000 / 90, rel=1e-3)


def test_the_archive_holds_the_midi_the_audio_and_the_instructions(tmp_path: Path):
    wav = tmp_path / "bass.wav"
    wav.write_bytes(b"RIFF____WAVEfmt ")  # contents are irrelevant, it is stored verbatim
    dest = tmp_path / "out.zip"
    build_logic_zip(
        dest,
        slug="Test_Song",
        title="Test Song",
        sources=[("bass", wav)],
        tab={"notes": [], "bars": [], "tuning": ["G", "D", "A", "E"]},
        beats=BEATS,
        bars=BARS,
        bpm=120.0,
    )
    with zipfile.ZipFile(dest) as zf:
        names = zf.namelist()
        assert "Test_Song/Test_Song.mid" in names
        assert "Test_Song/Audio/Test_Song_bass.wav" in names
        readme = next(n for n in names if "READ ME" in n)
        assert "Import > MIDI File" in zf.read(readme).decode()
