"""Notes from a guitar stem, in a process of its own.

``python -m app.pipeline.guitar_worker <stem.wav> <out.json>`` writes
``[[start s, end s, MIDI pitch, strength 0..1], ...]``. Exit code 3 means the
note engine cannot be loaded here (Intel Macs have no onnxruntime).

A separate process because the engine (Spotify's Basic Pitch, vendored in
app/_vendor/transcribe) needs its folder on sys.path, and because the memory it
takes goes back to the system when it is done.

The notes are read from the model's output by Basic Pitch's own decoder, with
its "melodia trick" off: that step looks for notes with no attack, and on a
guitar what it finds is mostly the ringing of notes already played.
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
    times = note_creation.model_frames_to_time(frames.shape[0])
    notes = sorted(
        [
            round(float(times[a]), 4),
            round(float(times[b]), 4),
            int(pitch),
            round(float(strength), 3),
        ]
        for a, b, pitch, strength in found
    )
    out.write_text(json.dumps(notes))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
