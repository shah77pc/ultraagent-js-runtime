import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { pcmWaveHeader } from "./ultraagent-audio.mjs";
import { requestStructured } from "./ultraagent-endpoint.mjs";
import { createMix, decodeMusic, mixControls, mixFrameSize, musicSampleRate, playMusicStream } from "./ultraagent-live-mix-audio.mjs";
import { analyzeMusicSample } from "./ultraagent-music-listen.mjs";
import { measureMusic } from "./ultraagent-music-measurements.mjs";

function planEdit(request, observation, settings) {
  const properties = Object.fromEntries(Object.entries(mixControls).map(([name, { minimum, maximum }]) =>
    [name, { type: "number", minimum, maximum }]));
  properties.summary = { type: "string", minLength: 1, maxLength: 160 };
  return requestStructured(
    "gpt-6.2-sol",
    "You are editing a stereo master. Apply the operator's request using the observations, waveform measurements and current settings. When listening_status is measured_only, use the measurements and do not infer any unheard instruments. Return absolute settings, retaining unaffected controls. gainDb controls overall output, bassDb controls lows below about 180 Hz, trebleDb controls highs above about 3.5 kHz, and width controls stereo spread (0 mono, 1 original). Use moderate changes and summarize the change accurately. Only these controls are available.",
    JSON.stringify({ request, observation, settings }),
    { type: "json_schema", strict: true, name: "live_mix", schema: {
      type: "object", additionalProperties: false, properties, required: Object.keys(properties),
    } },
    25_000, "low",
  );
}

export async function runLiveMix(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    out: { type: "string" }, listen: { type: "string", default: "auto" }, edit: { type: "string" },
    seconds: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log('Usage: node ultraagent.mjs --mix "song.mp3" [--out mix.wav] [--listen auto|live|realtime] [--edit "mix instruction"] [--seconds N]');
    return;
  }
  if (positionals.length !== 1) throw new Error("Supply one music file. See --mix --help.");
  if (!["auto", "live", "realtime"].includes(values.listen)) throw new Error("Choose --listen auto, live, or realtime.");
  const path = resolve(positionals[0]);
  const out = values.out && resolve(values.out);
  const seconds = values.seconds === undefined ? Infinity : Number(values.seconds);
  if (values.seconds !== undefined && (!Number.isFinite(seconds) || seconds < 1)) throw new Error("--seconds must be at least 1.");
  let input;
  const result = await runMixPlayer({ path, out, seconds, listen: values.listen }, controls => {
    function request(line) {
      const text = line.trim();
      if (text === ":quit") controls.stop();
      else if (text === ":listen") controls.listen().then(result => {
        console.log(result.notes ?? JSON.stringify(result.measurements));
      }, error => console.error(`Listening failed: ${error.message}`));
      else if (text) controls.edit(text).then(edit => {
        console.log(`Applied at ${edit.applied_seconds.toFixed(1)}s: ${edit.summary}`);
      }, error => console.error(`Mix edit failed: ${error.message}`));
    }
    if (values.edit) request(values.edit);
    input = createInterface({ input: process.stdin });
    input.on("line", request);
    input.on("SIGINT", controls.stop);
    console.log('Playing. Type :listen to analyze the current audio, a mix edit, or :quit to stop.');
    return () => input.close();
  });
  if (result.output_path) console.log(`Saved live mix: ${result.output_path}`);
}

