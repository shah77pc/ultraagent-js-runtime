import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { realtimeAudioFormat, realtimeAudioSpeed, realtimePlaybackRate } from "./ultraagent-audio.mjs";
import { connectLive, connectRealtime, defaultLiveModel, defaultRealtimeModel, exchange, requestStructured } from "./ultraagent-endpoint.mjs";
import { decodeMusic, musicSampleRate } from "./ultraagent-live-mix-audio.mjs";
import { analyzeMusicSample } from "./ultraagent-music-listen.mjs";
import { measureMusic } from "./ultraagent-music-measurements.mjs";
import { renderMusic } from "./ultraagent-music-render.mjs";

const composerModel = "gpt-6.2-sol";
const grooves = ["house", "breakbeat", "half-time", "ambient"];
const sections = ["intro", "groove", "breakdown", "build", "drop", "outro"];
const leadVoices = ["supersaw", "pluck", "fm"];

const composerInstructions = [
  "Compose a short original electronic instrumental using a 4/4 grid.",
  "Follow the brief for mood and style. Give the piece a musical shape with a motif, variation, and a clear ending.",
  "Label each bar with the arrangement section. For EDM with room to develop, contrast a sparse intro or breakdown with a build, a full drop, and a short outro. Use consecutive bars in the same section and recall the central hook in the drop.",
  "Select supersaw for an anthemic lead, pluck for a softer melodic hook, or fm for a bright electronic lead. The renderer adds instrumentation and drum transitions based on each section.",
  "Each bar has a chord of 3 or 4 MIDI notes (43–78), 4 quarter-note bass steps (28–55), and 8 eighth-note lead steps (55–91). A null step is a rest.",
  "Keep the chords, bass, and lead in a coherent key. Leave room for the lead and avoid filling every step.",
  "Return a short title and one original line of up to 12 words for a spoken intro. Do not include any artist references in the score.",
].join(" ");

function scoreFormat(bars) {
  const steps = (count, minimum, maximum, rests) => ({
    type: "array", minItems: count, maxItems: count,
    items: { type: rests ? ["integer", "null"] : "integer", minimum, maximum },
  });
  const properties = {
    title: { type: "string", minLength: 1, maxLength: 80 },
    intro: { type: "string", minLength: 1, maxLength: 120 },
    bpm: { type: "integer", minimum: 60, maximum: 180 },
    groove: { type: "string", enum: grooves },
    lead_voice: { type: "string", enum: leadVoices },
    bars: {
      type: "array", minItems: bars, maxItems: bars,
      items: {
        type: "object", additionalProperties: false, required: ["section", "chord", "bass", "lead"],
        properties: {
          section: { type: "string", enum: sections },
          chord: { ...steps(3, 43, 78, false), maxItems: 4 },
          bass: steps(4, 28, 55, true),
          lead: steps(8, 55, 91, true),
        },
      },
    },
  };
  return { type: "json_schema", strict: true, name: "music_score", schema: {
    type: "object", additionalProperties: false, required: Object.keys(properties), properties,
  } };
}

function readScore(score, expectedBars) {
  const inRange = (note, min, max) => Number.isInteger(note) && note >= min && note <= max;
  const validSteps = (steps, length, min, max) => Array.isArray(steps) && steps.length === length &&
    steps.every(note => note === null || inRange(note, min, max));
  if (!score || typeof score.title !== "string" || !score.title.trim() || score.title.length > 80 ||
      typeof score.intro !== "string" || !score.intro.trim() || score.intro.length > 120 ||
      !inRange(score.bpm, 60, 180) || !grooves.includes(score.groove) || !leadVoices.includes(score.lead_voice) ||
      !Array.isArray(score.bars) || score.bars.length !== expectedBars || !score.bars.every(bar =>
        bar && sections.includes(bar.section) && Array.isArray(bar.chord) && inRange(bar.chord.length, 3, 4) &&
        bar.chord.every(note => inRange(note, 43, 78)) &&
        validSteps(bar.bass, 4, 28, 55) && validSteps(bar.lead, 8, 55, 91))) {
    throw new Error("GPT-6 returned an invalid music score.");
  }
  return score;
}

async function compose(brief, bars, observations) {
  const instructions = [
    composerInstructions,
    `Write exactly ${bars} bars.`,
    observations && "Use the sample observations as production context. Invent a different melody and arrangement. When the brief specifies a change, follow it even if it differs from the sample.",
  ].filter(Boolean).join(" ");
  const input = observations ? JSON.stringify({ brief, sampleObservations: observations }) : brief;
  const score = await requestStructured(composerModel, instructions, input, scoreFormat(bars), 120_000);
  return readScore(score, bars);
}

