import assert from "node:assert/strict";
import test from "node:test";
import { createMix, listeningFrame, mixFrameSize, musicSampleRate } from "./ultraagent-live-mix-audio.mjs";
import { analyzeMusicSample, MusicNotHeardError, parseMusicObservation } from "./ultraagent-music-listen.mjs";
import { measureMusic } from "./ultraagent-music-measurements.mjs";
import { renderMusic } from "./ultraagent-music-render.mjs";

function stereo(frames, left, right) {
  const pcm = Buffer.alloc(frames * 4);
  for (let frame = 0; frame < frames; frame++) {
    pcm.writeInt16LE(left, frame * 4);
    pcm.writeInt16LE(right, frame * 4 + 2);
  }
  return pcm;
}

const score = {
  bpm: 120,
  groove: "ambient",
  bars: Array.from({ length: 4 }, () => ({
    chord: [48, 52, 55], bass: [null, null, null, null], lead: Array(8).fill(null),
  })),
};

test("original and sample-based tracks render as stereo WAV", () => {
  const source = stereo(musicSampleRate, 8_000, -8_000);
  const original = renderMusic(score);
  const sampled = renderMusic(score, undefined, [{ pcm: source, bar: 3 }]);
  assert.equal(sampled.toString("ascii", 0, 4), "RIFF");
  assert.equal(sampled.readUInt16LE(22), 2);
  assert.equal(sampled.readUInt32LE(24), musicSampleRate);
  assert.equal(sampled.length, original.length);
  const at = second => 44 + Math.round(second * musicSampleRate) * 4;
  assert.deepEqual(sampled.subarray(at(1), at(2)), original.subarray(at(1), at(2)));
  assert.notDeepEqual(sampled.subarray(at(4.2), at(4.8)), original.subarray(at(4.2), at(4.8)));
  assert.deepEqual(sampled.subarray(at(5.2)), original.subarray(at(5.2)));
});

test("EDM sections create a louder, brighter drop with peak headroom", () => {
  const motif = { chord: [53, 57, 60], bass: [41, 41, 41, 41], lead: [72, null, 76, 77, 76, null, 72, 69] };
  const wav = renderMusic({
    bpm: 120, groove: "house", lead_voice: "supersaw",
    bars: ["breakdown", "build", "drop", "outro"].map(section => ({ ...motif, section })),
  });
  const bytesPerBar = 2 * musicSampleRate * 4;
  const section = index => measureMusic(wav.subarray(44 + index * bytesPerBar, 44 + (index + 1) * bytesPerBar));
  const breakdown = section(0);
  const drop = section(2);
  assert.ok(drop.rms_dbfs > breakdown.rms_dbfs + 5);
  assert.ok(drop.energy_percent.treble_above_3500_hz > breakdown.energy_percent.treble_above_3500_hz + 1);
  assert.ok(drop.peak_dbfs <= -1);
  assert.equal(measureMusic(wav.subarray(44)).clipped_frames, 0);
});

test("live mix ramps stereo controls and supplies the model with mono PCM", () => {
  const mix = createMix();
  const source = stereo(mixFrameSize / 4, 12_000, 4_000);
  assert.deepEqual(mix.process(source), source);
  const heard = listeningFrame(source);
  assert.equal(heard.length, 4_800);
  assert.equal(heard.readInt16LE(0), 8_000);
  mix.set({ ...mix.settings, gainDb: -6, width: 0 });
  const change = mix.process(source);
  assert.ok(change.readInt16LE(0) > 11_000);
  let settled;
  for (let index = 0; index < 5; index++) settled = mix.process(source);
  const target = Math.round(8_000 * 10 ** (-6 / 20));
  assert.ok(Math.abs(settled.readInt16LE(0) - target) <= 2);
  assert.ok(Math.abs(settled.readInt16LE(2) - target) <= 2);
  assert.throws(() => mix.set({ ...mix.settings, gainDb: 100 }), /Invalid mix setting/);
});

test("listening distinguishes waveform measurements from model observations", async () => {
  const pcm = Buffer.alloc(musicSampleRate * 4);
  for (let frame = 0; frame < musicSampleRate; frame++) {
    const sample = Math.round(12_000 * Math.sin(2 * Math.PI * 80 * frame / musicSampleRate));
    pcm.writeInt16LE(sample, frame * 4);
    pcm.writeInt16LE(sample, frame * 4 + 2);
  }
  const metrics = measureMusic(pcm);
  assert.equal(metrics.peak_dbfs, -8.7);
  assert.equal(metrics.rms_dbfs, -11.7);
  assert.ok(metrics.energy_percent.bass_below_180_hz > 99);
  assert.equal(parseMusicObservation("HEARD: The kick repeats steadily."), "The kick repeats steadily.");
  for (const reply of ["I can’t hear any audio.", "UNAVAILABLE: No recognizable music.", "HEARD: I don't hear any music."]) {
    assert.throws(() => parseMusicObservation(reply), MusicNotHeardError);
  }
  const silence = await analyzeMusicSample(Buffer.alloc(4410 * 4));
  assert.equal(silence.listening_status, "silent");
  assert.equal(silence.measurements.rms_dbfs, null);
  assert.equal(silence.notes, undefined);
});
