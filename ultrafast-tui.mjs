import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { measureScroll, renderScreen, sanitize } from "./ultrafast-tui-view.mjs";
import { watchWorkingAgents } from "./working-agents.mjs";

const BEGIN = "\x1b[?1049h\x1b[?25l\x1b[?2004h";
const END = "\x1b[0m\x1b[?2004l\x1b[?25h\x1b[?1049l";
const PASTE_OPEN = "\x1b[200~";
const PASTE_CLOSE = "\x1b[201~";
const MAX_DRAFT = 256 * 1024;
const MAX_OUTPUT = 64 * 1024;
const MAX_EVENTS = 128;
const MAX_HISTORY = 80;
const MAX_HISTORY_SIZE = 512 * 1024;
const FILTERS = ["all", "agent", "frame", "system"];
const TURN_KINDS = new Map([["text", "agent"], ["tool", "tool"], ["error", "stderr"], ["summary", "summary"]]);
const KEYS = new Map(Object.entries({
  "\x1b[A": "up", "\x1b[B": "down", "\x1b[C": "right", "\x1b[D": "left",
  "\x1bOA": "up", "\x1bOB": "down", "\x1bOC": "right", "\x1bOD": "left",
  "\x1b[H": "home", "\x1b[F": "end", "\x1bOH": "home", "\x1bOF": "end",
  "\x1b[1~": "home", "\x1b[4~": "end", "\x1b[7~": "home", "\x1b[8~": "end",
  "\x1b[1;5H": "viewStart", "\x1b[1;5F": "viewEnd",
  "\x1b[3~": "delete", "\x1b[5~": "pageUp", "\x1b[6~": "pageDown",
  "\x1bOP": "help", "\x1b[11~": "help", "\x1b[[A": "help",
  "\x1b\r": "newline", "\x1b\n": "newline", "\x1b[13;2u": "newline", "\x1b[13;3u": "newline",
  "\r": "submit", "\n": "submit", "\x7f": "backspace", "\b": "backspace",
  "\x01": "home", "\x05": "end", "\x03": "quit", "\x04": "eof",
  "\x06": "filter", "\x12": "search", "\x15": "clearLine", "\x0c": "redraw",
}));
const ESC_KEYS = [PASTE_OPEN, ...Array.from(KEYS.keys()).filter(key => key.startsWith("\x1b"))];
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function leftOf(text, cursor) {
  return cursor > 0 ? graphemes.segment(text).containing(cursor - 1).index : 0;
}

function rightOf(text, cursor) {
  const current = graphemes.segment(text).containing(cursor);
  return current ? current.index + current.segment.length : text.length;
}

