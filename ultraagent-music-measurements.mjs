import { musicSampleRate } from "./ultraagent-live-mix-audio.mjs";

const fftSize = 2048;
const window = Float64Array.from({ length: fftSize }, (_, index) =>
  0.5 * (1 - Math.cos(2 * Math.PI * index / (fftSize - 1))));
const round = value => Math.round(value * 10) / 10;
const db = amplitude => amplitude > 0 ? round(20 * Math.log10(amplitude)) : null;

function spectrum(real, imaginary) {
  for (let index = 1, reversed = 0; index < fftSize; index++) {
    let bit = fftSize >> 1;
    while (reversed & bit) {
      reversed ^= bit;
      bit >>= 1;
    }
    reversed ^= bit;
    if (index < reversed) [real[index], real[reversed]] = [real[reversed], real[index]];
  }
  for (let length = 2; length <= fftSize; length *= 2) {
    const stepR = Math.cos(-2 * Math.PI / length);
    const stepI = Math.sin(-2 * Math.PI / length);
    const half = length / 2;
    for (let start = 0; start < fftSize; start += length) {
      let r = 1, i = 0;
      for (let k = start; k < start + half; k++) {
        const other = k + half;
        const x = real[other] * r - imaginary[other] * i;
        const y = real[other] * i + imaginary[other] * r;
        real[other] = real[k] - x;
        imaginary[other] = imaginary[k] - y;
        real[k] += x;
        imaginary[k] += y;
        const nextR = r * stepR - i * stepI;
        i = r * stepI + i * stepR;
        r = nextR;
      }
    }
  }
}

function repeatingPulse(envelope) {
  // The low-frequency onset envelope is sampled every 10 ms.
  if (envelope.length < 400) return;
  const onsets = envelope.slice(1).map((level, index) => Math.max(0, level - envelope[index]));
  const scores = [];
  for (let lag = 30; lag <= 94; lag++) {
    let cross = 0, lead = 0, follow = 0;
    for (let index = lag; index < onsets.length; index++) {
      const a = onsets[index], b = onsets[index - lag];
      cross += a * b;
      lead += a * a;
      follow += b * b;
    }
    scores[lag] = cross / Math.sqrt(lead * follow) || 0;
  }
  const best = Math.max(...scores.slice(30));
  if (best < 0.42) return;
  const lag = scores.findIndex((value, index) => index > 30 && index < 94 &&
    value >= best * 0.9 && value >= scores[index - 1] && value > scores[index + 1]);
  if (lag < 0) return;
  const offset = 0.5 * (scores[lag - 1] - scores[lag + 1]) / (scores[lag - 1] - 2 * scores[lag] + scores[lag + 1]);
  return round(6000 / (lag + offset));
}

export function measureMusic(pcm) {
  const frames = Math.floor(pcm.length / 4);
  if (!frames) throw new Error("The track contains no PCM samples.");
  let peak = 0, energy = 0, midEnergy = 0, sideEnergy = 0, clipped = 0;
  let low = 0, hopEnergy = 0;
  const sections = Array.from({ length: 4 }, () => ({ energy: 0, frames: 0 }));
  const envelope = [];
  const lowCoefficient = 1 - Math.exp(-2 * Math.PI * 150 / musicSampleRate);
  for (let frame = 0; frame < frames; frame++) {
    const left = pcm.readInt16LE(frame * 4) / 32768;
    const right = pcm.readInt16LE(frame * 4 + 2) / 32768;
    const frameEnergy = (left ** 2 + right ** 2) / 2;
    peak = Math.max(peak, Math.abs(left), Math.abs(right));
    if (Math.max(Math.abs(left), Math.abs(right)) >= 32767 / 32768) clipped++;
    energy += frameEnergy;
    midEnergy += ((left + right) / 2) ** 2;
    sideEnergy += ((left - right) / 2) ** 2;
    const section = sections[Math.floor(frame * 4 / frames)];
    section.energy += frameEnergy;
    section.frames++;
    low += lowCoefficient * ((left + right) / 2 - low);
    hopEnergy += low * low;
    if ((frame + 1) % (musicSampleRate / 100) === 0) {
      envelope.push(Math.sqrt(hopEnergy / (musicSampleRate / 100)));
      hopEnergy = 0;
    }
  }
  const bands = [0, 0, 0];
  const real = new Float64Array(fftSize), imaginary = new Float64Array(fftSize);
  // Analyze stereo power from both channels. Limit the number of windows on long inputs.
  const stride = Math.max(fftSize, Math.floor(frames / 512));
  for (let base = 0; base < frames; base += stride) {
    for (let channel = 0; channel < 2; channel++) {
      imaginary.fill(0);
      for (let index = 0; index < fftSize; index++) {
        real[index] = base + index < frames ? pcm.readInt16LE((base + index) * 4 + channel * 2) * window[index] : 0;
      }
      spectrum(real, imaginary);
      for (let bin = 1; bin < fftSize / 2; bin++) {
        const hertz = bin * musicSampleRate / fftSize;
        bands[hertz < 180 ? 0 : hertz < 3500 ? 1 : 2] += real[bin] ** 2 + imaginary[bin] ** 2;
      }
    }
    if (base + fftSize >= frames) break;
  }
  const totalPower = bands.reduce((sum, band) => sum + band, 0);
  const [bass, mid, treble] = bands.map(band => totalPower ? round(band / totalPower * 100) : 0);
  const pulse = repeatingPulse(envelope);
  return {
    duration_seconds: round(frames / musicSampleRate),
    peak_dbfs: db(peak), rms_dbfs: db(Math.sqrt(energy / frames)),
    clipped_frames: clipped,
    stereo_side_db: midEnergy ? db(Math.sqrt(sideEnergy / midEnergy)) : null,
    energy_percent: { bass_below_180_hz: bass, mids: mid, treble_above_3500_hz: treble },
    section_rms_dbfs: sections.map(section => section.frames ? db(Math.sqrt(section.energy / section.frames)) : null),
    ...(pulse !== undefined && { estimated_pulse_bpm: pulse }),
  };
}
