/* Rendering the mix you can actually hear.
 *
 * The ordinary export is rendered on the server: ffmpeg mixes the stem WAVs at
 * the fader levels and hands back a file. That is fast, exact, and completely
 * unaware of the FX rack, because doubles and effects live in the browser's
 * audio graph and never existed as a file. Asking the server to reproduce them
 * would mean writing every effect a second time in ffmpeg filters and then
 * keeping the two in step for ever.
 *
 * So the wet export is rendered where the sound is made: an OfflineAudioContext
 * rebuilds the same graph -- same lane gains, same pitch buses, same effect
 * units through laneDouble's own buildChain. What comes out is what you heard,
 * because it is the same code.
 *
 * The cost is memory and a wait, and the wait is mostly the decode rather than
 * the render: every stem is decoded in full first. A four-minute six-stem track
 * is roughly a quarter of a gigabyte of float samples and something like a
 * dozen seconds end to end; an hour-long DJ set is not something to try.
 */

import { INPUT_COUNT, effectivePitch, inputForPitch } from "./pitchBus.js";
import { buildChain } from "./laneDouble.js";

const WORKLET_URL = "/vendor/soundtouch-processor.js";
// Beyond this the decode alone would be a gigabyte or so of float samples.
export const MAX_WET_SECONDS = 20 * 60;

/**
 * @param spec.stems    [{name, url, gain, pitch, pitchable}] -- already filtered
 *                      to the audible ones, gains already carrying mute/solo.
 * @param spec.doubles  [{name, level, pitch, effects: [{type, params}]}]
 * @param spec.duration seconds
 * @param onProgress    called with a 0..1 fraction and a short phrase
 * @returns AudioBuffer of the rendered mix
 */
export async function renderWetMix(spec, onProgress = () => {}) {
  const { stems = [], doubles = [], duration = 0 } = spec || {};
  if (!stems.length) throw new Error("nothing to export: every stem is muted");
  if (!(duration > 0)) throw new Error("this track has no length yet");
  if (duration > MAX_WET_SECONDS) {
    throw new Error(`too long to render in the browser (over ${MAX_WET_SECONDS / 60} minutes)`);
  }

  const rate = spec.sampleRate || 44100;
  const ctx = new OfflineAudioContext(2, Math.ceil(duration * rate), rate);

  // The pitch worklet is what makes a harmony a connection rather than a
  // second pitch shifter. Without it the buses still add up correctly, they
  // just do not transpose -- so a harmony double would come out in unison,
  // which is worth refusing rather than shipping quietly.
  let stNode = null;
  try {
    await ctx.audioWorklet.addModule(WORKLET_URL);
    stNode = new AudioWorkletNode(ctx, "soundtouch-processor", {
      numberOfInputs: INPUT_COUNT,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    stNode.parameters.get("tempo").value = 1;
  } catch (err) {
    console.warn("[wetExport] pitch worklet unavailable:", err);
  }

  const buses = Array.from({ length: INPUT_COUNT }, () => ctx.createGain());
  if (stNode) {
    for (let k = 0; k < INPUT_COUNT; k++) buses[k].connect(stNode, 0, k);
    stNode.connect(ctx.destination);
  } else {
    if (doubles.some((d) => d.pitch)) {
      throw new Error("the pitch-shift worklet did not load, so harmonies cannot be rendered");
    }
    for (const bus of buses) bus.connect(ctx.destination);
  }

  onProgress(0.05, "Decoding stems…");
  const buffers = new Map();
  let done = 0;
  for (const stem of stems) {
    const res = await fetch(stem.url);
    if (!res.ok) throw new Error(`could not read ${stem.name}`);
    // Already in the browser cache from playback, so this is usually memory
    // rather than disk, let alone network.
    buffers.set(stem.name, await ctx.decodeAudioData(await res.arrayBuffer()));
    done += 1;
    onProgress(0.05 + 0.45 * (done / stems.length), "Decoding stems…");
  }

  // The same shape the live engine builds: source -> gain -> bus for the
  // lane's own key, and a post-fader send into the double's chain.
  const byName = new Map();
  for (const stem of stems) {
    const buffer = buffers.get(stem.name);
    if (!buffer) continue;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = stem.gain;
    src.connect(gain);
    gain.connect(buses[inputForPitch(effectivePitch(stem.name, stem.pitch, stem.pitchable))]);
    src.start(0);
    byName.set(stem.name, { gain, pitchable: stem.pitchable });
  }

  for (const double of doubles) {
    const lane = byName.get(double.name);
    // A double of a muted lane has nothing to double; it is silent live too.
    if (!lane) continue;
    const chain = buildChain(ctx, double.effects || []);
    const send = ctx.createGain();
    send.gain.value = double.level ?? 0.7;
    lane.gain.connect(send);
    send.connect(chain.input);
    chain.output.connect(
      buses[inputForPitch(effectivePitch(double.name, double.pitch, lane.pitchable))],
    );
  }

  onProgress(0.55, "Rendering…");
  const rendered = await ctx.startRendering();
  onProgress(1, "Done");
  return rendered;
}

/**
 * 24-bit PCM WAV. Not float: 24-bit is what a DAW expects from an export, it
 * is a third smaller, and nothing downstream has to guess at the format.
 */
export function encodeWav(buffer) {
  const channels = Math.min(2, buffer.numberOfChannels);
  const frames = buffer.length;
  const bytesPerSample = 3;
  const blockAlign = channels * bytesPerSample;
  const dataBytes = frames * blockAlign;
  const out = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(out);

  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 8 * bytesPerSample, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);

  const data = Array.from({ length: channels }, (_, c) => buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      // Clamp before scaling: the FX chain can push a peak past full scale, and
      // wrapping that would be a click rather than the clip you asked for.
      const sample = Math.max(-1, Math.min(1, data[c][i]));
      const value = Math.round(sample * 8388607);
      view.setUint8(offset, value & 0xff);
      view.setUint8(offset + 1, (value >> 8) & 0xff);
      view.setUint8(offset + 2, (value >> 16) & 0xff);
      offset += 3;
    }
  }
  return new Blob([out], { type: "audio/wav" });
}

/** True peak of the render, so an export that clipped can say so. */
export function peakOf(buffer) {
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i]);
      if (v > peak) peak = v;
    }
  }
  return peak;
}
