# StemDeck — bass fork

A fork of [StemDeck](https://github.com/stemdeckapp/stemdeck) aimed at one
player: the one who opened the app to work out a bass line.

Upstream StemDeck is unchanged in behaviour — everything here is additive, and
of ~3,400 added lines only about 40 touch existing files. This is a fork rather
than a patch because it is opinionated about one instrument.

Licensed Apache 2.0, like upstream. **Files modified from upstream:**
`app/api/router.py`, `static/index.html`, `static/js/main.js`,
`static/js/player.js`, `static/js/audioEngine.js`,
`static/js/chunkedAudioEngine.js`, `static/js/i18n.js`, `static/css/daw.css`.
Everything else listed below is new.

Branch: `feature/bass-tab-and-logic-export`

---

## Shipped

### Bass TAB
Transcribes the separated bass stem and shows it as tablature that scrolls past
a fixed playhead while the track plays.

- `app/pipeline/bass_tab.py` — pYIN pitch track, median-filtered *before*
  rounding (rounding first turns one wobbled note into alternating semitones),
  notes split at detected onsets (without which a root played eight times is
  one long note), octave-error repair, and a Viterbi fingering solver that
  keeps the hand in position instead of chasing the lowest fret.
- `GET /api/jobs/{id}/bass-tab.json` — notes with times, string/fret, bar
  lines. Cached as `stems/bass-tab.json`; `?refresh=true` re-runs it.
- `GET /api/jobs/{id}/bass-tab.txt` — ASCII tab barred off the beat grid, with
  bar numbers, timestamps and section banners so you can find your place.
- The switch is the **TAB** chip on the Bass lane in the mixer, reverse-filled
  in that lane's colour.

Known limits: it is a machine transcription of a machine separation. Roots and
steady lines come through; fast fills, ghost notes and slides do not. Dead
notes arrive as pitches. Check anything before you learn it.

### Bass view
A panel under the lanes, its height dragged and remembered.

- **Left third** — the neck. Nut of bone with the strings seated in their
  slots, gauged strings that vibrate when struck (decaying from the attack,
  moving only between the fretted point and the bridge), inlays and position
  numbering, the sounding note filled and the next few outlined so the hand
  knows where it is going. Rotates in quarter turns.
- **Right two thirds** — the bass waveform with the tab directly beneath it on
  one time axis. Wheel across to move through the song, ctrl/cmd to zoom, drag
  to scrub. It follows the playhead until you drag away, then stays put until
  **Follow** is pressed.

### Export for Logic
`GET /api/jobs/{id}/logic-export.zip` builds a session Logic opens in one go:

- a Type-1 MIDI file whose tempo map is the job's own beat grid — one tempo
  event per beat, so bars track a human band instead of drifting — plus time
  signatures, section markers, and one named track per stem with a General MIDI
  program;
- the bass track carrying the transcribed line, aligned to the audio to under a
  millisecond (`tests/test_logic_export.py` parses the bytes back and pins it);
- the WAV stems in `Audio/`, all starting at 00:00:00;
- the ASCII tab and a README with the import steps.

### Doubled lanes with effects
Any lane can be doubled: a post-fader send that lands on a *different* semitone
bus. Because the pitch worklet already runs one stage per semitone for the
transpose feature, a harmony is a connection rather than a pitch shifter, and
it stays sample-locked because it is the same signal. Mute, solo and the fader
carry to the double for free.

- Harmonies from −6 to +6 semitones (the worklet's range — a fifth *above* is
  out of reach, so the button offers the fifth below, which is the same pitch
  class an octave down).
- An ordered *chain* of effects per double — as many as you like, in the order
  you add them, two of the same kind if that is what it takes: chorus (a short
  delay wobbled by an LFO — this is where "slight detune" lives, since the
  buses are whole semitones), delay with feedback, reverb (a tail generated
  from decaying noise, with size and damping), growl (tanh shaper blended
  against dry), a resonant low-pass filter, and a three-band EQ with a
  sweepable mid.
- The controls live in one rack at the bottom of the window with a tab per
  doubled lane, so nothing hides under the fold of the mixer's scroll strip.
- `static/js/laneDouble.js` is shared by both audio engines, which have the
  same topology; `static/js/fxrack.js` is the UI.

---

## Next

Roughly in the order a bass player would miss them.

1. **Loop a phrase from the tab** — drag across the tab to set the loop region.
2. **Tuning and string count** — drop D, E♭, 5-string. The fingering solver
   already takes the open-string MIDI numbers as a parameter; it needs a UI and
   a per-job setting.
3. **Chords above the staff** — the bass gives the root per beat and a chroma
   analysis of the guitar and piano stems gives the quality. The single best
   "where am I" anchor still missing from the printed tab.
4. **Notation** — a stave above the tab for people who read.
5. **Techniques** — slides, hammer-ons and pull-offs are visible in the pYIN
   contour between segments already.
6. **Print / PDF** — page-laid-out tab with bar numbers and section names.
7. **Confidence shading** — dim the notes the tracker was unsure about rather
   than presenting every note with equal authority.
8. **Scale-aware harmony** — a flat +4 semitones is a major third on every
   note, which clashes the moment the tune leaves the tonic. Doing it properly
   means a pitch track of the doubled stem (the same pYIN used for the bass)
   and crossfading between buses at note boundaries, where the switch is
   masked. A humanise control belongs here too.
9. **Same treatment for guitar** — the pipeline is not bass-specific, but
   polyphony needs a different transcription model.
10. **MusicXML / Guitar Pro export** — so the transcription can leave the app.
11. **Live input** — bass is monophonic, which is the whole ballgame: real-time
    YIN in an AudioWorklet, ~20–30 ms, feeding the fretboard renderer that
    already exists. Following *the recording* while you play — knowing where
    you are so it can tell you what you missed — is the properly hard version.

---

## Working on it

```
./run.sh start          # http://localhost:8000
RELOAD=1 ./run.sh restart   # auto-reload while editing Python
python -m pytest tests/test_bass_tab.py tests/test_logic_export.py
```

Two tests are what prove the fork still hangs together: one that the fingering
stays in position and the printed tab bars correctly, one that the exported
MIDI lands each note on the second it was heard at. Keep both green.

Merging from upstream should stay cheap — the touched files are listed at the
top, and the additions are in new modules.
