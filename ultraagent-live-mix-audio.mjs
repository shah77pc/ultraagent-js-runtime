import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { realtimeAudioFormat } from "./ultraagent-audio.mjs";

const run = promisify(execFile);
const windowsVlc = "C:/Program Files/VideoLAN/VLC/vlc.exe";
const vlc = process.env.ULTRAAGENT_VLC || (process.platform === "win32" && existsSync(windowsVlc) ? windowsVlc : "vlc");
const vlcOptions = ["--intf", "dummy", "--no-one-instance", "--no-video", "--play-and-exit"];
export const musicSampleRate = 44_100;
export const mixFrameSize = musicSampleRate / 10 * 4;
export const mixControls = {
  gainDb: { minimum: -24, maximum: 3, neutral: 0 },
  bassDb: { minimum: -12, maximum: 9, neutral: 0 },
  trebleDb: { minimum: -12, maximum: 9, neutral: 0 },
  width: { minimum: 0, maximum: 1.6, neutral: 1 },
};

function readStereoWave(data) {
  if (data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WAVE") return;
  let isCompatible = false;
  for (let offset = 12; offset + 8 <= data.length;) {
    const type = data.toString("ascii", offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (size > data.length - start) return;
    if (type === "fmt " && size >= 16) {
      isCompatible = data.readUInt16LE(start) === 1 && data.readUInt16LE(start + 2) === 2 &&
        data.readUInt32LE(start + 4) === musicSampleRate && data.readUInt16LE(start + 14) === 16;
    }
    if (type === "data" && isCompatible && size >= 4 && size % 4 === 0) return data.subarray(start, start + size);
    offset = start + size + (size % 2);
  }
}

export async function decodeMusic(path) {
  // Generated UltraAgent tracks already match the mixer format.
  if (/\.wav$/i.test(path)) {
    const pcm = readStereoWave(await readFile(path));
    if (pcm) return pcm;
  }
  const dir = await mkdtemp(join(tmpdir(), "ultraagent-mix-"));
  try {
    const wav = join(dir, "input.wav");
    await run(vlc, [
      ...vlcOptions, "--no-sout-video", "--sout",
      `#transcode{acodec=s16l,channels=2,samplerate=${musicSampleRate}}:std{access=file,mux=wav,dst='${wav.replaceAll("\\", "/").replaceAll("'", "\\'")}'}`,
      path,
    ], { windowsHide: true, timeout: 60_000 });
    const pcm = readStereoWave(await readFile(wav));
    if (!pcm) throw new Error("VLC did not produce stereo PCM audio.");
    return pcm;
  } catch (error) {
    if (error.code === "ENOENT" && error.path === vlc) {
      throw new Error("Install VLC or set ULTRAAGENT_VLC to its executable to play and decode music.");
    }
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function playMusicStream() {
  const child = spawn(vlc, [
    ...vlcOptions, "--file-caching=180", "--demux=rawaud", "--rawaud-channels=2",
    `--rawaud-samplerate=${musicSampleRate}`, "--rawaud-fourcc=s16l", "-",
  ], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  let error;
  child.once("error", cause => { error = cause; });
  child.stdin.on("error", cause => { error ??= cause; });
  return {
    write(frame) {
      if (error) throw error;
      if (child.exitCode !== null) throw new Error("The VLC audio stream closed before playback finished.");
      return new Promise((resolve, reject) => child.stdin.write(frame, cause => cause ? reject(cause) : resolve()));
    },
    close: new Promise((resolve, reject) => child.once("close", code => {
      if (code === 0 && !error) resolve();
      else reject(error ?? new Error(`VLC playback failed with exit code ${code}.`));
    })),
    end() { child.stdin.end(); },
  };
}

export function createMix() {
  let settings = Object.fromEntries(Object.entries(mixControls).map(([name, control]) => [name, control.neutral]));
  let target = [1, 1, 1, 1];
  const current = [...target];
  const low = [0, 0], upper = [0, 0];
  const lowCutoff = 1 - Math.exp(-2 * Math.PI * 180 / musicSampleRate);
  const highCutoff = 1 - Math.exp(-2 * Math.PI * 3500 / musicSampleRate);
  const smoothing = 1 - Math.exp(-1 / (musicSampleRate * 0.055));
  const toGain = db => 10 ** (db / 20);
  return {
    get settings() { return { ...settings }; },
    set(value) {
      for (const [name, { minimum, maximum }] of Object.entries(mixControls)) {
        if (!Number.isFinite(value[name]) || value[name] < minimum || value[name] > maximum) {
          throw new Error(`Invalid mix setting: ${name}.`);
        }
      }
      settings = Object.fromEntries(Object.keys(mixControls).map(name => [name, value[name]]));
      target = [toGain(value.gainDb), toGain(value.bassDb), toGain(value.trebleDb), value.width];
    },
    process(input) {
      const output = Buffer.allocUnsafe(input.length);
      function filtered(sample, channel) {
        low[channel] += lowCutoff * (sample - low[channel]);
        upper[channel] += highCutoff * (sample - upper[channel]);
        return sample + (current[1] - 1) * low[channel] + (current[2] - 1) * (sample - upper[channel]);
      }
      for (let offset = 0; offset < input.length; offset += 4) {
        for (let index = 0; index < target.length; index++) current[index] += smoothing * (target[index] - current[index]);
        const left = filtered(input.readInt16LE(offset), 0);
        const right = filtered(input.readInt16LE(offset + 2), 1);
        const mid = (left + right) / 2;
        const side = (left - right) / 2 * current[3];
        output.writeInt16LE(clampSample((mid + side) * current[0]), offset);
        output.writeInt16LE(clampSample((mid - side) * current[0]), offset + 2);
      }
      return output;
    },
  };
}

function clampSample(value) {
  return Math.max(-32_768, Math.min(32_767, Math.round(value)));
}

export function listeningFrame(stereo) {
  const ratio = musicSampleRate / realtimeAudioFormat.rate;
  const inputFrames = stereo.length / 4;
  const mono = Buffer.allocUnsafe(Math.floor(inputFrames / ratio) * 2);
  let start = 0;
  for (let offset = 0; offset < mono.length; offset += 2) {
    const end = Math.round((offset / 2 + 1) * ratio);
    let sum = 0;
    for (let frame = start; frame < end; frame++) {
      sum += stereo.readInt16LE(frame * 4) + stereo.readInt16LE(frame * 4 + 2);
    }
    mono.writeInt16LE(Math.round(sum / (2 * (end - start))), offset);
    start = end;
  }
  return mono;
}
