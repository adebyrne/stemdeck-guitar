"""Notes from a guitar stem, in a process of its own.

``python -m app.pipeline.guitar_worker <stem.wav> <out.json>`` writes
``{"picked": notes, "strummed": notes}``, each note ``[start s, end s, MIDI
pitch, strength 0..1]``: the model's one answer, read in two ways. Exit code 3 means the
note engine cannot be loaded here (Intel Macs have no onnxruntime).

A separate process because the engine (Spotify's Basic Pitch, vendored in
app/_vendor/transcribe) needs its folder on sys.path, and because the memory it
takes goes back to the system when it is done.

The picked notes are read from the model's output by Basic Pitch's own decoder, with
its "melodia trick" off: that step looks for notes with no attack, and on a
guitar what it finds is mostly the ringing of notes already played.

That way asks each string to be clearly struck, which a strummed chord is not:
its strings blur together, and the next stroke lands while they still ring, so
fast strumming comes out as a few long notes. The strummed reading (`strokes`)
finds the strokes first, then writes every string that sounds in each. On a
ringing arpeggio that would turn single notes into chords, so which one to use
is the player's to say.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ENGINE_MISSING = 3

ONSET_THRESHOLD = 0.6
FRAME_THRESHOLD = 0.3
MIN_NOTE_MS = 58.0
# A 7-string's low B is 62 Hz; the 24th fret of the high E is 1319 Hz.
MIN_HZ = 60.0
MAX_HZ = 1600.0
# The pitch of the model's first bin.
LOWEST = 21

# Strummed: how close two strokes can be (105 ms, a 16th at 140 BPM), how far
# round a stroke is judged against (a second either way), and what a string
# needs to count as part of one.
STROKE_GAP = 8
SURROUNDINGS = 173
STROKE_SOUNDING = 0.3
STROKE_ATTACK = 0.15


def strokes(frames, onsets, times) -> list[list]:
    """Every string sounding at every stroke.

    A stroke is where the attacks of all the pitches together stand out from
    the second around them. A fixed level cannot do that: the attack of a
    strum over a ringing chord is weak in one recording and strong in the next.
    """
    import numpy as np
    from scipy.ndimage import uniform_filter1d

    n = len(frames)
    if n < 3:
        return []
    ahead = np.minimum(np.arange(n)[:, None] + np.arange(1, 6), n - 1)
    attack = np.where(frames[ahead].mean(1) >= 0.25, onsets, 0).sum(1)
    usual = uniform_filter1d(attack, SURROUNDINGS)
    spread = np.sqrt(np.maximum(0, uniform_filter1d(attack**2, SURROUNDINGS) - usual**2))
    stands_out = (attack - usual) / (spread + 1e-6)

    at = []
    taken = np.zeros(n, bool)
    for i in np.argsort(-stands_out, kind="stable"):
        if stands_out[i] < 0:
            break
        if not taken[i] and attack[i] >= 0.5:
            at.append(int(i))
            taken[max(0, i - STROKE_GAP) : i + STROKE_GAP + 1] = True
    at.sort()

    notes = []
    for i, following in zip(at, [*at[1:], n - 1], strict=True):
        level = frames[i + 1 : max(i + 3, min(i + 9, following + 1))]
        if not len(level):
            continue
        level = level.max(0)
        struck = onsets[max(0, i - 3) : i + 4].max(0) >= STROKE_ATTACK
        for b in np.nonzero(struck & (level >= STROKE_SOUNDING))[0]:
            end = min(i + 8, following)
            while end < following and frames[end, b] >= STROKE_SOUNDING / 2:
                end += 1
            notes.append([times[i], times[end], b + LOWEST, level[b]])
    return notes


def plain(notes: list) -> list[list]:
    """Sorted, rounded, and in Python's own numbers, for json."""
    return sorted(
        [round(float(a), 4), round(float(b), 4), int(p), round(float(v), 3)] for a, b, p, v in notes
    )


def main(argv: list[str]) -> int:
    audio, out = Path(argv[0]), Path(argv[1])
    vendor = Path(__file__).resolve().parents[1] / "_vendor" / "transcribe"
    # Runtimes Basic Pitch would try before ONNX, and a plotting library.
    for name in ("tensorflow", "coremltools", "tflite_runtime", "matplotlib"):
        sys.modules[name] = None  # type: ignore[assignment]
    sys.path.insert(0, str(vendor))
    try:
        import numpy as np
        import onnxruntime  # noqa: F401
        from basic_pitch import inference, note_creation
        from basic_pitch.constants import AUDIO_SAMPLE_RATE, FFT_HOP
    except ImportError as exc:
        print(f"note engine unavailable: {exc}", file=sys.stderr)
        return ENGINE_MISSING

    model_file = vendor / "basic_pitch" / "saved_models" / "icassp_2022" / "nmp.onnx"
    output = inference.run_inference(audio, inference.Model(str(model_file)))
    frames = output["note"]
    onsets, frames = note_creation.constrain_frequency(output["onset"], frames, MAX_HZ, MIN_HZ)
    onsets = note_creation.get_infered_onsets(onsets, frames)
    times = note_creation.model_frames_to_time(len(frames))
    strummed = strokes(frames, onsets, times)
    # The decoder wants an attack to be strictly louder than the frames either
    # side, so one spread evenly over two frames is no attack at all. A slope
    # too slight to matter otherwise breaks the tie for the first of them.
    onsets = onsets - np.arange(len(onsets))[:, None] * (1e-6 / max(1, len(onsets)))
    found = note_creation.output_to_notes_polyphonic(
        frames,
        onsets,
        onset_thresh=ONSET_THRESHOLD,
        frame_thresh=FRAME_THRESHOLD,
        min_note_len=round(MIN_NOTE_MS / 1000 * AUDIO_SAMPLE_RATE / FFT_HOP),
        infer_onsets=False,
        max_freq=None,
        min_freq=None,
        melodia_trick=False,
    )
    picked = [[times[a], times[b], pitch, strength] for a, b, pitch, strength in found]
    out.write_text(json.dumps({"picked": plain(picked), "strummed": plain(strummed)}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
