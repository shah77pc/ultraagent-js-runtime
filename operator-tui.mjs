import { Writable } from "node:stream";

const ESC = "\x1b[";
const palette = {
  reset: ESC + "0m", violet: ESC + "38;5;141m", text: ESC + "38;5;252m",
  muted: ESC + "38;5;244m", edge: ESC + "38;5;60m", green: ESC + "38;5;79m",
  header: ESC + "48;5;235m", active: ESC + "38;5;222m",
};

function clean(text) {
  return String(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
}

function fit(text, width) {
  const chars = Array.from(clean(text).replaceAll("\n", " "));
  return (chars.length > width ? chars.slice(0, Math.max(0, width - 1)).join("") + "…"
    : chars.join("") + " ".repeat(Math.max(0, width - chars.length)));
}

function wrap(text, width) {
  const lines = [];
  for (const line of clean(text).split("\n")) {
    const chars = Array.from(line);
    for (let i = 0; i < chars.length || i === 0; i += width) {
      lines.push(chars.slice(i, i + width).join(""));
    }
  }
  return lines;
}

const SHELL_TAIL_LIMIT = 8192; // UTF-16 code units per job
const SHELL_RUN_LIMIT = 128;  // Consecutive chunks of the same stream share a run.

function trimShellPrefix(text, start) {
  // Do not leave half a surrogate pair when trimming the head.
  const first = text.charCodeAt(start);
  const tail = text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
  // Copy the tail so a sliced string cannot retain the oversized parent.
  return Buffer.from(tail, "utf16le").toString("utf16le");
}

function appendShellOutput(entry, stream, delta) {
  if (delta.length > SHELL_TAIL_LIMIT) {
    delta = trimShellPrefix(delta, delta.length - SHELL_TAIL_LIMIT);
    entry.shell.length = 0;
    entry.length = 0;
    entry.truncated = true;
  }
  const last = entry.shell.at(-1);
  if (last?.stream === stream) last.text += delta;
  else entry.shell.push({ stream, text: delta });
  entry.length += delta.length;
  while (entry.shell.length > SHELL_RUN_LIMIT || entry.length > SHELL_TAIL_LIMIT) {
    const first = entry.shell[0];
    const excess = entry.length - SHELL_TAIL_LIMIT;
    entry.truncated = true;
    if (entry.shell.length > SHELL_RUN_LIMIT || first.text.length <= excess) {
      entry.length -= entry.shell.shift().text.length;
    } else {
      const tail = trimShellPrefix(first.text, excess);
      entry.length -= first.text.length - tail.length;
      first.text = tail;
    }
  }
}

function shellRows(entry, width) {
  const title = `  ${entry.speaker}  Shell job ${entry.jobId}${entry.truncated ? " (earlier output omitted)" : ""}`;
  const rows = wrap(title, width);
  for (const { stream, text } of entry.shell) {
    const prefix = `  [${stream}] `;
    const lines = text.replaceAll("\r\n", "\n").replace(/\n$/, "");
    if (width <= prefix.length) rows.push(...wrap(prefix + lines, width));
    else for (const line of wrap(lines, width - prefix.length)) rows.push(prefix + line);
  }
  return rows;
}

export function createOperatorTui(output, model) {
  const history = [];
  const toolResults = [];
  let viewport = 0;
  let scrollLimit = 0;
  let pendingPaint;
  let closed = false;
  let dirty = false;
  let blocked = false;
  let lastRows = [], lastCursor, lastSize;
  let reader, workingAgents = [];
  let tools = new Map();
  let toolFocus = false;
  let toolViewOpened = false;
  let latestReply;
  const readOutput = new Writable({ write(_chunk, _encoding, done) { done(); } });
  readOutput.isTTY = true;
  Object.defineProperty(readOutput, "columns", { get: () => output.columns || 80 });

  function paint(rows, row, column, size) {
    let changed = "";
    if (lastSize !== size) {
      changed = ESC + "2J";
      lastRows = [];
      lastSize = size;
    }
    for (let index = 0; index < Math.max(rows.length, lastRows.length); index++) {
      if (rows[index] !== lastRows[index]) {
        changed += ESC + `${index + 1};1H` + ESC + "2K" + (rows[index] ?? "");
      }
    }
    const cursor = ESC + `${row};${column}H`;
    if (!changed && cursor === lastCursor) return;
    lastRows = rows;
    lastCursor = cursor;
    blocked = output.write(ESC + "?25l" + changed + cursor + ESC + "?25h") === false;
  }

  function historyRows(entry, width) {
    if (entry.width !== width) {
      entry.rows = entry.shell ? shellRows(entry, width) : wrap(`  ${entry.speaker}  ${entry.message}`, width);
      entry.width = width;
    }
    return entry.rows;
  }

  function drawFullScreenTools(calls, width, height, prompt) {
    const { reset, green, active, muted, text, violet, header } = palette;
    const rows = [];
    const room = Math.max(0, height - 2);
    const waiting = !calls.length && workingAgents.length ? "  |  Agents working: " + workingAgents.length : "";
    const title = " LIVE TOOL CALLS  |  " + calls.length + " active tool " +
      (calls.length === 1 ? "call" : "calls") + waiting + "  |  F2 dashboard";
    const recent = history.at(-1);
    const activity = latestReply ?? (!calls.length ? recent : undefined);
    const activitySpace = activity && room >= 5
      ? (calls.length || toolResults.length ? Math.max(2, Math.floor(room / 3)) : room) : 0;
    const resultSpace = calls.length && toolResults.length && room - activitySpace >= 5 ? 3 : 0;
    const shellSpace = calls.length && recent?.shell && room - activitySpace - resultSpace >= 6
      ? Math.floor((room - activitySpace - resultSpace) / 3) : 0;
    const resultLimit = room - activitySpace;
    const callSpace = resultLimit - shellSpace - resultSpace;
    const visible = calls.slice(0, callSpace);
    for (const [index, call] of visible.entries()) {
      const label = "  " + (call.from ?? "Agent") + " \u00b7 " + call.label + " \u00b7 " + call.id +
        (call.running ? "  Running" : "");
      const body = String(call.text ?? "");
      const remainingCalls = visible.length - index;
      const slots = Math.max(1, Math.floor((callSpace - rows.length) / remainingCalls));
      const lines = wrap(body.slice(-width * height * 2), Math.max(1, width - 2));
      const detail = slots > 1 && (lines.length > 1 || label.length + body.length + 2 > width);
      rows.push(active + fit(label + (detail || !body ? "" : "  " + body), width) + reset);
      if (detail) {
        rows.push(...lines.slice(-(slots - 1)).map(line => text + fit("  " + line, width) + reset));
      }
    }
    if (calls.length > visible.length && rows.length < callSpace) {
      rows.push(muted + fit("  +" + (calls.length - visible.length) + " more calls", width) + reset);
    }
    if (shellSpace) {
      rows.push(...historyRows(recent, width).slice(-shellSpace).map(line => text + fit(line, width) + reset));
    }
    if (rows.length + 1 < resultLimit && toolResults.length) {
      rows.push(green + fit("  TOOL RESULTS", width) + reset);
      for (let i = toolResults.length - 1; i >= 0 && rows.length < resultLimit; i--) {
        const result = toolResults[i];
        rows.push(violet + fit("  " + result.speaker + " \u00b7 " + result.label, width) + reset);
        const lines = wrap(String(result.text).slice(0, width * height * 2), Math.max(1, width - 2));
        rows.push(...lines.slice(0, resultLimit - rows.length).map(line => text + fit("  " + line, width) + reset));
      }
    } else if (!calls.length && room && !activitySpace) {
      rows.push(muted + fit("  Waiting for tool calls.", width) + reset);
    }
    if (activitySpace) {
      rows.push(green + fit(latestReply ? "  LATEST AGENT REPLY" : "  LATEST ACTIVITY", width) + reset);
      rows.push(...historyRows(activity, width).slice(-(activitySpace - 1))
        .map(line => text + fit(line, width) + reset));
    }
    while (rows.length < room) rows.push("");
    return height > 1 ? [header + green + fit(title, width) + reset, ...rows, prompt] : [prompt];
  }

  function draw() {
    pendingPaint = undefined;
    if (closed || blocked || !dirty) return;
    dirty = false;
    const width = Math.max(1, (output.columns || 80) - 1);
    const height = Math.max(1, output.rows || 24);
    const size = `${width}x${height}`;
    const { reset, violet, text, muted, edge, green, active, header } = palette;
    const command = " › ";
    const room = Math.max(1, width - command.length);
    const cursor = reader?.cursor ?? 0;
    const input = reader?.line || "";
    const offset = Math.max(0, cursor - room + 1);
    const column = Math.min(width, command.length + cursor - offset + 1);
    const prompt = violet + command + reset + text + fit(input.slice(offset, offset + room * 2), room) + reset;
    const activeCalls = [...tools.values()].reverse();
    if (toolFocus) {
      paint(drawFullScreenTools(activeCalls, width, height, prompt), height, column, size);
      return;
    }
    if (height < 12 || width < 34) {
      const recent = history.at(-1);
      const call = activeCalls[0];
      const roster = workingAgents.length && height > 1
        ? `Working (${workingAgents.length}): ${workingAgents.join(", ")}` : "";
      const rows = recent && height > 1 ? historyRows(recent, width) : [];
      const available = height - 1 - Number(Boolean(roster));
      const showTool = call && available > Number(Boolean(rows.length));
      const roomForActivity = available - Number(Boolean(showTool));
      const shown = roomForActivity > 0 ? rows.slice(-roomForActivity) : [];
      const frame = roster ? [green + fit(roster, width) + reset] : [];
      frame.push(...shown.map(line => text + fit(line, width) + reset));
      if (showTool) {
        const tail = String(call.text).slice(-Math.max(1, Math.floor(width / 2)));
        frame.push(active + fit(call.label, Math.max(1, width - tail.length - 1)) + " " + fit(tail, Math.max(1, tail.length)) + reset);
      }
      frame.push(prompt);
      paint(frame, frame.length, column, size);
      return;
    }

    const roster = workingAgents.length
      ? `  WORKING AGENTS (${workingAgents.length}): ${workingAgents.join(", ")}` : "";
    const dashboard = [
      header + violet + fit(`  ULTRAAGENT    ${model}`, width) + reset,
      muted + fit(`  Background mode  ·  ${tools.size} active tool ${tools.size === 1 ? "call" : "calls"}`, width) + reset,
      ...(roster ? [green + fit(roster, width) + reset] : []),
      edge + "─".repeat(width) + reset,
    ];
    const contentHeight = height - dashboard.length - 4;
    const split = width >= 98;
    const rightWidth = split ? Math.floor(width * 0.42) : width;
    const leftWidth = split ? width - rightWidth - 1 : width;
    const liveHeight = split ? contentHeight : Math.min(5, Math.max(1, contentHeight - 3));
    const feedHeight = split ? contentHeight : Math.max(1, contentHeight - liveHeight - 1);
    const availableHistory = history.map(entry => historyRows(entry, leftWidth));
    const totalRows = availableHistory.reduce((count, lines) => count + lines.length, 0);
    scrollLimit = Math.max(0, totalRows - Math.max(1, feedHeight - 1));
    viewport = Math.min(viewport, scrollLimit);
    const end = totalRows - viewport;
    const start = Math.max(0, end - feedHeight + 1);
    const feed = [violet + fit(viewport ? "  ACTIVITY  ↑" : "  ACTIVITY", leftWidth) + reset];
    let position = 0;
    for (const lines of availableHistory) {
      for (let index = Math.max(0, start - position); index < Math.min(lines.length, end - position); index++) {
        feed.push((index === 0 ? text : muted) + fit(lines[index], leftWidth) + reset);
      }
      position += lines.length;
      if (position >= end) break;
    }
    if (feed.length === 1 && feedHeight > 1) {
      feed.push(muted + fit("  Enter a task to start a background worker.", leftWidth) + reset);
    }
    const live = [green + fit("  LIVE TOOL CALLS", rightWidth) + reset];
    const resultSpace = toolResults.length && liveHeight >= 4 ? Math.min(5, Math.floor(liveHeight / 2)) : 0;
    const callSpace = liveHeight - resultSpace;
    const visibleCount = Math.min(activeCalls.length, Math.max(0, callSpace - 1));
    const listed = activeCalls.length > visibleCount && visibleCount > 1 ? visibleCount - 1 : visibleCount;
    for (const call of activeCalls.slice(0, listed)) {
      const label = `  ${call.from ?? "Agent"} · ${call.label} · ${call.id} `;
      const labelRoom = Math.min(Array.from(label).length, Math.floor(rightWidth * 0.7));
      const tailRoom = rightWidth - labelRoom;
      const tail = Array.from(String(call.text).slice(-tailRoom * 2)).slice(-tailRoom).join("");
      live.push(active + fit(fit(label, labelRoom) + tail, rightWidth) + reset);
    }
    if (activeCalls.length > listed && live.length < callSpace) {
      live.push(muted + fit(`  +${activeCalls.length - listed} more · /tools`, rightWidth) + reset);
    }
    if (listed && live.length < callSpace) {
      const preview = wrap(String(activeCalls[0].text).slice(-rightWidth * 8), Math.max(1, rightWidth - 4));
      live.push(...preview.slice(-Math.min(3, callSpace - live.length))
        .map(line => text + fit(`  ${line}`, rightWidth) + reset));
    }
    if (live.length === 1 && callSpace > 1) live.push(muted + fit("  No arguments streaming.", rightWidth) + reset);
    if (resultSpace) {
      live.push(green + fit("  TOOL RESULTS", rightWidth) + reset);
      for (const result of [...toolResults].reverse()) {
        if (live.length >= liveHeight) break;
        live.push(violet + fit(`  ${result.speaker} · ${result.label}`, rightWidth) + reset);
        if (live.length < liveHeight) {
          const lines = wrap(String(result.text).slice(0, rightWidth * 6), Math.max(1, rightWidth - 4));
          live.push(...lines.slice(0, Math.min(3, liveHeight - live.length))
            .map(line => text + fit(`  ${line}`, rightWidth) + reset));
        }
      }
    }
    if (split) {
      for (let i = 0; i < contentHeight; i++) {
        dashboard.push((feed[i] ?? " ".repeat(leftWidth)) + edge + "│" + reset +
          (live[i] ?? " ".repeat(rightWidth)));
      }
    } else {
      for (let i = 0; i < liveHeight; i++) dashboard.push(live[i] ?? "");
      dashboard.push(edge + "─".repeat(width) + reset);
      for (let i = 0; i < feedHeight; i++) dashboard.push(feed[i] ?? "");
    }
    while (dashboard.length < height - 4) dashboard.push("");
    dashboard.splice(height - 4);
    dashboard.push(edge + "─".repeat(width) + reset, prompt,
      muted + fit("  Enter task   /chat room   F2 tools   PgUp/PgDn activity", width) + reset,
      muted + fit("  /history   /delete-history   /tools   /agents   /help", width) + reset);
    paint(dashboard, height - 2, column, size);
  }

  function requestRender() {
    if (closed) return;
    dirty = true;
    if (!blocked && !pendingPaint) pendingPaint = setImmediate(draw);
  }

  function onDrain() {
    blocked = false;
    if (dirty) requestRender();
  }

  function onKey(_character, key) {
    // Node's readline does not consistently apply Ctrl+U when terminal input
    // arrives through a pipe (for example, ConPTY relays and test harnesses).
    // Keep the composer's documented clear-line behavior deterministic.
    if (key?.ctrl && key.name === "u" && reader) {
      reader.line = "";
      reader.cursor = 0;
    }
    if (key?.name === "f2") {
      toolViewOpened = true;
      toolFocus = !toolFocus;
    }
    if (key?.name === "pageup") viewport = Math.min(scrollLimit, viewport + 8);
    if (key?.name === "pagedown") viewport = Math.max(0, viewport - 8);
    requestRender();
  }

  const streamed = new Map();
  const shellJobs = new Map();
  function addHistory(entry) {
    history.push(entry);
    if (history.length > 500) {
      const oldest = history.shift();
      if (oldest.id !== undefined) streamed.delete(oldest.id);
      if (oldest.shell) shellJobs.delete(oldest.jobId);
    }
  }

  output.on("drain", onDrain);
  blocked = output.write(ESC + "?1049h") === false;
  output.on("resize", requestRender);
  requestRender();
  return {
    readOutput,
    clearHistory() {
      history.length = 0;
      streamed.clear();
      shellJobs.clear();
      latestReply = undefined;
      viewport = scrollLimit = 0;
      requestRender();
    },
    attach(input) {
      reader = input;
      process.stdin.on("keypress", onKey);
      requestRender();
    },
    log(speaker, message) {
      addHistory({ speaker, message });
      requestRender();
    },
    streamReply(id, speaker, text) {
      const entry = streamed.get(id);
      if (entry) {
        if (entry.message === text) return;
        latestReply = entry;
        entry.message = text;
        entry.width = undefined;
      } else {
        const fresh = { id, speaker, message: text };
        streamed.set(id, fresh);
        latestReply = fresh;
        addHistory(fresh);
      }
      requestRender();
    },
    shellOutput(speaker, jobId, stream, delta) {
      if (closed || !delta || (stream !== "stdout" && stream !== "stderr")) return;
      let entry = shellJobs.get(jobId);
      if (!entry) {
        entry = { speaker, jobId, shell: [], length: 0 };
        shellJobs.set(jobId, entry);
        addHistory(entry);
      } else if (history.at(-1) !== entry) {
        // Keep the latest shell output in view without resetting scrollback.
        history.splice(history.indexOf(entry), 1);
        history.push(entry);
      }
      appendShellOutput(entry, stream, delta);
      entry.width = undefined;
      requestRender();
    },
    toolResult(speaker, label, text) {
      toolResults.push({ speaker, label, text });
      if (toolResults.length > 100) toolResults.shift();
      requestRender();
    },
    update(activeTools) {
      tools = activeTools;
      if (!toolViewOpened && tools.size) {
        toolViewOpened = true;
        toolFocus = true;
      }
      requestRender();
    },
    setWorkingAgents(names) {
      workingAgents = names;
      requestRender();
    },
    close() {
      if (closed) return;
      closed = true;
      clearImmediate(pendingPaint);
      process.stdin.off("keypress", onKey);
      output.off("resize", requestRender);
      output.off("drain", onDrain);
      output.write(ESC + "?25h" + ESC + "?1049l");
    },
  };
}