function realtimeIntro(text) {
  const chunks = [];
  return exchange(connectRealtime(defaultRealtimeModel), (event, send, finish) => {
    if (event.type === "session.created") {
      send({ type: "session.update", session: { type: "realtime", output_modalities: ["audio"],
        audio: { output: { format: realtimeAudioFormat, voice: "echo", speed: realtimeAudioSpeed } } } });
    }
    if (event.type === "session.updated") {
      send({ type: "conversation.item.create", item: { type: "message", role: "user",
        content: [{ type: "input_text", text }] } });
      send({ type: "response.create", response: { tool_choice: "none",
        instructions: "Read the supplied text aloud verbatim as a short, confident radio introduction." } });
    }
    if (event.type === "response.output_audio.delta") chunks.push(Buffer.from(event.delta, "base64"));
    if (event.type === "response.done") {
      if (event.response?.status !== "completed" || !chunks.length) throw new Error("Realtime generated no usable intro.");
      finish(null, { pcm: Buffer.concat(chunks), rate: realtimePlaybackRate });
    }
  }, 25_000);
}

function liveIntro(text) {
  const socket = connectLive();
  const chunks = [];
  const silence = Buffer.alloc(realtimeAudioFormat.rate / 10 * 2).toString("base64");
  let timer, lastSpeech = 0, hasTranscript = false, closing = false;
  socket.once("close", () => clearInterval(timer));
  return exchange(socket, (event, send, finish) => {
    if (event.type === "socket.open") {
      send({
        type: "session.start", session: {
          model: defaultLiveModel, audio: { format: realtimeAudioFormat, output: { voice: "meridian" } },
          input: [{ type: "message", role: "developer", content: [{ type: "input_text",
            text: `Begin speaking now. Read this short radio introduction exactly, then pause: ${JSON.stringify(text)}` }] }],
        },
      });
    }
    if (event.type === "session.started") {
      timer = setInterval(() => {
        // Live has no audio-done event. Keep the audio clock running until the intro goes quiet.
        if (hasTranscript && lastSpeech && Date.now() - lastSpeech >= 1_600) {
          clearInterval(timer);
          closing = true;
          send({ type: "session.close" });
        } else send({ type: "session.input_audio.append", audio: silence });
      }, 100);
    }
    if (event.type === "session.output_audio.delta") {
      const chunk = Buffer.from(event.delta, "base64");
      chunks.push(chunk);
      for (let offset = 0; offset + 1 < chunk.length; offset += 2) {
        if (Math.abs(chunk.readInt16LE(offset)) > 400) {
          lastSpeech = Date.now();
          break;
        }
      }
    }
    if (event.type === "session.output_transcript.delta" && event.delta?.trim()) hasTranscript = true;
    if (event.type === "session.closed") {
      if (!closing || !hasTranscript || !lastSpeech) throw new Error("GPT-Live generated no usable intro.");
      finish(null, { pcm: Buffer.concat(chunks), rate: realtimeAudioFormat.rate });
    }
  }, 20_000);
}

async function renderIntro(text, voice, report) {
  if (voice === "none") return;
  const providers = voice === "auto" ? ["live", "realtime"] : [voice];
  for (const provider of providers) {
    const name = provider === "live" ? "GPT-Live" : "Realtime";
    try {
      const intro = await (provider === "live" ? liveIntro(text) : realtimeIntro(text));
      report(`Spoken intro generated with ${name}.`);
      return intro;
    } catch (error) {
      if (voice !== "auto") throw new Error(`${name} intro failed: ${error.message}`);
      report(`${name} intro unavailable: ${error.message}`, true);
    }
  }
  report("Rendering the instrumental.");
}

function samplePath(sample, workDir) {
  if (typeof sample?.path !== "string" || !sample.path.trim()) throw new Error("Supply an audio sample path.");
  const path = resolve(workDir, sample.path);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`Sample file not found: ${path}`);
  const startSeconds = sample.start_seconds ?? 0;
  if (!Number.isFinite(startSeconds) || startSeconds < 0) throw new Error("Sample start must be a nonnegative number of seconds.");
  return { path, startSeconds };
}

async function loadSample({ path, startSeconds }, index = 0) {
  const decoded = await decodeMusic(path);
  const offset = Math.floor(startSeconds * musicSampleRate) * 4;
  const pcm = decoded.subarray(offset, offset + 12 * musicSampleRate * 4);
  if (pcm.length < musicSampleRate) throw new Error(`The selected sample must contain at least 0.25 seconds of audio: ${path}`);
  const durationSeconds = pcm.length / (musicSampleRate * 4);
  return { index, path, start_seconds: startSeconds, duration_seconds: durationSeconds, pcm };
}

export async function listenToMusicSample(args, workDir = process.cwd()) {
  if (args.focus !== undefined && (typeof args.focus !== "string" || args.focus.length > 500)) {
    throw new Error("Use a listening focus of up to 500 characters.");
  }
  const { pcm, index, ...sample } = await loadSample(samplePath(args, workDir));
  return { ...sample, ...await analyzeMusicSample(pcm, "realtime", undefined, args.focus) };
}

