import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const cli = fileURLToPath(new URL("./ultraagent.mjs", import.meta.url));
const mailboxDirs = ["inbox", "tool-events", "tool-progress"];

// Keep the production CLI and native watchers running, but step the fallback
// interval explicitly. The probe can also drop notification delivery or replay a
// burst to exercise cases whose timing otherwise depends on OS fs.watch batching.
const preload = String.raw`
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { basename, dirname, resolve } = require("node:path");
const operator = resolve(process.cwd(), ".ultraagent", "agents", "_operator");
const nativeWatch = fs.watch;
const readdir = fs.readdirSync;
const readFile = fs.readFileSync;
const interval = global.setInterval;
const watchers = new Map();
const intervals = new Map();
let muted = false;
let scans = 0;
fs.watch = function(path, ...args) {
  const callback = args.pop();
  const name = basename(path);
  const watcher = nativeWatch.call(this, path, ...args, function(event, filename) {
    if (!muted) callback.call(this, event, filename);
  });
  watchers.set(name, { watcher, callback });
  return watcher;
};
fs.readdirSync = function(path, ...args) {
  if (path === resolve(operator, "inbox")) scans++;
  return readdir.call(this, path, ...args);
};
fs.readFileSync = function(path, ...args) {
  const result = readFile.call(this, path, ...args);
  if (typeof path === "string" && dirname(path) === resolve(operator, "tool-progress")) {
    process.send({ progress: basename(path) });
  }
  return result;
};
global.setInterval = function(callback, ms, ...args) {
  if (ms !== 500 && ms !== 2000) return interval(callback, ms, ...args);
  intervals.set(ms, () => callback(...args));
  return interval(() => {}, ms).unref();
};
syncBuiltinESMExports();
process.on("message", ({ type, request, events }) => {
  if (type === "mute") muted = true;
  if (type === "poll") intervals.get(500)?.();
  if (type === "burst") {
    for (const [directory, event, filename] of events) {
      const { watcher, callback } = watchers.get(directory);
      callback.call(watcher, event, filename);
    }
  }
  // Report after any same-turn watcher drain scheduled with setImmediate.
  setImmediate(() => process.send({ request, scans, watches: [...watchers.keys()].sort(), intervals: [...intervals.keys()] }));
});
process.channel.unref();
if (process.env.ULTRAAGENT_PLAIN === "0") {
  Object.assign(process.stdin, { isTTY: true, setRawMode(value) { this.isRaw = value; return this; } });
  Object.assign(process.stdout, { isTTY: true, columns: 120, rows: 30 });
}
`;

