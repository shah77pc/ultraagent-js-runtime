import { pcmWave } from "./ultraagent-audio.mjs";
import { musicSampleRate } from "./ultraagent-live-mix-audio.mjs";

const sampleRate = musicSampleRate;
const tau = 2 * Math.PI;
const drumPatterns = {
  house: { kick: [0, 2, 4, 6], snare: [2, 6], hat: [1, 3, 5, 7] },
  breakbeat: { kick: [0, 3, 5, 7], snare: [2, 6], hat: [0, 1, 3, 4, 5, 7] },
  "half-time": { kick: [0, 3, 7], snare: [4], hat: [1, 3, 5, 6, 7] },
  ambient: { kick: [], snare: [], hat: [3, 7] },
};

const sections = {
  intro: { drums: 0.48, bass: 0.52, chord: 0.62, lead: 0.48, cutoff: 2400 },
  groove: { drums: 0.78, bass: 0.81, chord: 0.78, lead: 0.77, cutoff: 4100 },
  breakdown: { drums: 0, bass: 0.19, chord: 0.64, lead: 0.61, cutoff: 1900 },
  build: { drums: 0.67, bass: 0.48, chord: 0.75, lead: 0.69, cutoff: 4200 },
  drop: { drums: 1, bass: 1, chord: 1, lead: 1, cutoff: 7200 },
  outro: { drums: 0.53, bass: 0.52, chord: 0.59, lead: 0.36, cutoff: 2700 },
};

const tableSize = 2048;
const sawTables = new Map();

function saw(cutoff, frequency, phaseOffset = 0) {
  const harmonics = Math.max(1, Math.min(48, Math.floor(cutoff / frequency)));
  let table = sawTables.get(harmonics);
  if (!table) {
    table = Float32Array.from({ length: tableSize }, (_, index) => {
      const phase = tau * index / tableSize;
      let value = 0;
      for (let harmonic = 1; harmonic <= harmonics; harmonic++) {
        value += Math.sin(phase * harmonic) / harmonic * (1 - harmonic / (harmonics + 1));
      }
      return value * 2 / Math.PI;
    });
    sawTables.set(harmonics, table);
  }
  return seconds => {
    const index = ((seconds * frequency + phaseOffset) % 1) * tableSize;
    const before = Math.floor(index);
    return table[before] + (table[(before + 1) % tableSize] - table[before]) * (index - before);
  };
}

function leadPatch(voice, cutoff, frequency, phaseOffset) {
  if (voice === "supersaw") {
    const oscillator = saw(cutoff, frequency, phaseOffset);
    return time => 0.76 * oscillator(time) + 0.24 * Math.sin(tau * frequency * time);
  }
  if (voice === "fm") return time => {
    const phase = tau * frequency * time;
    return 0.85 * Math.sin(phase + Math.exp(-time * 7) * 1.7 * Math.sin(phase * 2));
  };
  return time => {
    const phase = tau * frequency * time;
    return Math.exp(-time * 5.1) * Math.sin(phase + 1.1 * Math.exp(-time * 16) * Math.sin(phase * 3));
  };
}

function mixIntro(left, right, { pcm, rate }) {
  const frames = Math.floor(pcm.length / 2);
  let first = -1, last = 0, peak = 0;
  for (let frame = 0; frame < frames; frame++) {
    const amplitude = Math.abs(pcm.readInt16LE(frame * 2));
    if (amplitude < 240) continue;
    if (first < 0) first = frame;
    last = frame;
    peak = Math.max(peak, amplitude);
  }
  if (first < 0) throw new Error("The spoken intro contains no audible signal.");
  const start = Math.max(0, first - Math.round(rate * 0.04));
  const end = Math.min(frames, last + Math.round(rate * 0.09));
  const offset = Math.round(sampleRate * 0.24);
  const count = Math.min(left.length - offset, Math.floor((end - start) * sampleRate / rate));
  const gain = Math.min(2 / 32768, 0.52 / peak);
  for (let step = 0; step < count; step++) {
    const source = start + step * rate / sampleRate;
    const nearest = Math.floor(source);
    const low = pcm.readInt16LE(nearest * 2);
    const high = pcm.readInt16LE(Math.min(nearest + 1, frames - 1) * 2);
    const envelope = Math.min(1, step / (sampleRate * 0.03), (count - step) / (sampleRate * 0.08));
    const voice = (low + (high - low) * (source - nearest)) * gain * envelope;
    const duck = 1 - 0.55 * envelope;
    const index = offset + step;
    left[index] = left[index] * duck + voice;
    right[index] = right[index] * duck + voice;
  }
}

function mixSample(left, right, pcm, beat, bar) {
  const offset = Math.round((bar - 1) * 4 * beat * sampleRate);
  const count = Math.min(pcm.length / 4, Math.round(4 * beat * sampleRate), left.length - offset);
  const fade = Math.min(sampleRate * 0.16, count / 4);
  for (let frame = 0; frame < count; frame++) {
    const envelope = Math.min(1, frame / fade, (count - frame) / fade);
    const gain = 0.48 * envelope / 32768;
    const index = offset + frame;
    left[index] = left[index] * (1 - 0.20 * envelope) + pcm.readInt16LE(frame * 4) * gain;
    right[index] = right[index] * (1 - 0.20 * envelope) + pcm.readInt16LE(frame * 4 + 2) * gain;
  }
}

