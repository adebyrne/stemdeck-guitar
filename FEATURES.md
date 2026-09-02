# StemDeck — bass fork

A fork of StemDeck aimed at one player: the one who bought the app to work out
a bass line. Everything here is additive — upstream StemDeck keeps working
exactly as it did, and the fork can be rebased on it.

Branch: `feature/bass-tab-and-logic-export`

---

## Shipped

### Bass TAB lane
Transcribes the separated bass stem and draws it as tablature that scrolls past
a fixed playhead while the track plays.

- `app/pipeline/bass_tab.py` — pYIN pitch track, note segmentation, onset-based
  re-attack splitting, octave-error repair, and a Viterbi fingering solver that
  keeps the hand in one position instead of chasing the lowest fret.
- `GET /api/jobs/{id}/bass-tab.json` — notes with times, string/fret, bar lines.
  Cached as `stems/bass-tab.json`; `?refresh=true` re-runs it.
- `GET /api/jobs/{id}/bass-tab.txt` — the same line as ASCII tab, barred off the
  beat grid, two characters per cell so a 12 cannot read as a 1 and a 2.
- `static/js/tab.js` + `static/css/tab.css` — canvas lane, zoom, note highlight
  on the note currently sounding.

Known limits: it is a machine transcription of a machine separation. It gets
roots and steady lines right and loses fast fills, ghost notes and slides.
Dead notes come through as pitches. Check anything before you learn it.

### Export for Logic
`GET /api/jobs/{id}/logic-export.zip` builds a session Logic opens in one go:

- a Type-1 MIDI file whose tempo map is the job's own beat grid (one tempo event
  per beat, so bars track a human band instead of drifting), time signatures,
  section markers, and one named track per stem with a General MIDI program;
- the bass track carries the transcribed line as real notes, aligned to the
  audio to under a millisecond (`tests/test_logic_export.py` pins this);
- the WAV stems in `Audio/`, all starting at 00:00:00;
- the ASCII tab and a short README with the import steps.

Replaces the FCPXML that an earlier attempt wrote into every stems ZIP: Logic
does not read FCPXML 1.5, and it went into the archive whether or not anyone
asked for it.

---

## Next

Roughly in the order a bass player would miss them.

1. **Loop a phrase from the tab** — drag across the tab lane to set the loop
   region, so the four bars you cannot play are one gesture away.
2. **Slow-down that keeps the tab honest** — the transport already does 0.75×;
   the tab should follow the stretched clock rather than the source clock.
3. **Tuning and string count** — drop D, E♭, 5-string. The solver already takes
   the open-string MIDI numbers as a parameter; it needs a UI and a per-job
   setting.
4. **Notation, not just tab** — a stave above the tab for people who read.
5. **Techniques** — detect slides, hammer-ons and pull-offs from the pitch
   contour between segments; they are visible in the pYIN track already.
6. **Print / PDF** — a page-laid-out tab with bar numbers and section names.
7. **Confidence shading** — dim notes the tracker was unsure about instead of
   presenting every note with equal authority.
8. **Same treatment for guitar** — the pipeline is not bass-specific; polyphony
   is the hard part, so it needs a different transcription model.
9. **MusicXML / Guitar Pro export** — so the transcription can leave the app.
10. **Ship the transcription with the job** — run it at separation time behind a
    setting, so the first open of the tab is instant.

---

## Sharing it

The fork touches upstream files in three places only — `app/api/router.py`,
`static/index.html`, and `static/js/main.js`/`player.js` — plus new files, so a
merge from upstream is cheap. If it goes public: keep the bass work on this
branch, rebase rather than merge, and keep `tests/test_bass_tab.py` and
`tests/test_logic_export.py` green, since they are what prove the transcription
and the export still agree with each other.