function fixture(t, persistent = false, terminal = false) {
  const workspace = mkdtempSync(join(tmpdir(), "ultraagent-operator-mailbox-"));
  const crew = join(workspace, ".ultraagent", "agents");
  const operator = join(crew, "_operator");
  const name = persistent ? "mailbox-test-worker" : "mailbox-test-operator";
  const worker = join(crew, name);
  const config = join(workspace, "config.json");
  const probe = join(workspace, "probe.cjs");
  const socketFile = join(persistent ? worker : operator, "socket.json");
  const state = { stdout: "", stderr: "", responses: new Map(), progress: new Set() };
  let child, closed;
  t.after(async () => {
    try {
      if (child && !state.exit) child.kill();
      if (closed) await closed;
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  if (persistent) mkdirSync(join(worker, "inbox"), { recursive: true });
  writeFileSync(config, JSON.stringify({ name, workDir: workspace, persistent, caveman: false }));
  writeFileSync(probe, preload);

  const start = () => {
    child = spawn(process.execPath, ["--require", probe, cli, "--config", config], {
      cwd: workspace, windowsHide: true, stdio: ["pipe", "pipe", "pipe", "ipc"],
      env: { ...process.env, ULTRAAGENT_PLAIN: terminal ? "0" : "1" },
    });
    child.stdout.setEncoding("utf8").on("data", data => { state.stdout += data; });
    child.stderr.setEncoding("utf8").on("data", data => { state.stderr += data; });
    child.on("error", error => { state.error = error; });
    child.on("message", message => {
      if (message.progress) state.progress.add(message.progress);
      if (message.request) state.responses.set(message.request, message);
    });
    closed = new Promise(resolve => child.once("close", (code, signal) => {
      state.exit = { code, signal };
      resolve(state.exit);
    }));
    return text => child.stdin.write(text);
  };

  async function waitFor(description, predicate) {
    const deadline = Date.now() + 4_000;
    do {
      if (state.error) throw state.error;
      const value = predicate();
      if (value) return value;
      if (state.exit) break;
      await delay(10);
    } while (Date.now() < deadline);
    assert.fail(`Missing ${description}; exit=${JSON.stringify(state.exit)}\n${state.stdout}\n${state.stderr}`);
  }

  let nextRequest = 0;
  async function control(type, events) {
    const request = ++nextRequest;
    child.send({ type, events, request });
    return waitFor(`probe reply to ${type}`, () => state.responses.get(request));
  }

  const ready = async () => {
    await waitFor("local WebSocket registration", () => existsSync(socketFile));
    return JSON.parse(readFileSync(socketFile, "utf8"));
  };
  const stop = async () => {
    child.stdin.end("/exit\n");
    assert.deepEqual(await closed, { code: 0, signal: null }, state.stderr);
  };
  return { start, ready, stop, waitFor, control, crew, operator, state };
}

test("room broadcasts reach online workers without filling offline inboxes", async t => {
  const f = fixture(t);
  const send = f.start();
  await f.ready();
  for (const name of ["online", "offline", "stopping"]) {
    const worker = join(f.crew, name);
    mkdirSync(worker);
    writeFileSync(join(worker, "config.json"), JSON.stringify({ persistent: true }));
    if (name !== "offline") {
      writeFileSync(join(worker, "socket.json"), JSON.stringify({ pid: process.pid }));
      if (name === "online") mkdirSync(join(worker, "inbox"));
    }
    if (name === "stopping") writeFileSync(join(worker, "stop"), "");
  }
  send("/all Say hi\n");
  await f.waitFor("broadcast confirmation", () => f.state.stdout.includes("Sent directly to 1 agents: online."));
  send("/discuss Greetings\n");
  await f.waitFor("second online delivery", () => {
    const room = readFileSync(join(f.crew, "..", "room.ndjson"), "utf8");
    return room.includes('"text":"Greetings","messageKind":"room_discussion"');
  });
  assert.ok(existsSync(join(f.crew, "online", "inbox")));
  assert.ok(!existsSync(join(f.crew, "offline", "inbox")));
  assert.ok(!existsSync(join(f.crew, "stopping", "inbox")));
  rmSync(join(f.crew, "online", "socket.json"));
  send("/all Say hi again\n");
  await f.waitFor("empty broadcast notice", () => f.state.stdout.includes("No online agents."));
  await f.stop();
});

function inbox(id, text) {
  return { id, from: "mailbox-test-peer", kind: "reply", text };
}

function result(id, output) {
  return { id, eventId: id, from: "mailbox-test-peer", kind: "tool_result", tool: "test_tool", output };
}

function stage(operator, directory, frame) {
  const target = join(operator, directory, `${frame.id}.json`);
  const temp = `${target}.tmp`;
  writeFileSync(temp, JSON.stringify(frame));
  return { target, commit: () => renameSync(temp, target) };
}

test("operator wakes on disk-only mailbox renames and preserves WebSocket dedup and order", { timeout: 20_000 }, async t => {
  const { start, ready, stop, waitFor, control, operator, state } = fixture(t);
  mkdirSync(join(operator, "inbox"), { recursive: true });
  stage(operator, "inbox", inbox("1-a", "startup-mail-marker")).commit();
  start();
  const { port, key } = await ready();
  const setup = await control("status");
  assert.deepEqual(setup.intervals, [500], "operator fallback interval must remain registered");
  assert.deepEqual(setup.watches, mailboxDirs);
  await waitFor("startup mailbox scan without an interval tick", () => state.stdout.includes("startup-mail-marker"));

  const first = stage(operator, "inbox", inbox("2-a", "disk-inbox-marker"));
  const diskFrame = result("3-a", "disk-tool-marker");
  const tool = stage(operator, "tool-events", diskFrame);
  // A live PID keeps the snapshot on disk. The probe observes the read because
  // tool argument progress is not printed on non-TTY stdout.
  const progress = stage(operator, "tool-progress", {
    id: "4-a", kind: "tool_args_snapshot", from: "mailbox-test-peer", tool: "test_tool",
    delta: "snapshot", offset: 8, pid: process.pid,
  });
  first.commit();
  await waitFor("disk-only inbox delivery", () => state.stdout.includes("disk-inbox-marker"));
  tool.commit();
  await waitFor("disk-only tool result delivery", () => state.stdout.includes("disk-tool-marker") && !existsSync(tool.target));
  progress.commit();
  await waitFor("disk-only progress snapshot read", () => state.progress.has("4-a.json"));
  assert.ok(existsSync(progress.target), "running process's snapshot stays available");

  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  t.after(() => socket.terminate());
  await once(socket, "open");
  const send = frame => socket.send(JSON.stringify({ ...frame, key }));
  const wireFrame = result("5-a", "wire-tool-first-marker");
  send(wireFrame);
  send(diskFrame); // Disk wins this eventId race.
  send(result("6-a", "wire-tool-second-marker"));
  await waitFor("ordered live tool results", () => state.stdout.includes("wire-tool-second-marker"));
  const wire = stage(operator, "tool-events", wireFrame);
  wire.commit(); // WebSocket wins this eventId race.
  await waitFor("disk twin of live result drained", () => !existsSync(wire.target));
  socket.terminate();
  await stop(); // Wait for stdout to close before counting duplicate output.
  const output = state.stdout;
  for (const marker of ["disk-tool-marker", "wire-tool-first-marker", "wire-tool-second-marker"]) {
    assert.equal(output.split(marker).length - 1, 1, `${marker} displayed more or less than once`);
  }
  assert.ok(output.indexOf("wire-tool-first-marker") < output.indexOf("wire-tool-second-marker"));
});

test("operator coalesces final-name notifications and still polls after a missed wakeup", { timeout: 15_000 }, async t => {
  const { start, ready, stop, waitFor, control, operator, state } = fixture(t);
  start();
  await ready();
  const before = await control("mute");
  const pending = stage(operator, "inbox", inbox("7-a", "coalesced-inbox-marker"));
  const temporary = await control("burst", mailboxDirs.flatMap(directory => [
    [directory, "rename", "ignored.json.tmp"], [directory, "change", "ignored.tmp"],
  ]));
  assert.equal(temporary.scans, before.scans, "temporary names must not trigger a drain");

  pending.commit();
  const burst = await control("burst", Array.from({ length: 12 }, (_, i) => [
    mailboxDirs[i % mailboxDirs.length], "rename", "7-a.json",
  ]));
  assert.equal(burst.scans, before.scans + 1, "a notification burst should share one drain");
  await waitFor("coalesced inbox delivery", () => state.stdout.includes("coalesced-inbox-marker"));

  const fallback = stage(operator, "inbox", inbox("8-a", "poll-fallback-marker"));
  fallback.commit();
  assert.equal((await control("status")).scans, before.scans + 1);
  assert.ok(existsSync(fallback.target), "no notification or poll tick has drained the file");
  await control("poll");
  await waitFor("manual interval tick to drain missed notification", () => state.stdout.includes("poll-fallback-marker"));
  assert.equal(existsSync(fallback.target), false);
  await stop();
});

test("persistent worker retains its own interval without operator mailbox watchers", { timeout: 10_000 }, async t => {
  const { start, ready, control } = fixture(t, true);
  start();
  await ready();
  const probe = await control("status");
  assert.deepEqual(probe.intervals, [2000]);
  assert.deepEqual(probe.watches, []);
});

test("operator displays independent worker streams while editing a draft", { timeout: 15_000 }, async t => {
  const { start, ready, stop, waitFor, state } = fixture(t, false, true);
  const type = start();
  const { port, key } = await ready();
  const sockets = await Promise.all(["worker-alpha", "worker-beta"].map(async (from, index) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, { handshakeTimeout: 4_000 });
    t.after(() => socket.terminate());
    await once(socket, "open");
    return text => socket.send(JSON.stringify({ kind: "reply_delta", id: `1-${index}`, from, text, key }));
  }));
  const [alpha, beta] = sockets;

  function screen() {
    const rows = [];
    for (const [, row, text] of state.stdout.matchAll(/\x1b\[(\d+);1H\x1b\[2K([^]*?)(?=\x1b\[\d+;\d+H)/g)) {
      rows[Number(row) - 1] = text.replace(/\x1b\[[0-9;]*m/g, "");
    }
    return rows.join("\n");
  }

  alpha("alpha-stream");
  await waitFor("unfinished Alpha reply", () => /worker-alpha\s+alpha-stream/.test(screen()));
  type("draft-proof");
  await waitFor("draft before either reply ends", () => screen().includes("draft-proof"));
  beta("beta-stream");
  alpha("-continued");
  await waitFor("both unfinished replies with the draft", () => {
    const frame = screen();
    return /worker-alpha\s+alpha-stream-continued/.test(frame) &&
      /worker-beta\s+beta-stream/.test(frame) && frame.includes("draft-proof");
  });
  type("\x15updated-draft");
  await waitFor("draft edited while both streams stay open", () => {
    const frame = screen();
    return frame.includes("updated-draft") && !frame.includes("draft-proof");
  });
  type("\x15");
  await stop();
});
