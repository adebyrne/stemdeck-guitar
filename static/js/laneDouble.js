/* Doubling a lane, with effects on the copy.
 *
 * A double is a post-fader send: the lane's own gain feeds a second chain that
 * lands on a *different* semitone bus. Taking it after the fader rather than
 * from the source is what makes it behave like part of the lane -- mute, solo
 * and volume carry to it without a line of code -- and routing by bus is what
 * makes the harmony nearly free, because the worklet is already running one
 * pitch stage per semitone. A third is a connection, not a pitch shifter.
 *
 * Both engines have the same topology (sources -> gain -> analyser -> bus), so
 * this is written once and handed whatever engine is playing.
 */

import { clampPitch, effectivePitch, inputForPitch } from "./pitchBus.js";

const DEFAULTS = { drive: 0, chorus: 0.35, delay: 0, delayTime: 0.28, feedback: 0.3 };

/** Soft clipper. Amount 0 is nearly a straight wire; 1 is properly rude. */
function driveCurve(amount) {
  const k = 1 + amount * 60;
  const n = 1024;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    curve[i] = Math.tanh(k * x) / Math.tanh(k);
  }
  return curve;
}

function buildFx(ctx) {
  const input = ctx.createGain();
  const output = ctx.createGain();

  // Drive, wet in parallel with dry, so the control is a blend rather than a
  // switch between clean and shredded.
  const shaper = ctx.createWaveShaper();
  shaper.curve = driveCurve(0.5);
  shaper.oversample = "2x";
  const driveWet = ctx.createGain(); driveWet.gain.value = 0;
  const driveDry = ctx.createGain(); driveDry.gain.value = 1;
  const afterDrive = ctx.createGain();
  input.connect(shaper); shaper.connect(driveWet); driveWet.connect(afterDrive);
  input.connect(driveDry); driveDry.connect(afterDrive);

  // Chorus: a short delay whose time is wobbled by an LFO. This is where the
  // slight detune lives -- the buses are whole semitones, and a chorus is how
  // you get the few cents of drift that thickens a part rather than harmonises
  // it.
  const chorusDelay = ctx.createDelay(0.05);
  chorusDelay.delayTime.value = 0.014;
  const lfo = ctx.createOscillator();
  lfo.frequency.value = 0.65;
  const lfoDepth = ctx.createGain();
  lfoDepth.gain.value = 0.0032;
  lfo.connect(lfoDepth);
  lfoDepth.connect(chorusDelay.delayTime);
  try { lfo.start(); } catch { /* already started */ }
  const chorusWet = ctx.createGain(); chorusWet.gain.value = 0;
  const chorusDry = ctx.createGain(); chorusDry.gain.value = 1;
  const afterChorus = ctx.createGain();
  afterDrive.connect(chorusDelay); chorusDelay.connect(chorusWet); chorusWet.connect(afterChorus);
  afterDrive.connect(chorusDry); chorusDry.connect(afterChorus);

  // Delay with its own feedback loop; dry passes straight through.
  const delay = ctx.createDelay(2);
  delay.delayTime.value = DEFAULTS.delayTime;
  const feedback = ctx.createGain();
  feedback.gain.value = DEFAULTS.feedback;
  const delayWet = ctx.createGain(); delayWet.gain.value = 0;
  afterChorus.connect(delay);
  delay.connect(feedback); feedback.connect(delay);
  delay.connect(delayWet); delayWet.connect(output);
  afterChorus.connect(output);

  const ramp = (param, v) => {
    const at = ctx.currentTime;
    param.cancelScheduledValues(at);
    param.setValueAtTime(param.value, at);
    param.linearRampToValueAtTime(v, at + 0.04);
  };

  return {
    input,
    output,
    set(params) {
      if (params.drive != null) {
        const a = Math.max(0, Math.min(1, params.drive));
        shaper.curve = driveCurve(Math.max(0.05, a));
        ramp(driveWet.gain, a);
        ramp(driveDry.gain, 1 - a);
      }
      if (params.chorus != null) {
        const a = Math.max(0, Math.min(1, params.chorus));
        ramp(chorusWet.gain, a);
        ramp(chorusDry.gain, 1 - a * 0.5);   // a widener, not a swap
        lfoDepth.gain.value = 0.0012 + a * 0.004;
      }
      if (params.delay != null) ramp(delayWet.gain, Math.max(0, Math.min(1, params.delay)));
      if (params.delayTime != null) ramp(delay.delayTime, Math.max(0.01, Math.min(1.5, params.delayTime)));
      if (params.feedback != null) ramp(feedback.gain, Math.max(0, Math.min(0.85, params.feedback)));
    },
    dispose() {
      try { lfo.stop(); } catch { /* noop */ }
      for (const n of [input, output, shaper, driveWet, driveDry, afterDrive,
                       chorusDelay, lfoDepth, chorusWet, chorusDry, afterChorus,
                       delay, feedback, delayWet]) {
        try { n.disconnect(); } catch { /* noop */ }
      }
    },
  };
}

