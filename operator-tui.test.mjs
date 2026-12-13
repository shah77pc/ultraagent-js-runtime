import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { Writable } from "node:stream";
import { setImmediate as nextPaint } from "node:timers/promises";
import test from "node:test";
import { createOperatorTui } from "./operator-tui.mjs";

function screen(t, { columns = 80, rows = 24 } = {}) {
  const output = Object.assign(new EventEmitter(), { columns, rows });
  const frame = [];
  output.write = chunk => {
    if (chunk.includes("\x1b[2J")) frame.length = 0;
    for (const [, row, text] of chunk.matchAll(/\x1b\[(\d+);1H\x1b\[2K([^]*?)(?=\x1b\[\d+;\d+H)/g)) {
      frame[Number(row) - 1] = text.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
    }
    return true;
  };
  const tui = createOperatorTui(output, "test-model");
  t.after(() => tui.close());
  return { tui, rendered: () => frame.join("\n") };
}

test("operator TUI shows live tool calls from two agents in the same frame", async t => {
  const { tui, rendered } = screen(t, { columns: 120 });
  const alpha = { from: "Alpha", label: "Read", id: "read-a", text: "alpha input" };
  const beta = { from: "Beta", label: "Write", id: "write-b", text: "beta input" };
  tui.update(new Map([[alpha.id, alpha], [beta.id, beta]]));
  await nextPaint();
  const concurrent = rendered();
  assert.match(concurrent, /2 active tool calls/);
  assert.match(concurrent, /Alpha · Read · read-a.*alpha input/);
  assert.match(concurrent, /Beta · Write · write-b.*beta input/);

  tui.update(new Map([[beta.id, beta]]));
  await nextPaint();
  const remaining = rendered();
  assert.match(remaining, /1 active tool call\b/);
  assert.doesNotMatch(remaining, /Alpha · Read · read-a/);
  assert.match(remaining, /Beta · Write · write-b.*beta input/);
});

test("operator TUI shows simultaneous working agents before any tool calls", async t => {
  const { tui, rendered } = screen(t, { columns: 120 });
  tui.setWorkingAgents(["worker-alpha", "worker-beta"]);
  await nextPaint();
  const concurrent = rendered();
  const rosterHeader = concurrent.split("\n").find(line => line.includes("WORKING AGENTS")) ?? "";
  assert.match(rosterHeader, /WORKING AGENTS \(2\)/);
  assert.doesNotMatch(rosterHeader, /active tool calls/);
  assert.match(concurrent, /worker-alpha/);
  assert.match(concurrent, /worker-beta/);
  assert.match(concurrent, /0 active tool calls/);

  tui.setWorkingAgents(["worker-beta"]);
  await nextPaint();
  const remaining = rendered();
  assert.doesNotMatch(remaining, /worker-alpha/);
  assert.match(remaining, /WORKING AGENTS \(1\)/);
  assert.match(remaining, /worker-beta/);

  tui.setWorkingAgents([]);
  await nextPaint();
  assert.doesNotMatch(rendered(), /WORKING AGENTS|worker-(?:alpha|beta)/);
});

test("shell output updates one job entry, preserving the order of interleaved streams", async t => {
  const { tui, rendered } = screen(t);
  tui.shellOutput("Worker", "one", "stdout", "start ");
  await nextPaint();
  assert.match(rendered(), /\[stdout\] start/);

  tui.shellOutput("Worker", "one", "stdout", "here\r");
  tui.shellOutput("Worker", "one", "stdout", "\nnext\r\n");
  tui.shellOutput("Worker", "one", "stderr", "warning");
  tui.shellOutput("Worker", "one", "stdout", "finished");
  await nextPaint();
  const frame = rendered();
  assert.equal(frame.match(/Shell job one/g)?.length, 1);
  assert.match(frame, /\[stdout\] start here\n\s*\[stdout\] next\n\s*\[stderr\] warning\n\s*\[stdout\] finished/);
});

test("a shell update brings its job back to the activity tail in compact view", async t => {
  const { tui, rendered } = screen(t, { rows: 7 });
  tui.shellOutput("Worker", "first", "stdout", "hello");
  tui.shellOutput("Worker", "second", "stderr", "from second");
  await nextPaint();
  assert.match(rendered(), /Shell job second/);
  tui.log("Operator", "sent another task");
  await nextPaint();
  assert.match(rendered(), /another task/);
  tui.shellOutput("Worker", "first", "stdout", " again");
  await nextPaint();
  assert.match(rendered(), /Shell job first\n\s*\[stdout\] hello again/);
  assert.doesNotMatch(rendered(), /Shell job second/);
});

test("shell replaces oversized output with a bounded tail and evicts old job state", async t => {
  const { tui, rendered } = screen(t, { columns: 200, rows: 100 });
  tui.shellOutput("Worker", "old", "stdout", "discard this" + "x".repeat(100_000) + "keep this");
  await nextPaint();
  assert.match(rendered(), /earlier output omitted/);
  assert.match(rendered(), /keep this/);
  assert.doesNotMatch(rendered(), /discard this/);

  for (let i = 0; i < 500; i++) tui.log("Operator", `message ${i}`);
  tui.shellOutput("Worker", "old", "stderr", "fresh");
  await nextPaint();
  assert.match(rendered(), /Shell job old +│[^\n]*\n\s*\[stderr\] fresh/);
  assert.doesNotMatch(rendered(), /keep this|earlier output omitted/);
});

test("shell bounds alternating stream runs and sanitizes terminal escapes", async t => {
  const { tui, rendered } = screen(t, { columns: 80, rows: 180 });
  for (let i = 0; i < 140; i++) {
    tui.shellOutput("Worker", "alternating", i % 2 ? "stderr" : "stdout", `item ${i}`);
  }
  tui.shellOutput("Worker", "alternating", "stderr", "\x1b[2J");
  await nextPaint();
  const frame = rendered();
  assert.match(frame, /earlier output omitted/);
  assert.equal(frame.match(/\[(?:stdout|stderr)\]/g)?.length, 128);
  assert.doesNotMatch(frame, /item 11\b/);
  assert.match(frame, /\[stdout\] item 12\b/);
  assert.match(frame, /\[stderr\] item 139 \[2J/);
});

test("reply paints coalesce across writable backpressure and resume on drain", async t => {
  const writes = [];
  let hold = false, release;
  const output = Object.assign(new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, done) {
      writes.push(chunk.toString());
      if (hold) release = done;
      else done();
    },
  }), { columns: 100, rows: 24 });
  const tui = createOperatorTui(output, "test-model");
  t.after(() => {
    hold = false;
    release?.();
    tui.close();
    output.end();
  });
  await nextPaint();
  assert.match(writes.join(""), /LIVE TOOL CALLS/);

  hold = true;
  tui.streamReply("same-job", "Worker", "reply-start");
  await nextPaint();
  assert.ok(release, "Expected an in-flight write");
  assert.equal(output.writableNeedDrain, true);
  assert.match(writes.at(-1), /reply-start/);
  const beforeDrain = writes.length;
  for (let i = 0; i < 1_000; i++) {
    tui.streamReply("same-job", "Worker", `reply-start update-${i}`);
    if (i === 499) await nextPaint();
  }
  await nextPaint();
  assert.equal(writes.length, beforeDrain);

  hold = false;
  const drained = once(output, "drain");
  const finishWrite = release;
  release = undefined;
  finishWrite();
  await drained;
  await nextPaint();
  assert.equal(writes.length, beforeDrain + 1);
  assert.match(writes.at(-1), /reply-start update-999\b/);
  assert.deepEqual(writes.flatMap(write => write.match(/update-\d+/g) ?? []), ["update-999"]);
});

test("live calls use full-width rows and F2 returns to dashboard", async t => {
  const { tui, rendered } = screen(t, { columns: 100, rows: 16 });
  tui.attach({ line: "draft stays here", cursor: 5 });
  tui.log("Operator", "dashboard history");
  const text = Array.from({ length: 10 }, (_, index) =>
    "argument row " + index + " " + "x".repeat(55) + " RIGHT EDGE").join("\n");
  tui.update(new Map([["test", { from: "Worker", label: "Read", id: "test", text, running: true }]]));
  await nextPaint();
  const expanded = rendered();
  assert.match(expanded, /LIVE TOOL CALLS/);
  assert.match(expanded, /Running/);
  assert.doesNotMatch(expanded, /dashboard history|ACTIVITY/);
  assert.equal(expanded.match(/RIGHT EDGE/g)?.length, 10);
  assert.match(expanded, /draft stays here/);

  process.stdin.emit("keypress", "", { name: "f2" });
  await nextPaint();
  assert.match(rendered(), /ACTIVITY/);
  assert.match(rendered(), /dashboard history/);
  process.stdin.emit("keypress", "", { name: "f2" });
  await nextPaint();
  assert.doesNotMatch(rendered(), /ACTIVITY/);

  tui.toolResult("Worker", "Read result", "first output");
  tui.update(new Map());
  await nextPaint();
  assert.match(rendered(), /LIVE TOOL CALLS/);
  assert.match(rendered(), /first output/);
  assert.match(rendered(), /LATEST ACTIVITY/);
  assert.doesNotMatch(rendered(), /\| F2 tools/);

  const next = new Map([["next", { from: "Worker", label: "Write", id: "next", text: "next input" }]]);
  tui.update(next);
  await nextPaint();
  assert.match(rendered(), /next input/);
  process.stdin.emit("keypress", "", { name: "f2" });
  await nextPaint();
  assert.match(rendered(), /ACTIVITY/);
  tui.update(new Map());
  await nextPaint();
  tui.update(next);
  await nextPaint();
  assert.match(rendered(), /dashboard history/);
  assert.doesNotMatch(rendered(), /F2 dashboard/);
});


test("full-screen tool activity keeps the latest result and worker reply visible", async t => {
  const { tui, rendered } = screen(t, { columns: 100, rows: 16 });
  tui.update(new Map([["long", {
    from: "Worker", label: "Read", id: "long", text: "argument ".repeat(160),
  }]]));
  tui.toolResult("Worker", "previous result", "Exit code: 0");
  tui.streamReply("reply", "Other worker", "The check completed.");
  tui.log("Operator", "later unrelated activity");
  await nextPaint();
  assert.match(rendered(), /LIVE TOOL CALLS/);
  assert.match(rendered(), /Exit code: 0/);
  assert.match(rendered(), /The check completed/);
});

