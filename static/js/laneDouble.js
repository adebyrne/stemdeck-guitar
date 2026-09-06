/* Doubling a lane, with a chain of effects on the copy.
 *
 * A double is a post-fader send: the lane's own gain feeds a second chain that
 * lands on a *different* semitone bus. Taking it after the fader rather than
 * from the source is what makes it behave like part of the lane -- mute, solo
 * and volume carry to it without a line of code -- and routing by bus is what
 * makes the harmony nearly free, because the worklet is already running one
 * pitch stage per semitone. A third is a connection, not a pitch shifter.
 *
 * The effects are a list, not a fixed set of slots: two delays, three chorus,
 * whatever the player wants, in the order they put them.
 *
 * Both engines have the same topology (sources -> gain -> analyser -> bus), so
 * this is written once and handed whichever one is playing.
 */

import { clampPitch, effectivePitch, inputForPitch } from "./pitchBus.js";

/** The effects on offer, their controls, and where each one starts. */
export const EFFECTS = {
  chorus: {
    label: "Chorus",
    blurb: "A short delay wobbled by an LFO — the few cents of drift that thicken a part",
    params: [
      { key: "mix", label: "Mix", min: 0, max: 1, step: 0.02, value: 0.5 },
      { key: "rate", label: "Rate", min: 0.05, max: 4, step: 0.05, value: 0.65 },
      { key: "depth", label: "Depth", min: 0, max: 1, step: 0.02, value: 0.45 },
    ],
  },
  delay: {
    label: "Delay",
    blurb: "Repeats, with their own feedback loop",
    params: [
      { key: "mix", label: "Mix", min: 0, max: 1, step: 0.02, value: 0.35 },
      { key: "time", label: "Time", min: 0.02, max: 1.2, step: 0.01, value: 0.28 },
      { key: "feedback", label: "Feed", min: 0, max: 0.85, step: 0.02, value: 0.3 },
    ],
  },
  growl: {
    label: "Growl",
    blurb: "Soft clipping, blended against the clean signal",
    params: [
      { key: "mix", label: "Mix", min: 0, max: 1, step: 0.02, value: 0.5 },
      { key: "amount", label: "Amount", min: 0, max: 1, step: 0.02, value: 0.5 },
    ],
  },
  filter: {
    label: "Filter",
    blurb: "A resonant low-pass, for taking the top off a double",
    params: [
      { key: "mix", label: "Mix", min: 0, max: 1, step: 0.02, value: 1 },
      { key: "cutoff", label: "Cutoff", min: 120, max: 12000, step: 20, value: 3000 },
      { key: "q", label: "Res", min: 0.1, max: 14, step: 0.1, value: 1 },
    ],
  },
  reverb: {
    label: "Reverb",
    blurb: "A room built from decaying noise \u2014 size sets how long it rings, damp how dark the tail goes",
    params: [
      { key: "mix", label: "Mix", min: 0, max: 1, step: 0.02, value: 0.3 },
      { key: "size", label: "Size", min: 0.2, max: 6, step: 0.1, value: 1.8 },
      { key: "damp", label: "Damp", min: 0, max: 1, step: 0.02, value: 0.5 },
    ],
  },
  eq: {
    label: "EQ",
    blurb: "Three bands \u2014 a low shelf, a sweepable mid bell, a high shelf. Flat at noon",
    params: [
      { key: "low", label: "Low", min: -18, max: 18, step: 0.5, value: 0 },
      { key: "mid", label: "Mid", min: -18, max: 18, step: 0.5, value: 0 },
      { key: "midHz", label: "Mid Hz", min: 150, max: 6000, step: 25, value: 900 },
      { key: "high", label: "High", min: -18, max: 18, step: 0.5, value: 0 },
    ],
  },
};

export function defaultParams(type) {
  return Object.fromEntries((EFFECTS[type]?.params ?? []).map((p) => [p.key, p.value]));
}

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

/* A reverb tail, made rather than sampled: white noise under an exponential
 * envelope, run through a one-pole low-pass so the damp control can darken it.
 * Two independent channels, because a mono tail sits in the middle of the
 * image and stops sounding like a room. */
function makeImpulse(ctx, seconds, damp) {
  const sr = ctx.sampleRate;
  const dur = Math.max(0.1, Math.min(8, seconds));
  const len = Math.max(1, Math.floor(sr * dur));
  const buf = ctx.createBuffer(2, len, sr);
  const k = 1 - Math.max(0, Math.min(1, damp)) * 0.92;
  for (let c = 0; c < 2; c++) {
    const out = buf.getChannelData(c);
    let y = 0;
    for (let i = 0; i < len; i++) {
      y += k * (Math.random() * 2 - 1 - y);
      out[i] = y * Math.pow(1 - i / len, 2.4);
    }
  }
  return buf;
}

let nextId = 1;