/**
 * @param ctx        the engine's AudioContext
 * @param buses      the per-semitone worklet inputs
 * @param lane       name -> { gain, pitchable } for a real, audible lane
 * @param isPlaying  so a live reroute can fade rather than click
 * @param fade/hold  the engine's own reroute timings
 */
export function createDoubles({ ctx, buses, lane, isPlaying, fade = 0.06, hold = 0.02 }) {
  const doubles = new Map();
  let dead = false;

  function route(d, immediate = false) {
    const target = buses[inputForPitch(effectivePitch(d.name, d.pitch, d.pitchable))];
    if (d.bus === target) return;
    const swap = () => {
      if (dead) return;
      try { d.analyser.disconnect(); } catch { /* not connected yet */ }
      d.analyser.connect(target);
      d.bus = target;
    };
    // Reconnecting a live node clicks, so the send is faded through silence --
    // the same trick the lanes themselves use when they change key.
    if (immediate || !isPlaying?.()) { swap(); return; }
    const g = d.input.gain;
    const at = ctx.currentTime;
    g.cancelScheduledValues(at);
    g.setValueAtTime(g.value, at);
    g.linearRampToValueAtTime(0, at + fade);
    g.setValueAtTime(0, at + fade + hold);
    g.linearRampToValueAtTime(d.level, at + fade + hold + fade);
    setTimeout(swap, (fade + hold / 2) * 1000);
  }

  return {
    canDouble: (name) => !!lane(name),
    hasDouble: (name) => doubles.has(name),
    getDouble(name) {
      const d = doubles.get(name);
      return d ? { pitch: d.pitch, level: d.level, ...d.params } : null;
    },
    getDoubleAnalyser: (name) => doubles.get(name)?.analyser ?? null,

    addDouble(name, params = {}) {
      const l = lane(name);
      if (!l || doubles.has(name)) return doubles.has(name);
      const input = ctx.createGain();
      const fx = buildFx(ctx);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      const d = {
        name,
        input,
        fx,
        analyser,
        bus: null,
        pitch: 0,
        pitchable: l.pitchable !== false,
        level: params.level ?? 0.7,
        params: { ...DEFAULTS },
      };
      input.gain.value = d.level;
      l.gain.connect(input);
      input.connect(fx.input);
      fx.output.connect(analyser);
      doubles.set(name, d);
      fx.set(d.params);
      route(d, true);
      this.setDouble(name, params);
      return true;
    },

    removeDouble(name) {
      const d = doubles.get(name);
      if (!d) return;
      try { lane(name)?.gain.disconnect(d.input); } catch { /* noop */ }
      try { d.input.disconnect(); } catch { /* noop */ }
      try { d.analyser.disconnect(); } catch { /* noop */ }
      d.fx.dispose();
      doubles.delete(name);
    },

    setDouble(name, params = {}) {
      const d = doubles.get(name);
      if (!d) return;
      if (params.level != null) {
        d.level = Math.max(0, Math.min(1.5, params.level));
        const at = ctx.currentTime;
        d.input.gain.cancelScheduledValues(at);
        d.input.gain.setValueAtTime(d.input.gain.value, at);
        d.input.gain.linearRampToValueAtTime(d.level, at + 0.04);
      }
      if (params.pitch != null) {
        d.pitch = clampPitch(params.pitch);
        route(d);
      }
      const next = {};
      for (const k of ["drive", "chorus", "delay", "delayTime", "feedback"]) {
        if (params[k] != null) next[k] = params[k];
      }
      if (Object.keys(next).length) {
        Object.assign(d.params, next);
        d.fx.set(next);
      }
    },

    destroyDoubles() {
      dead = true;
      for (const name of [...doubles.keys()]) this.removeDouble(name);
    },
  };
}
