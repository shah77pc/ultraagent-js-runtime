import { ultraagentEntry } from "./ultraagent-entry.mjs";
import { createInterface } from "node:readline";
import { fork } from "node:child_process";

const endpoint = "https://api.openai.com/v1/responses";
const instructions = "Continue the supplied prose directly from its final character. If it ends mid-sentence, finish that sentence first. If it ends with a complete sentence, write the next sentence. Match the language, tone, and point of view. Output only the new prose, without repeating or quoting the supplied text or adding a heading.";

export async function continueProse(prefix, key, emit, request = fetch, short = false) {
  const response = await request(endpoint, {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4o", input: prefix, stream: true, store: false,
      instructions: instructions + (short
        ? " Add only one sentence or complete the existing sentence, then stop."
        : " Aim for 350 to 500 words in one continuous paragraph without line breaks."),
      max_output_tokens: short ? 120 : 900,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.error?.message ?? "OpenAI API returned HTTP " + response.status + ".");
  }
  if (!response.body) throw new Error("The API returned an empty response.");

  let pending = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(pending))) {
      const block = pending.slice(0, separator.index);
      pending = pending.slice(separator.index + separator[0].length);
      const data = block.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).replace(/^ /, "")).join("\n");
      if (!data || data === "[DONE]") continue;
      const event = JSON.parse(data);
      if (event.type === "response.output_text.delta") emit(event.delta);
      else if (event.type === "response.completed") return;
      else if (event.type === "response.incomplete" && event.response?.incomplete_details?.reason === "max_output_tokens") return;
      else if (["error", "response.failed", "response.incomplete"].includes(event.type)) {
        throw new Error(event.message ?? event.response?.error?.message ??
          event.response?.incomplete_details?.reason ?? "The API interrupted the continuation.");
      }
    }
  }
  throw new Error("The API stream closed before the continuation completed.");
}

function codexContinuation(short = false, wordModel, draft = false) {
  const agent = ultraagentEntry;
  let worker;
  return {
    write(prefix, emit) {
      if (!worker?.connected) {
        const mode = wordModel ? [draft ? "--draft" : "--word", wordModel] : short ? ["--short"] : [];
        worker = fork(agent, ["--thread", "--tui-events", "--prose", ...mode], {
          stdio: ["ignore", "ignore", "inherit", "ipc"],
          windowsHide: true,
          env: { ...process.env, ...(process.platform === "win32" && {
            NODE_USE_SYSTEM_CA: process.env.NODE_USE_SYSTEM_CA ?? "1",
          }) },
        });
      }
      const active = worker;
      return new Promise((resolve, reject) => {
        function finish(error) {
          active.off("message", onMessage);
          active.off("disconnect", onDisconnect);
          active.off("error", finish);
          if (error) reject(error);
          else resolve();
        }
        function onDisconnect() { finish(new Error("The Codex connection closed.")); }
        function onMessage(message) {
          if (message?.type === "turn-event" && message.kind === "text") emit(message.text);
          else if (message?.type === "turn-complete") finish(message.error ? new Error(message.error) : undefined);
        }
        active.on("message", onMessage);
        active.once("disconnect", onDisconnect);
        active.once("error", finish);
        active.send({ prompt: prefix }, error => { if (error) finish(error); });
      });
    },
    close() { if (worker?.connected) worker.disconnect(); },
  };
}

const functionWords = new Set((
  "a an the this that these those i you he she it we they me him her us them my your his its our their " +
  "and or but not so if when while because as at by for from in of on to with before after until over under " +
  "is are was were be been being do does did have has had can could may might will would shall should " +
  "who what where which there then than how some any every each more most no one both all"
).split(" "));