export async function runTui({ workspace, agent, runFrames, runPrompt, title = "UltraFast", initialDraft = "",
  input = process.stdin, output = process.stdout }) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function") {
    throw new Error("--tui requires an interactive terminal on stdin and stdout.");
  }
  const state = {
    workspace, title, entries: [], busy: null, thread: "new", draft: initialDraft, cursor: initialDraft.length,
    scroll: 0, filter: "all", query: "", searching: false, help: false, historySize: 0,
    notice: runPrompt ? "Enter starts the relay. Ctrl+C stops it." : "", searchCursor: 0,
  };
  const history = [];
  const children = new Set();
  const promptTasks = new Set();
  let historySize = 0, historyAt = 0, savedDraft = "", previousQuery = "";
  let nextId = 0, child, active, closed = false;
  let pending = "", escapeTimer, inPaste = false, pasted = "";
  let paintTask, needsPaint = false, repaint = true, blocked = false;
  let painted = [], paintedColumns, paintedRows;
  const decoder = new StringDecoder("utf8");
  const wasRaw = Boolean(input.isRaw);
  const wasPaused = input.isPaused();
  const realTerminal = input === process.stdin && output === process.stdout;
  const color = process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
  let finish, fail;
  const done = new Promise((resolve, reject) => { finish = resolve; fail = reject; });

  function draw(prefix = "") {
    if (closed || blocked) return;
    const columns = output.columns || 80;
    const rows = output.rows || 24;
    const { lines } = renderScreen(state, { columns, rows, color });
    const full = repaint || columns !== paintedColumns || rows !== paintedRows;
    let screen = prefix + (full ? "\x1b[2J" : "");
    const count = full ? lines.length : Math.max(lines.length, painted.length);
    for (let row = 0; row < count; row++) {
      const line = lines[row] ?? "";
      if (line === (full ? "" : painted[row] ?? "")) continue;
      // Address rows directly; newlines can scroll after a full-width bottom row.
      screen += `\x1b[${row + 1};1H${full ? "" : "\x1b[2K"}${line}`;
    }
    painted = lines;
    paintedColumns = columns;
    paintedRows = rows;
    needsPaint = repaint = false;
    if (screen) blocked = output.write(screen) === false;
  }

  function redraw() {
    if (closed) return;
    needsPaint = true;
    if (paintTask || blocked) return;
    // Batch I/O and promise updates without adding a fixed frame delay.
    paintTask = setImmediate(() => {
      paintTask = undefined;
      try { draw(); } catch (error) { stop(error); }
    });
  }

  function invalidatePaint() {
    repaint = true;
    redraw();
  }

  function onDrain() {
    blocked = false;
    if (needsPaint) redraw();
  }

  function post(kind, text, route = kind) {
    const entry = { id: ++nextId, kind, route, text, time: Date.now() };
    state.entries.push(entry);
    if (state.entries.length > MAX_EVENTS) state.entries.shift();
    redraw();
    return entry;
  }

  function keyedEntry(source, kind, key, label = "") {
    let entry = state.entries.findLast(entry => entry.source === source && entry.kind === kind && entry.key === key);
    if (!entry) {
      entry = post(kind, "", "agent");
      Object.assign(entry, { source, key, label });
    }
    return entry;
  }

  function addText(entry, text) {
    // Keep the original in a bounded buffer so split control sequences are sanitized together.
    entry.tail = ((entry.tail ?? "") + text).slice(-MAX_OUTPUT);
    entry.text = (entry.label ?? "") + entry.tail;
    redraw();
  }

  function append(job, kind, text, key) {
    if (closed || active !== job || !text) return;
    let entry = job.last;
    if (typeof key === "string") entry = keyedEntry(job.streamSource, kind, key);
    else if (!entry || entry.kind !== kind || entry.key !== undefined || !state.entries.includes(entry)) entry = post(kind, "", job.type);
    job.last = entry;
    addText(entry, text);
  }

  function finishJob(job, error) {
    if (closed || active !== job) return;
    active = undefined;
    state.busy = null;
    state.notice = error ? "Failed" : job.controller?.signal.aborted ? "Stopped" : "Complete";
    if (error) post("error", String(error.message ?? error), job.type);
    if (!error && !job.controller?.signal.aborted && !state.help && !state.searching && job.next === state.draft) submit();
    redraw();
  }

  function detachThread() {
    const current = child;
    child = undefined;
    state.thread = "new";
    if (current) {
      // Only terminate the direct IPC child owned by this UI.
      try { current.kill(); } catch {}
    }
  }

  function getThread() {
    if (child?.connected && !child.killed) return child;
    const token = randomUUID();
    const registration = resolve(workspace, ".ultraagent", "shell-jobs", `socket-${token}.json`);
    const current = spawn(process.execPath, [agent, "--thread", "--tui-events"], {
      cwd: workspace, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
      env: { ...process.env, ULTRAFAST_TUI_STREAM_TOKEN: token },
    });
    child = current;
    const closedChild = new Promise(done => current.once("close", done))
      .then(() => unlink(registration).catch(() => {}));
    children.add(closedChild);
    closedChild.then(() => children.delete(closedChild));
    state.thread = "live";
    for (const [stream, kind] of [[current.stdout, "agent"], [current.stderr, "stderr"]]) {
      stream.setEncoding("utf8");
      stream.on("data", data => {
        if (child !== current || closed) return;
        if (active?.child === current) append(active, kind, data);
        else post(kind, data.slice(-MAX_OUTPUT), "agent");
      });
    }
    current.on("message", message => {
      if (child !== current || closed) return;
      if (message?.type === "turn-event" && typeof message.text === "string") {
        if (message.kind === "shell" && typeof message.id === "string") {
          const entry = keyedEntry(current, "shell", message.id, `Shell ${message.id}\n`);
          addText(entry, message.text);
        } else if (message.kind === "shell-result") {
          post("shell", message.text.slice(-MAX_OUTPUT), "agent");
        } else if (active?.child === current) {
          const kind = TURN_KINDS.get(message.kind);
          if (kind) append(active, kind, message.text, message.id);
        }
      } else if (message?.type === "turn-complete" && active?.child === current) {
        finishJob(active, typeof message.error === "string" ? new Error(message.error) : undefined);
      }
    });
    function disconnected(error) {
      if (child !== current) return;
      detachThread();
      if (active?.child === current) finishJob(active, error);
      redraw();
    }
    current.on("error", disconnected);
    current.once("disconnect", () => disconnected(new Error("Agent thread ended. The next prompt starts a new thread.")));
    current.once("close", () => disconnected(new Error("Agent thread closed.")));
    return current;
  }

  function replaceDraft(text) {
    state.draft = text;
    state.cursor = text.length;
  }

  function remember(text) {
    if (history.at(-1) !== text) {
      history.push(text);
      historySize += text.length;
      while (history.length > MAX_HISTORY || historySize > MAX_HISTORY_SIZE) historySize -= history.shift().length;
    }
    historyAt = history.length;
    state.historySize = history.length;
    savedDraft = "";
  }

  function submit() {
    if (state.help) { setHelp(false); return; }
    if (state.searching) { state.searching = false; return; }
    const text = state.draft;
    const command = text.trim();
    if (!command) return;
    if (command === "/parallel") { state.notice = "Usage: /parallel <task>"; return; }
    const parallelTask = /^\/parallel\s+([\s\S]+)$/.exec(command)?.[1];
    const prompt = parallelTask ? [
      "Lead a parallel implementation of the task below. Split it into independent modules with stable contracts.",
      "Use spawn_agent to dispatch up to three scoped workers as soon as their contracts are stable. Give each worker disjoint files and a clear interface. Continue planning or building independent pieces while workers run.",
      "Integrate the work, run relevant tests, and report the result. If the task cannot be split safely, explain why and handle it directly.",
      `Task:\n${parallelTask}`,
    ].join("\n\n") : text;
    if (command === "/quit" || command === "/exit") return stop();
    if (command === "/help") { replaceDraft(""); setHelp(true); return; }
    if (command === "/clear") {
      if (active) { state.notice = "Wait for the current operation before clearing."; return; }
      state.entries.length = 0;
      state.scroll = 0;
      state.notice = "Transcript cleared";
      replaceDraft("");
      return;
    }
    if (command === "/reset") {
      if (state.busy === "frame") { state.notice = "Wait for the current frame before resetting."; return; }
      active?.controller?.abort();
      active = undefined;
      state.busy = null;
      detachThread();
      replaceDraft("");
      post("system", "Thread reset");
      return;
    }
    if (active) {
      if (active.type === "agent" && !/^\[[WER]\]/.test(command)) {
        active.next = text;
        state.notice = "Next prompt queued; edit to cancel";
      } else state.notice = "Busy - draft kept";
      return;
    }
    remember(text);
    replaceDraft("");
    const type = runFrames && /^\[[WER]\]/.test(command) ? "frame" : "agent";
    const job = active = { type, streamSource: Symbol() };
    state.busy = type;
    state.notice = "";
    state.scroll = 0;
    post("input", text, type);
    // Let terminal input and paint run before process creation, IPC serialization, or frame work.
    setImmediate(async () => {
      // Quit or reset may invalidate the pending job before it starts.
      if (closed || active !== job) return;
      try {
        if (type === "frame") {
          await runFrames(text.trimStart() + "\n", chunk => append(job, "frame", chunk));
          finishJob(job);
        } else if (runPrompt) {
          job.controller = new AbortController();
          state.thread = "live";
          const task = Promise.resolve(runPrompt(prompt, {
            signal: job.controller.signal,
            emit: (kind, chunk) => append(job, kind, chunk),
          }));
          promptTasks.add(task);
          try { await task; }
          finally { promptTasks.delete(task); }
          finishJob(job);
        } else {
          const current = job.child = getThread();
          current.send({ prompt }, error => { if (error) finishJob(job, error); });
        }
      } catch (error) { finishJob(job, error); }
    });
  }

  function moveVertical(direction) {
    const { draft, cursor } = state;
    const snap = offset => graphemes.segment(draft).containing(offset)?.index ?? offset;
    const start = cursor > 0 ? draft.lastIndexOf("\n", cursor - 1) + 1 : 0;
    const end = draft.indexOf("\n", cursor);
    if (direction < 0 && start > 0) {
      const priorStart = start > 1 ? draft.lastIndexOf("\n", start - 2) + 1 : 0;
      state.cursor = snap(Math.min(priorStart + cursor - start, start - 1));
      return;
    }
    if (direction > 0 && end >= 0) {
      const nextEnd = draft.indexOf("\n", end + 1);
      state.cursor = snap(Math.min(end + 1 + cursor - start, nextEnd < 0 ? draft.length : nextEnd));
      return;
    }
    if (historyAt === history.length) savedDraft = draft;
    const target = Math.max(0, Math.min(history.length, historyAt + direction));
    if (target !== historyAt) replaceDraft(target === history.length ? savedDraft : history[target]);
    historyAt = target;
  }

  function edit(key, value = "") {
    const search = state.searching;
    const field = search ? "query" : "draft";
    const point = search ? "searchCursor" : "cursor";
    const text = state[field];
    const i = state[point];
    let from = i, to = i;
    if (key === "left") { state[point] = leftOf(text, i); return; }
    if (key === "right") { state[point] = rightOf(text, i); return; }
    if (key === "home") { state[point] = i > 0 ? text.lastIndexOf("\n", i - 1) + 1 : 0; return; }
    if (key === "end") { const end = text.indexOf("\n", i); state[point] = end < 0 ? text.length : end; return; }
    if (key === "backspace") from = leftOf(text, i);
    else if (key === "delete") to = rightOf(text, i);
    else if (key === "clearLine") from = i > 0 ? text.lastIndexOf("\n", i - 1) + 1 : 0;
    else if (key === "eof") {
      if (!text && !search) { stop(); return; }
      to = rightOf(text, i);
    } else if (key === "newline" && !search) value = "\n";
    else if (key !== "text") return;
    if (search) value = value.replace(/[\n\t]/g, " ");
    const room = (search ? 256 : MAX_DRAFT) - text.length + to - from;
    if (value.length > room) {
      value = value.slice(0, room).replace(/[\uD800-\uDBFF]$/, "");
      state.notice = search ? "Search limit reached" : "Draft limit reached";
    }
    state[field] = text.slice(0, from) + value + text.slice(to);
    state[point] = from + value.length;
    if (search) state.scroll = 0;
    else if (active?.next !== undefined && state.draft !== active.next) {
      delete active.next;
      state.notice = "Queued prompt canceled";
    }
  }

  let preHelpScroll = 0;
  function setHelp(open) {
    if (open === state.help) return;
    if (open) preHelpScroll = state.scroll;
    state.scroll = open ? 0 : preHelpScroll;
    state.help = open;
  }

  function key(name, value) {
    if (closed) return;
    if (name === "quit") {
      if (active?.controller && !active.controller.signal.aborted) {
        active.controller.abort();
        state.notice = "Stopping";
        redraw();
      } else stop();
    }
    else if (name === "redraw") return invalidatePaint();
    else if (name === "help") setHelp(!state.help);
    else if (name === "escape") {
      if (state.help) setHelp(false);
      else if (state.searching) {
        state.searching = false;
        state.query = previousQuery;
        state.scroll = 0;
      } else if (state.query) { state.query = ""; state.scroll = 0; }
      else state.scroll = 0;
    } else if (name === "submit") submit();
    else if (name === "viewStart" || name === "viewEnd") {
      const atZero = (name === "viewStart") === state.help;
      state.scroll = atZero ? 0 : measureScroll(state, { rows: output.rows || 24, columns: output.columns || 80 });
    } else if (name === "pageUp" || name === "pageDown") {
      const dimensions = { rows: output.rows || 24, columns: output.columns || 80 };
      const limit = measureScroll(state, dimensions);
      const earlier = name === "pageUp";
      const step = Math.max(1, dimensions.rows - 8) * (earlier !== state.help ? 1 : -1);
      state.scroll = Math.min(limit, Math.max(0, Math.min(limit, state.scroll) + step));
    } else if (state.help) return;
    else if (name === "search") {
      if (state.searching) state.searching = false;
      else {
        previousQuery = state.query;
        state.searchCursor = state.query.length;
        state.searching = true;
      }
    } else if (name === "filter") {
      state.filter = FILTERS[(FILTERS.indexOf(state.filter) + 1) % FILTERS.length];
      state.scroll = 0;
    } else if (name === "up" || name === "down") {
      if (!state.searching) moveVertical(name === "up" ? -1 : 1);
    } else edit(name, value);
    redraw();
  }

  function feed(chunk) {
    clearTimeout(escapeTimer);
    pending += chunk;
    while (pending && !closed) {
      if (inPaste) {
        const end = pending.indexOf(PASTE_CLOSE);
        let consume = end < 0 ? pending.length : end;
        if (end < 0) {
          for (let length = Math.min(PASTE_CLOSE.length - 1, pending.length); length; length--) {
            if (pending.endsWith(PASTE_CLOSE.slice(0, length))) { consume -= length; break; }
          }
        }
        if (pasted.length <= MAX_DRAFT) pasted += pending.slice(0, Math.min(consume, MAX_DRAFT + 1 - pasted.length));
        pending = pending.slice(consume);
        if (end < 0) return;
        pending = pending.slice(PASTE_CLOSE.length);
        inPaste = false;
        key("text", sanitize(pasted.replace(/\r\n?/g, "\n")));
        pasted = "";
      } else if (pending.startsWith("\x1b")) {
        const seq = ESC_KEYS.find(candidate => pending.startsWith(candidate));
        if (seq) {
          pending = pending.slice(seq.length);
          if (seq === PASTE_OPEN) inPaste = true;
          else key(KEYS.get(seq));
          continue;
        }
        if (ESC_KEYS.some(candidate => candidate.startsWith(pending)) || /^\x1b\[[0-?]*[ -/]*$/.test(pending)) {
          escapeTimer = setTimeout(() => {
            if (pending === "\x1b") key("escape");
            pending = "";
          }, 50);
          return;
        }
        const unknown = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)/.exec(pending);
        pending = pending.slice(unknown ? unknown[0].length : 1);
        if (!unknown) key("escape");
      } else {
        const char = pending[0];
        if (KEYS.has(char)) {
          pending = pending.slice(pending.startsWith("\r\n") ? 2 : 1);
          key(KEYS.get(char));
        } else {
          const span = /^[^\x00-\x1f\x7f-\x9f]+/.exec(pending)?.[0];
          pending = pending.slice(span?.length ?? 1);
          if (span) key("text", span);
        }
      }
    }
  }

  function onData(chunk) {
    try { feed(typeof chunk === "string" ? chunk : decoder.write(chunk)); }
    catch (error) { stop(error); }
  }
  function onEnd() { stop(); }
  function stop(error) {
    if (closed) return;
    closed = true;
    active?.controller?.abort();
    if (error) fail(error);
    else finish();
  }

  let stopRoster;
  try {
    input.setRawMode(true);
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("close", onEnd);
    input.on("error", stop);
    output.on("error", stop);
    output.on("resize", invalidatePaint);
    output.on("drain", onDrain);
    if (realTerminal) for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, onEnd);
    draw(BEGIN);
    if (!runPrompt) stopRoster = watchWorkingAgents(workspace, names => {
      state.workingAgents = names;
      redraw();
    });
    input.resume();
    if (input.readableEnded || input.destroyed) stop();
    await done;
  } finally {
    closed = true;
    stopRoster?.();
    clearImmediate(paintTask);
    clearTimeout(escapeTimer);
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
    input.off("error", stop);
    output.off("error", stop);
    output.off("resize", invalidatePaint);
    output.off("drain", onDrain);
    if (realTerminal) for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(signal, onEnd);
    detachThread();
    if (wasPaused || input.listenerCount("data") === 0) input.pause();
    try { input.setRawMode(wasRaw); }
    finally { if (!output.destroyed) output.write(END); }
    // Windows can hold the workspace directory open until the direct child exits.
    await Promise.allSettled([...promptTasks, ...children]);
  }
}