export async function runMixPlayer({ path, out, seconds = Infinity, listen = "realtime", loop = false }, onReady, report) {
  if (out && (extname(out).toLowerCase() !== ".wav" || existsSync(out))) throw new Error("The mix output must be a new .wav file.");
  const pcm = await decodeMusic(path);
  const player = playMusicStream();
  const mix = createMix();
  const recent = [], queue = [];
  let stopped = false, finished = false, editing, listening, lastListen, dispose, elapsed = 0;
  let mixRevision = 0;
  let output, bytesWritten = 0;
  player.close.catch(() => {});
  const end = Math.min(pcm.length, Math.floor(seconds * musicSampleRate) * 4);
  const lengthSeconds = end / (4 * musicSampleRate);
  const warmup = Math.min(40, Math.max(2, Math.floor(lengthSeconds * 8)));
  function startEdit({ text, resolve: accepted, reject }) {
    const observation = {
      listening_status: "measured_only", measurements: measureMusic(Buffer.concat(recent)),
      ...(lastListen && { previous_listening: lastListen }),
    };
    editing = (async () => {
      if (finished || stopped) throw new Error("Playback ended before the edit arrived.");
      const update = await planEdit(text, observation, mix.settings);
      if (finished || stopped) throw new Error("Playback ended before the edit arrived.");
      mix.set(update);
      mixRevision++;
      lastListen = undefined;
      accepted({ summary: update.summary, observation, applied_seconds: elapsed / 1000, settings: mix.settings });
    })().catch(reject).finally(() => { editing = undefined; });
  }
  const controls = {
    stop() { stopped = true; },
    status() {
      return { path, loop, length_seconds: lengthSeconds, played_seconds: elapsed / 1000, settings: mix.settings };
    },
    async listen(focus) {
      if (finished || stopped) throw new Error("Playback has ended.");
      if (listening) throw new Error("A live listening request is already running.");
      if (focus !== undefined && (typeof focus !== "string" || focus.length > 500)) {
        throw new Error("Use a listening focus of up to 500 characters.");
      }
      listening = (async () => {
        while (!finished && !stopped && recent.length < warmup) await wait(100);
        if (!recent.length) throw new Error("Playback ended before any audio was captured.");
        const excerpt = Buffer.concat(recent);
        const endSeconds = elapsed / 1000;
        const revision = mixRevision;
        const assessment = await analyzeMusicSample(excerpt, listen, report, focus);
        const result = { ...assessment, end_playback_seconds: endSeconds,
          start_playback_seconds: endSeconds - excerpt.length / (musicSampleRate * 4) };
        if (revision === mixRevision) lastListen = result;
        return result;
      })();
      try { return await listening; }
      finally { listening = undefined; }
    },
    async edit(text) {
      if (finished || stopped) throw new Error("Playback has ended.");
      if (typeof text !== "string" || !text.trim() || text.length > 500) throw new Error("Use a mix instruction between 1 and 500 characters.");
      if (queue.length >= 3) throw new Error("Wait for the queued edits to finish.");
      return new Promise((resolve, reject) => queue.push({ text: text.trim(), resolve, reject }));
    },
  };
  try {
    if (out) {
      output = await open(out, "wx");
      await output.writeFile(pcmWaveHeader(0, musicSampleRate, 2));
    }
    dispose = onReady?.(controls);
    const start = performance.now();
    do {
      for (let offset = 0; offset < end && !stopped; offset += mixFrameSize) {
        const frame = mix.process(pcm.subarray(offset, Math.min(offset + mixFrameSize, end)));
        await player.write(frame);
        if (output) {
          if (bytesWritten + frame.length > 0xffffffff - 36) throw new Error("The live mix reached the WAV file size limit.");
          await output.writeFile(frame);
          bytesWritten += frame.length;
        }
        recent.push(frame);
        if (recent.length > 80) recent.shift();
        if (!editing && queue.length && recent.length >= warmup) startEdit(queue.shift());
        elapsed += frame.length / (4 * musicSampleRate) * 1000;
        await wait(Math.max(0, start + elapsed - performance.now()));
      }
    } while (loop && !stopped);
  } finally {
    finished = true;
    dispose?.();
    for (const entry of queue) entry.reject(new Error("Playback ended before the edit started."));
    player.end();
    try {
      await player.close;
    } finally {
      try {
        if (output) await output.write(pcmWaveHeader(bytesWritten, musicSampleRate, 2), 0, 44, 0);
      } finally {
        try { await output?.close(); }
        finally { await Promise.allSettled([editing, listening]); }
      }
    }
  }
  return { ...controls.status(), ...(output && { output_path: out }) };
}