export function sentenceStructure(text) {
  return (text.toLowerCase().match(/\p{L}+(?:[\x27\u2019]\p{L}+)*|\p{N}+|[.,;:!?]/gu) ?? []).map(token => {
    if (functionWords.has(token) || /^[.,;:!?]$/.test(token)) return token;
    if (/^\p{N}+$/u.test(token)) return "<number>";
    if (token.endsWith("ing")) return "<-ing>";
    if (token.endsWith("ed")) return "<-ed>";
    if (token.endsWith("ly")) return "<-ly>";
    return "<word>";
  });
}

export function structureSimilarity(left, right) {
  if (!left.length || !right.length) return 0;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (const [index, token] of left.entries()) {
    const current = [index + 1];
    for (const [column, other] of right.entries()) {
      current.push(Math.min(previous[column + 1] + 1, current[column] + 1, previous[column] + Number(token !== other)));
    }
    previous = current;
  }
  return Math.round(100 * (1 - previous[right.length] / Math.max(left.length, right.length)));
}

function reportSimilarity(samples, prefix, compare) {
  const structures = samples.flatMap(({ suffix }, index) => suffix ? [{ index, tokens: sentenceStructure(suffix) }] : []);
  const pairs = [];
  for (const [index, a] of structures.entries()) {
    for (const b of structures.slice(index + 1)) pairs.push({ a, b, score: structureSimilarity(a.tokens, b.tokens) });
  }
  const strongest = pairs.reduce((best, pair) => !best || pair.score > best.score ? pair : best, undefined);
  console.log("\nSentence structure (shared opening excluded)");
  if (strongest) {
    const similar = pairs.filter(pair => pair.score >= 80).length;
    console.log(similar + " of " + pairs.length + " sample pairs scored at least 80% similar.");
    console.log("Closest samples: " + (strongest.a.index + 1) + " and " + (strongest.b.index + 1) + " (" + strongest.score + "%).");
    console.log("Example structure: " + strongest.a.tokens.join(" ").replace(/\s+([.,;:!?])/g, "$1"));
  }
  if (compare) {
    const candidate = compare.startsWith(prefix) ? compare.slice(prefix.length) : compare;
    const tokens = sentenceStructure(candidate);
    const unique = new Map();
    for (const sample of structures) {
      const key = samples[sample.index].suffix.toLowerCase();
      if (!unique.has(key)) unique.set(key, sample);
    }
    const matches = [...unique.values()].map(sample => ({
      ...sample, score: structureSimilarity(tokens, sample.tokens),
    })).sort((a, b) => b.score - a.score);
    const [closest] = matches;
    const strong = matches.filter(sample => sample.score >= 80).length;
    if (closest) {
      console.log("Candidate closest to sample " + (closest.index + 1) + " (" + closest.score + "% structural similarity).");
    }
    console.log(strong + " of " + matches.length + " distinct samples scored at least 80% similar to the candidate.");
    let verdict = "Inconclusive";
    if (tokens.filter(token => !/^[.,;:!?]$/.test(token)).length >= 6 && matches.length >= 3) {
      if (closest.score >= 90 && strong >= 3) verdict = "AI-like structure";
      else if (closest.score < 60) verdict = "Low resemblance to AI samples";
    }
    console.log("Verdict: " + verdict + ".");
  }
  console.log("Similarity compares sentence patterns. It cannot establish AI authorship.");
}

async function sampleWays(prefix, writers, compare) {
  const count = 10;
  let next = 0;
  const samples = Array(count);
  await Promise.all(writers.map(async write => {
    while (next < count) {
      const index = next++;
      let output = "";
      try {
        await write(prefix, text => { output += text; });
        const suffix = output.replace(/\s+/g, " ").trim();
        if (!suffix) throw new Error("Empty continuation.");
        samples[index] = { suffix };
      } catch (error) {
        samples[index] = { error: error.message };
      }
    }
  }));
  const distinct = new Set();
  for (const [index, { suffix, error }] of samples.entries()) {
    const label = String(index + 1).padStart(2, "0") + ". ";
    if (error) console.log(label + "Failed: " + error);
    else {
      distinct.add(suffix.toLowerCase());
      console.log(label + prefix + (/^[.,;:!?]/.test(suffix) ? "" : " ") + suffix);
    }
  }
  if (distinct.size < count) console.log(distinct.size + " distinct continuations out of " + count + " attempts.");
  reportSimilarity(samples, prefix, compare);
  return samples.every(sample => !sample.error);
}