/**
 * One effect. Every unit is wet-in-parallel-with-dry behind a mix control, so
 * the chain can be reordered or cut without any of them needing to know what
 * the others are.
 */
export function makeUnit(ctx, type) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const wet = ctx.createGain();
  const dry = ctx.createGain();
  wet.connect(output);
  dry.connect(output);
  input.connect(dry);

  const ramp = (param, v) => {
    const at = ctx.currentTime;
    param.cancelScheduledValues(at);
    param.setValueAtTime(param.value, at);
    param.linearRampToValueAtTime(v, at + 0.04);
  };

  const extra = [];
  let apply = () => {};

  if (type === "growl") {
    const shaper = ctx.createWaveShaper();
    shaper.oversample = "2x";
    shaper.curve = driveCurve(0.5);
    input.connect(shaper);
    shaper.connect(wet);
    extra.push(shaper);
    apply = (p) => {
      if (p.amount != null) shaper.curve = driveCurve(Math.max(0.02, Math.min(1, p.amount)));
    };
  } else if (type === "chorus") {
    const delay = ctx.createDelay(0.06);
    delay.delayTime.value = 0.014;
    const lfo = ctx.createOscillator();
    const depth = ctx.createGain();
    lfo.frequency.value = 0.65;
    depth.gain.value = 0.0025;
    lfo.connect(depth);
    depth.connect(delay.delayTime);
    try { lfo.start(); } catch { /* already running */ }
    input.connect(delay);
    delay.connect(wet);
    extra.push(delay, lfo, depth);
    apply = (p) => {
      if (p.rate != null) ramp(lfo.frequency, Math.max(0.05, Math.min(6, p.rate)));
      if (p.depth != null) depth.gain.value = 0.0006 + Math.max(0, Math.min(1, p.depth)) * 0.006;
    };
  } else if (type === "delay") {
    const delay = ctx.createDelay(2);
    const feedback = ctx.createGain();
    delay.delayTime.value = 0.28;
    feedback.gain.value = 0.3;
    input.connect(delay);
    delay.connect(feedback);
    feedback.connect(delay);
    delay.connect(wet);
    extra.push(delay, feedback);
    apply = (p) => {
      if (p.time != null) ramp(delay.delayTime, Math.max(0.01, Math.min(1.5, p.time)));
      if (p.feedback != null) ramp(feedback.gain, Math.max(0, Math.min(0.85, p.feedback)));
    };
  } else if (type === "reverb") {
    const convolver = ctx.createConvolver();
    let built = { size: null, damp: null };
    let pending = 0;
    const rebuild = (size, damp) => {
      if (built.size === size && built.damp === damp) return;
      built = { size, damp };
      convolver.buffer = makeImpulse(ctx, size, damp);
    };
    rebuild(1.8, 0.5);
    input.connect(convolver);
    convolver.connect(wet);
    extra.push(convolver);
    apply = (p) => {
      const size = p.size != null ? p.size : built.size;
      const damp = p.damp != null ? p.damp : built.damp;
      if (size === built.size && damp === built.damp) return;
      // Rendering a tail is not free and a slider fires on every pixel, so the
      // rebuild trails the drag instead of racing it.
      clearTimeout(pending);
      pending = setTimeout(() => rebuild(size, damp), 120);
    };
  } else if (type === "eq") {
    const low = ctx.createBiquadFilter();
    const mid = ctx.createBiquadFilter();
    const high = ctx.createBiquadFilter();
    low.type = "lowshelf";
    low.frequency.value = 220;
    mid.type = "peaking";
    mid.frequency.value = 900;
    mid.Q.value = 0.9;
    high.type = "highshelf";
    high.frequency.value = 3200;
    // An EQ replaces the signal rather than sitting beside it, so the clean
    // path is off from the start; it has no mix control to turn it back on.
    dry.gain.value = 0;
    input.connect(low);
    low.connect(mid);
    mid.connect(high);
    high.connect(wet);
    extra.push(low, mid, high);
    apply = (p) => {
      const dB = (v) => Math.max(-24, Math.min(24, v));
      if (p.low != null) ramp(low.gain, dB(p.low));
      if (p.mid != null) ramp(mid.gain, dB(p.mid));
      if (p.high != null) ramp(high.gain, dB(p.high));
      if (p.midHz != null) ramp(mid.frequency, Math.max(80, Math.min(9000, p.midHz)));
    };
  } else if (type === "filter") {
    const biquad = ctx.createBiquadFilter();
    biquad.type = "lowpass";
    biquad.frequency.value = 3000;
    input.connect(biquad);
    biquad.connect(wet);
    extra.push(biquad);
    apply = (p) => {
      if (p.cutoff != null) ramp(biquad.frequency, Math.max(60, Math.min(18000, p.cutoff)));
      if (p.q != null) ramp(biquad.Q, Math.max(0.05, Math.min(20, p.q)));
    };
  }

  const unit = {
    id: `fx${nextId++}`,
    type,
    input,
    output,
    params: defaultParams(type),
    set(p) {
      Object.assign(unit.params, p);
      if (p.mix != null) {
        const m = Math.max(0, Math.min(1, p.mix));
        ramp(wet.gain, m);
        // Delay and chorus add to the signal rather than replacing it; growl
        // and the filter are meant to be heard instead of the clean sound.
        ramp(dry.gain, type === "delay" || type === "chorus" || type === "reverb" ? 1 : 1 - m);
      }
      apply(p);
    },
    dispose() {
      for (const n of [input, output, wet, dry, ...extra]) {
        try { n.stop?.(); } catch { /* not a source */ }
        try { n.disconnect(); } catch { /* noop */ }
      }
    },
  };
  unit.set(unit.params);
  return unit;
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

  /** Wire input -> unit -> unit -> ... -> analyser, in the player's order. */
  function rewire(d) {
    try { d.input.disconnect(); } catch { /* noop */ }
    for (const u of d.units) {
      try { u.output.disconnect(); } catch { /* noop */ }
    }
    let node = d.input;
    for (const u of d.units) {
      node.connect(u.input);
      node = u.output;
    }
    node.connect(d.analyser);
  }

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
    // the same trick the lanes use when they change key.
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

  const api = {
    canDouble: (name) => !!lane(name),
    hasDouble: (name) => doubles.has(name),
    listDoubles: () => [...doubles.keys()],
    getDouble(name) {
      const d = doubles.get(name);
      if (!d) return null;
      return {
        pitch: d.pitch,
        level: d.level,
        effects: d.units.map((u) => ({ id: u.id, type: u.type, params: { ...u.params } })),
      };
    },

    /**
     * @param effects  either a type name or {type, params} -- the second form
     *                 is how a chain that was switched off comes back exactly
     *                 as it was, rather than as a fresh default.
     */
    addDouble(name, { level = 0.7, pitch = 0, effects = ["chorus"] } = {}) {
      const l = lane(name);
      if (!l) return false;
      if (doubles.has(name)) return true;
      const d = {
        name,
        input: ctx.createGain(),
        analyser: ctx.createAnalyser(),
        units: [],
        bus: null,
        pitch: clampPitch(pitch),
        pitchable: l.pitchable !== false,
        level,
      };
      d.analyser.fftSize = 512;
      d.input.gain.value = level;
      l.gain.connect(d.input);
      doubles.set(name, d);
      rewire(d);
      route(d, true);
      for (const entry of effects) {
        const type = typeof entry === "string" ? entry : entry?.type;
        const id = api.addEffect(name, type);
        if (id && entry?.params) api.setEffect(name, id, entry.params);
      }
      return true;
    },

    removeDouble(name) {
      const d = doubles.get(name);
      if (!d) return;
      try { lane(name)?.gain.disconnect(d.input); } catch { /* noop */ }
      try { d.input.disconnect(); } catch { /* noop */ }
      try { d.analyser.disconnect(); } catch { /* noop */ }
      for (const u of d.units) u.dispose();
      doubles.delete(name);
    },

    addEffect(name, type) {
      const d = doubles.get(name);
      if (!d || !EFFECTS[type]) return null;
      const unit = makeUnit(ctx, type);
      d.units.push(unit);
      rewire(d);
      return unit.id;
    },

    removeEffect(name, id) {
      const d = doubles.get(name);
      if (!d) return;
      const i = d.units.findIndex((u) => u.id === id);
      if (i < 0) return;
      const [unit] = d.units.splice(i, 1);
      rewire(d);
      unit.dispose();
    },

    setEffect(name, id, params) {
      doubles.get(name)?.units.find((u) => u.id === id)?.set(params);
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
    },

    getDoubleAnalyser: (name) => doubles.get(name)?.analyser ?? null,

    destroyDoubles() {
      dead = true;
      for (const name of [...doubles.keys()]) api.removeDouble(name);
    },
  };

  return api;
}


/**
 * Build one double's effect chain in an arbitrary context and hand back its
 * ends. The offline mixdown uses this so that "export what I hear" is rendered
 * by the code that makes the sound in the first place, rather than by a second
 * implementation that drifts from it.
 *
 * @param effects  [{type, params}] in order.
 * @returns {input, output, units}
 */
export function buildChain(ctx, effects = []) {
  const input = ctx.createGain();
  const units = [];
  let node = input;
  for (const entry of effects) {
    const type = typeof entry === "string" ? entry : entry?.type;
    if (!EFFECTS[type]) continue;
    const unit = makeUnit(ctx, type);
    if (entry?.params) unit.set(entry.params);
    node.connect(unit.input);
    node = unit.output;
    units.push(unit);
  }
  return { input, output: node, units };
}