export function renderMusic(score, intro, samples = []) {
  const beat = 60 / score.bpm;
  const length = Math.ceil((score.bars.length * 4 * beat + 1.2) * sampleRate);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const drumsLeft = new Float32Array(length);
  const drumsRight = new Float32Array(length);
  const kickFrames = [];
  const pattern = drumPatterns[score.groove];
  let noiseSeed = 123456789;

  function noise() {
    noiseSeed = (Math.imul(noiseSeed, 1664525) + 1013904223) >>> 0;
    return noiseSeed / 2147483648 - 1;
  }

  function add(start, duration, gain, pan, sample, percussion = false) {
    const first = Math.round(start * sampleRate);
    const end = Math.min(length, first + Math.round(duration * sampleRate));
    const angle = (pan + 1) * Math.PI / 4;
    const volumeLeft = Math.cos(angle) * gain;
    const volumeRight = Math.sin(angle) * gain;
    const busLeft = percussion ? drumsLeft : left;
    const busRight = percussion ? drumsRight : right;
    for (let frame = first; frame < end; frame++) {
      const value = sample((frame - first) / sampleRate);
      busLeft[frame] += value * volumeLeft;
      busRight[frame] += value * volumeRight;
    }
  }

  function note(start, duration, gain, pan, timbre, attack, release) {
    add(start, duration, gain, pan, time => {
      const envelope = Math.min(1, time / attack, (duration - time) / release);
      return timbre(time) * envelope;
    });
  }

  function kick(start, gain) {
    kickFrames.push(Math.round(start * sampleRate));
    add(start, 0.33, gain, 0, time => {
      const phase = tau * (51 * time + 3.4 * (1 - Math.exp(-time * 30)));
      const body = Math.sin(phase) * Math.exp(-time * 11);
      const knock = 0.25 * Math.sin(2 * phase) * Math.exp(-time * 39);
      const click = 0.12 * noise() * Math.exp(-time * 245);
      return (body + knock + click) * Math.min(1, time * 1300);
    }, true);
  }

  function clap(start, gain) {
    let low = 0;
    add(start, 0.23, gain, 0.07, time => {
      const raw = noise();
      low += 0.14 * (raw - low);
      const gaps = Math.exp(-time * 145) + Math.exp(-Math.abs(time - 0.015) * 180) +
        Math.exp(-Math.abs(time - 0.03) * 230);
      return ((raw - low) * (0.57 * Math.exp(-time * 18) + gaps * 0.48) +
        0.19 * Math.sin(tau * 188 * time) * Math.exp(-time * 28)) * Math.min(1, time * 1100);
    }, true);
  }

  function cymbal(start, duration, gain, pan) {
    let previous = 0;
    add(start, duration, gain, pan, time => {
      const white = noise();
      const high = (white - previous) * 0.55;
      previous = white;
      const metallic = 0.075 * (Math.sin(tau * 8123 * time) + Math.sin(tau * 10513 * time));
      return (high + metallic) * Math.exp(-time * 4.6 / duration) * Math.min(1, time * 1250);
    }, true);
  }

  function riser(start, duration) {
    let low = 0;
    add(start, duration, 0.22, -0.28, time => {
      const progress = time / duration;
      const white = noise();
      low += (0.03 + 0.28 * progress) * (white - low);
      return (low * 0.7 + (white - low) * progress * 0.33) * progress ** 1.55 *
        Math.min(1, (duration - time) / 0.025);
    }, true);
  }

  const hz = midi => 440 * 2 ** ((midi - 69) / 12);
  for (const [index, bar] of score.bars.entries()) {
    const start = index * beat * 4;
    const finalBar = index === score.bars.length - 1;
    const section = bar.section ?? "groove";
    const phrase = sections[section];
    const nextSection = score.bars[index + 1]?.section;
    const beforeDrop = section === "build" && nextSection === "drop";
    const atDrop = section === "drop" && score.bars[index - 1]?.section !== "drop";
    const chordDuration = beat * (finalBar ? 4.5 : beforeDrop ? 3.5 : 4.08);
    const chordGain = phrase.chord * 3 / bar.chord.length;
    for (const [chordIndex, midi] of bar.chord.entries()) {
      const frequency = hz(midi);
      const pan = (chordIndex / (bar.chord.length - 1) - 0.5) * 0.74;
      const fadeOut = finalBar ? 0.75 : 0.17;
      note(start, chordDuration, 0.106 * chordGain, pan, saw(phrase.cutoff, frequency, 0.12 * chordIndex), 0.105, fadeOut);
      note(start + 0.011, chordDuration, 0.048 * chordGain, -0.82,
        saw(phrase.cutoff, frequency * 0.996, 0.21), 0.17, fadeOut);
      note(start + 0.022, chordDuration, 0.048 * chordGain, 0.82,
        saw(phrase.cutoff, frequency * 1.004, 0.48), 0.16, fadeOut);
    }
    for (const [step, midi] of bar.bass.entries()) {
      if (midi === null) continue;
      const frequency = hz(midi);
      const upper = saw(1100, frequency * 2);
      const attack = section === "drop" ? 0.013 : 0.026;
      note(start + step * beat, beat * 0.79, 0.26 * phrase.bass, 0, time =>
        0.79 * Math.sin(tau * frequency * time) + 0.33 * upper(time), attack, 0.115);
    }
    for (const [step, midi] of bar.lead.entries()) {
      if (midi === null || (beforeDrop && step === 7)) continue;
      const onset = start + step * beat / 2;
      const frequency = hz(midi);
      const voice = score.lead_voice ?? "pluck";
      const gain = phrase.lead * (step % 2 === 0 ? 1 : 0.83);
      const leadDuration = beat * 0.49;
      const lead = leadPatch(voice, phrase.cutoff, frequency, 0);
      note(onset, leadDuration, 0.21 * gain, 0, lead, 0.012, 0.10);
      if (voice === "supersaw") {
        note(onset, leadDuration, 0.097 * gain, -0.78, leadPatch(voice, phrase.cutoff, frequency * 0.993, 0.19), 0.018, 0.11);
        note(onset + 0.006, leadDuration, 0.097 * gain, 0.78, leadPatch(voice, phrase.cutoff, frequency * 1.007, 0.37), 0.018, 0.11);
      }
      note(onset + beat * 0.75, leadDuration, 0.062 * gain, -0.67, lead, 0.021, 0.12);
      note(onset + beat * 1.5, leadDuration, 0.032 * gain, 0.67, lead, 0.021, 0.12);
    }

    if (phrase.drums) {
      for (const step of pattern.kick) {
        if ((beforeDrop && step >= 6) || (finalBar && step >= 7)) continue;
        if (section === "intro" && step % 4 !== 0) continue;
        kick(start + step * beat / 2, 0.55 * phrase.drums);
      }
      for (const step of pattern.snare) {
        if (beforeDrop && step >= 4) continue;
        clap(start + step * beat / 2, 0.255 * phrase.drums);
      }
      for (const step of pattern.hat) {
        if (beforeDrop && step >= 6) continue;
        const open = section === "drop" && step % 2 === 1;
        const pan = step % 3 ? 0.37 : -0.37;
        cymbal(start + step * beat / 2, open ? 0.22 : 0.065, (open ? 0.20 : 0.13) * phrase.drums, pan);
      }
    }
    if (beforeDrop && score.groove !== "ambient") {
      riser(start, 3.65 * beat);
      for (let step = 0; step < 7; step++) clap(start + (2 + step / 4) * beat, 0.07 + step * 0.018);
    }
    if (atDrop && score.groove !== "ambient") cymbal(start, 1.1, 0.28, 0.33);
  }

  let nextKick = 0, lastKick = -sampleRate;
  for (let index = 0; index < length; index++) {
    while (nextKick < kickFrames.length && kickFrames[nextKick] <= index) lastKick = kickFrames[nextKick++];
    const sinceKick = (index - lastKick) / sampleRate;
    const untilKick = nextKick < kickFrames.length ? (kickFrames[nextKick] - index) / sampleRate : Infinity;
    const attack = untilKick < 0.008 ? 1 - 0.49 * (1 - untilKick / 0.008) : 1;
    const recovery = sinceKick < 0.45 ? 1 - 0.49 * Math.exp(-sinceKick * 11) : 1;
    const duck = Math.min(attack, recovery);
    left[index] = drumsLeft[index] + left[index] * duck;
    right[index] = drumsRight[index] + right[index] * duck;
  }
  for (const { pcm, bar } of samples) mixSample(left, right, pcm, beat, bar);
  if (intro) mixIntro(left, right, intro);

  // A stereo-linked soft limiter keeps drum hits from clipping without moving the stereo image.
  const drive = 1.92;
  const ceiling = 10 ** (-1 / 20);
  const knee = 0.61;
  const pcm = Buffer.alloc(length * 4);
  for (let index = 0; index < length; index++) {
    const fade = Math.min(1, (length - index) / (sampleRate * 0.15));
    const peak = Math.max(Math.abs(left[index]), Math.abs(right[index])) * drive;
    const limited = peak > knee ? knee + (ceiling - knee) * (1 - Math.exp(-(peak - knee) / (ceiling - knee))) : peak;
    const scale = (peak ? limited / peak : 1) * drive * fade * 32767;
    pcm.writeInt16LE(Math.round(left[index] * scale), index * 4);
    pcm.writeInt16LE(Math.round(right[index] * scale), index * 4 + 2);
  }
  return pcmWave([pcm], sampleRate, 2);
}