const relayModels = ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-6-luna", "gpt-5.6-luna", "gpt-6.1-terra"];

function nextWord(text) {
  return text.trimStart().match(/^(?:[,;:.!?]\s*)?[\p{L}\p{N}]+(?:[\x27\u2019-][\p{L}\p{N}]+)*[.,;:!?]?/u)?.[0];
}

function wordSuffix(prefix, word) {
  return /\s$/.test(prefix) || /^[.,;:!?]/.test(word) ? word : " " + word;
}

async function readProse(session, prompt) {
  let output = "";
  await session.write(prompt, delta => { output += delta; });
  return output;
}

export async function verifyDraftBlock(prefix, limit, propose, verify, cancel, signal) {
  function request(text, index) {
    return Promise.resolve().then(() => verify(text, index)).then(nextWord, () => undefined);
  }

  const checks = [request(prefix, 0)];
  let remaining = await Promise.resolve().then(() => propose(prefix)).catch(() => "");
  const guesses = [];
  let assumed = prefix;
  for (let index = 0; index < limit && !signal.aborted; index++) {
    remaining = remaining.trimStart();
    const word = nextWord(remaining);
    if (!word) break;
    guesses.push(word);
    if (index) checks.push(request(assumed, index));
    assumed += wordSuffix(assumed, word);
    remaining = remaining.slice(word.length);
  }

  const words = [];
  let matched = 0;
  for (const [index, check] of checks.entries()) {
    const actual = await check;
    if (actual && !signal.aborted) words.push(actual);
    if (!actual || signal.aborted || actual !== guesses[index]) {
      for (let stale = index + 1; stale < checks.length; stale++) cancel(stale);
      break;
    }
    matched++;
  }
  return { words, matched };
}