export async function createMusicTrack({
  brief = "", output_path, bars = 8, samples = [], spoken_intro = false,
  voice = spoken_intro ? "realtime" : "none", listen,
}, workDir = process.cwd(), report = () => {}) {
  if (!Number.isInteger(bars) || bars < 4 || bars > 24) throw new Error("Choose a whole number of bars between 4 and 24.");
  if (!["auto", "live", "realtime", "none"].includes(voice)) throw new Error("Choose voice auto, live, realtime, or none.");
  if (listen !== undefined && !["auto", "live", "realtime"].includes(listen)) throw new Error("Choose listener auto, live, or realtime.");
  if (!Array.isArray(samples) || samples.length > 4) throw new Error("Use up to four music samples.");
  if (typeof brief !== "string" || (!brief.trim() && !samples.length)) throw new Error("Supply a music brief or audio sample.");
  if (typeof output_path !== "string" || !output_path.trim()) throw new Error("Supply an output WAV path.");
  const output = resolve(workDir, output_path);
  if (extname(output).toLowerCase() !== ".wav") throw new Error("The output file must end in .wav.");
  if (existsSync(output)) throw new Error(`Output file already exists: ${output}`);

  const inputs = samples.map(sample => {
    const source = samplePath(sample, workDir);
    if (sample.bar !== undefined && (!Number.isInteger(sample.bar) || sample.bar < 1 || sample.bar > bars)) {
      throw new Error(`Place each sample on a bar between 1 and ${bars}.`);
    }
    return source;
  });
  const references = await Promise.all(inputs.map((sample, index) => loadSample(sample, index)));
  const observations = await Promise.all(references.map(async ({ path, pcm, index, start_seconds, duration_seconds }) => {
    if (listen) {
      report(`Listening to ${basename(path)} from ${start_seconds}s for ${duration_seconds.toFixed(1)}s.`);
      const assessment = await analyzeMusicSample(pcm, listen, report);
      report(assessment.notes ? `Sample notes: ${assessment.notes}`
        : `Sample analysis: ${assessment.listening_status === "silent" ? "the excerpt is silent" : "using waveform measurements"}.`);
      return { sample: basename(path), ...assessment };
    }
    const { listening_notes } = samples[index];
    return { sample: basename(path), measurements: measureMusic(pcm),
      ...(typeof listening_notes === "string" && listening_notes.trim() && { supplied_listening_notes: listening_notes.trim() }) };
  }));
  report(`Composing ${bars} bars with ${composerModel}.`);
  const score = await compose(brief.trim() || "Create an original piece that takes its production cues from the references.",
    bars, observations.length ? observations : undefined);
  const intro = await renderIntro(score.intro.trim(), voice, report);
  const excerpts = references.filter(({ index }) => samples[index].include_audio === true);
  const layers = excerpts.map(({ pcm, index }, layer) => ({
    pcm, bar: samples[index].bar ?? Math.floor((layer + 1) * bars / (excerpts.length + 1)) + 1,
  }));
  const wav = renderMusic(score, intro, layers);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, wav, { flag: "wx" });
  return {
    title: score.title.trim(), bpm: score.bpm, bars, path: output,
    duration_seconds: Number(((wav.length - 44) / (musicSampleRate * 4)).toFixed(2)),
    samples: references.map(({ index, path, start_seconds }) => {
      const layer = excerpts.findIndex(excerpt => excerpt.index === index);
      return { path, start_seconds, ...(layer >= 0 && { included_at_bar: layers[layer].bar }) };
    }),
  };
}

export async function runMusic(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    out: { type: "string" }, bars: { type: "string", default: "8" },
    voice: { type: "string", default: "auto" }, help: { type: "boolean" },
    sample: { type: "string" }, "sample-start": { type: "string" }, "use-sample": { type: "boolean" },
    listen: { type: "string", default: "auto" },
  } });
  if (values.help) {
    console.log('Usage: node ultraagent.mjs --music "music brief" [--out track.wav] [--bars 4–24] [--voice auto|live|realtime|none]\n'
      + 'Use --sample "reference.mp3" [--sample-start seconds] [--use-sample] [--listen auto|live|realtime] to compose from a sample.');
    return;
  }
  const brief = positionals.join(" ").trim();
  const bars = Number(values.bars);
  if (!values.sample && (values["sample-start"] !== undefined || values["use-sample"])) throw new Error("--sample-start and --use-sample require --sample.");
  const timestamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const samples = values.sample ? [{
    path: values.sample, start_seconds: Number(values["sample-start"] ?? 0), include_audio: values["use-sample"],
  }] : [];
  const result = await createMusicTrack({
    brief, bars, samples, output_path: values.out ?? `ultraagent-${timestamp}.wav`, voice: values.voice, listen: values.listen,
  }, process.cwd(), (message, warning) => (warning ? console.error : console.log)(message));
  console.log(`${result.title} · ${result.bpm} BPM\n${result.path}`);
}