async function relayWords(prefix, models, count, startIndex, signal, speculate,
  output = { write: text => process.stdout.write(text), report: text => console.log(text) }) {
  const sources = [];
  const sessions = new Map();
  const drafter = speculate ? codexContinuation(false, "gpt-6-luna", true) : undefined;
  function verifier(model, lane = 0) {
    const key = model + ":" + lane;
    if (!sessions.has(key)) sessions.set(key, codexContinuation(false, model));
    return sessions.get(key);
  }
  const close = () => {
    drafter?.close();
    for (const session of sessions.values()) session.close();
  };
  signal.addEventListener("abort", close, { once: true });
  let draft = prefix;
  let next = startIndex;
  let wordCount = 0;
  let draftMatches = 0;
  let lastModel;
  let attempts = 0;
  const failures = new Map();
  function commit(word, model) {
    const suffix = wordSuffix(draft, word);
    draft += suffix;
    if (draft.length > 24_000) draft = draft.slice(-24_000).replace(/^\S+\s*/, "");
    output.write(suffix);
    sources.push(word + " (" + model + ")");
    if (sources.length > 24) sources.shift();
    wordCount++;
    lastModel = model;
    attempts = 0;
    failures.clear();
  }
  output.write(prefix);
  try {
    while (wordCount < count && !signal.aborted) {
      if (speculate && attempts === 0 && models.length > 1 && count - wordCount > 1) {
        const offset = next;
        const modelAt = index => models[(offset + index) % models.length];
        const slot = index => verifier(modelAt(index), Math.floor(index / models.length));
        const block = await verifyDraftBlock(draft, Math.min(10, count - wordCount),
          text => readProse(drafter, text), (text, index) => readProse(slot(index), text),
          index => slot(index).close(), signal);
        if (signal.aborted) break;
        if (block.words.length) {
          for (const [index, word] of block.words.entries()) commit(word, modelAt(index));
          draftMatches += block.matched;
          next = (offset + block.words.length) % models.length;
          continue;
        }
      }
      const model = models[next];
      next = (next + 1) % models.length;
      attempts++;
      if (model !== lastModel) {
        const session = verifier(model);
        try {
          const response = await readProse(session, draft);
          if (signal.aborted) break;
          const word = nextWord(response);
          if (!word) throw new Error("Returned no word.");
          commit(word, model);
        } catch (error) {
          if (signal.aborted) break;
          failures.set(model, error.message);
          session.close();
        }
      }
      if (attempts >= models.length) {
        throw new Error("No other model could continue: " + [...failures].map(([model, error]) => model + ": " + error).join("; "));
      }
    }
  } finally {
    signal.removeEventListener("abort", close);
    close();
    output.write("\n");
    if (signal.aborted) output.report("Relay stopped after " + wordCount + " words.");
    if (speculate) output.report("Draft matches: " + draftMatches + " of " + wordCount + " emitted words.");
    if (sources.length) output.report((wordCount > sources.length ? "Last " + sources.length + " words: " : "") + sources.join(" | "));
  }
  return { draft, next };
}
export async function runContinuation(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log('Usage: node ultraagent.mjs --continue [--api] [--ways] [--compare "candidate"] [--relay] [--speculate] [--tui] [sentence]');
    console.log("Uses your Codex sign-in. Use --api with OPENAI_API_KEY for GPT-4o.");
    console.log("Type a sentence to continue, /more to extend it, or /exit to quit. --ways samples ten alternatives.");
    console.log("--relay continues until Ctrl+C. Use --words for a fixed length, or --models to choose the model order.");
    console.log("--speculate drafts up to ten words and checks guessed prefixes in parallel. Add --tui for a full-screen relay.");
    return;
  }
  let api = false;
  let ways = false;
  let compare;
  let relay = false;
  let speculate = false;
  let tui = false;
  let models;
  let words;
  while (["--api", "--ways", "--compare", "--relay", "--speculate", "--tui", "--models", "--words"].includes(args[0])) {
    const [flag, value] = args;
    if (flag === "--api") api = true;
    else if (flag === "--ways") ways = true;
    else if (flag === "--relay") relay = true;
    else if (flag === "--tui") { tui = true; relay = true; }
    else if (flag === "--speculate") {
      relay = true;
      speculate = true;
    } else if (flag === "--words") {
      words = value === "unlimited" ? Infinity : Number(value);
      if (words !== Infinity && (!Number.isSafeInteger(words) || words < 1 || words > 120)) throw new Error("--words requires a whole number from 1 to 120 or unlimited.");
      relay = true;
    } else if (flag === "--models") {
      models = value?.split(",").map(model => model.trim());
      if (!models?.length || models.some(model => !/^[a-z0-9][a-z0-9.-]*$/.test(model)) || new Set(models).size !== models.length) {
        throw new Error("--models requires a comma-separated list of distinct model names.");
      }
      relay = true;
    } else {
      if (!value?.trim() || value.startsWith("--")) throw new Error("--compare needs a candidate sentence.");
      compare = value;
      ways = true;
    }
    args = args.slice(["--compare", "--models", "--words"].includes(flag) ? 2 : 1);
  }
  if (relay && (api || ways)) throw new Error("--relay uses Codex models and cannot be combined with --api or --ways.");
  const relayCount = words ?? Infinity;
  const modelOrder = models ?? relayModels;
  if (relay && modelOrder.length < 2 && relayCount > 1) throw new Error("Supply at least two models to alternate across words.");
  const key = process.env.OPENAI_API_KEY;
  if (api && !key?.trim()) throw new Error("Set OPENAI_API_KEY in this terminal to use GPT-4o continuation.");
  const sessions = api || relay ? [] : Array.from({ length: ways ? 3 : 1 }, () => codexContinuation(ways));
  const writers = api ? Array.from({ length: ways ? 3 : 1 }, () =>
    (prefix, emit) => continueProse(prefix, key, emit, fetch, ways)) : sessions.map(session => session.write);
  const close = () => sessions.forEach(session => session.close());
  const write = writers[0];

  let draft = "";
  let nextRelayModel = 0;
  let activeRelay;
  async function runRelay(prefix, signal, output) {
    const start = prefix === draft ? nextRelayModel : 0;
    const result = await relayWords(prefix, modelOrder, relayCount, start, signal, speculate, output);
    draft = result.draft;
    nextRelayModel = result.next;
  }
  if (tui) {
    const { runTui } = await import("./ultrafast-tui.mjs");
    await runTui({
      workspace: process.cwd(),
      title: speculate ? "Speculative Relay" : "Word Relay",
      initialDraft: args.join(" "),
      runPrompt(text, { signal, emit }) {
        const more = text.trim() === "/more";
        if (more && !draft) throw new Error("Type a sentence first.");
        return runRelay(more ? draft : text, signal, {
          write: chunk => emit("agent", chunk),
          report: summary => emit("summary", summary + "\n"),
        });
      },
    });
    return;
  }
  async function writeContinuation(prefix) {
    if (relay) {
      const controller = new AbortController();
      activeRelay = controller;
      const stop = () => controller.abort();
      process.once("SIGINT", stop);
      try {
        await runRelay(prefix, controller.signal);
      } finally {
        process.off("SIGINT", stop);
        activeRelay = undefined;
      }
      return;
    }
    if (ways) {
      if (!await sampleWays(prefix, writers, compare)) process.exitCode = 1;
      return;
    }
    let output = "";
    let pendingSpace = false;
    try {
      await write(prefix, delta => {
        let chunk = "";
        for (const part of delta.match(/\s+|\S+/g) ?? []) {
          if (/^\s/.test(part)) pendingSpace = true;
          else {
            if (pendingSpace && (output || chunk)) chunk += " ";
            chunk += part;
            pendingSpace = false;
          }
        }
        output += chunk;
        if (chunk) process.stdout.write(chunk);
      });
    } finally {
      if (output && !output.endsWith("\n")) process.stdout.write("\n");
    }
    draft = prefix + (output && !/^\s|^[.,;:!?]/.test(output) ? " " : "") + output;
  }

  if (args.length) {
    try { await writeContinuation(args.join(" ")); }
    finally { close(); }
    return;
  }
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  const terminal = process.stdin.isTTY;
  let closed = false;
  reader.once("close", () => { closed = true; });
  if (relay) reader.on("SIGINT", () => {
    activeRelay?.abort();
    reader.close();
  });
  if (terminal && relay) console.log("Codex word relay. Type a sentence, or /exit. Press Ctrl+C to stop.");
  else if (terminal) console.log((api ? "GPT-4o" : "Codex") + (ways
    ? " continuation. Type a sentence to sample ten ways, or /exit."
    : " continuation. Type a sentence, /more, or /exit."));
  reader.setPrompt("continue> ");
  if (terminal) reader.prompt();
  try {
    for await (const line of reader) {
      const command = line.trim();
      if (command === "/exit" || command === "/quit") break;
      try {
        if (ways && command === "/more") console.error("Enter a sentence to sample ten continuations.");
        else if (command === "/more" && !draft) console.error("Type a sentence first.");
        else if (command) await writeContinuation(command === "/more" ? draft : line);
      } catch (error) {
        console.error("Continuation failed: " + error.message);
        if (!terminal) process.exitCode = 1;
      }
      if (terminal && !closed) reader.prompt();
    }
  } finally {
    reader.close();
    close();
  }
}
