import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp, { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorkingAgentReader, watchWorkingAgents } from "./working-agents.mjs";

const event = (type, text = "") => JSON.stringify({ type, text }) + "\n";

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), "working-agents-"));
  let stop;
  t.after(async () => {
    stop?.();
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  });
  const agents = join(workspace, ".ultraagent", "agents");
  return {
    workspace, agents,
    read: createWorkingAgentReader(workspace),
    watch(interval = 60_000) {
      const changes = [];
      stop = watchWorkingAgents(workspace, names => changes.push(names), interval);
      return { changes, stop, async expect(index, names) {
        await until(() => index in changes, `roster event ${index}: ${JSON.stringify(names)}`);
        assert.deepEqual(changes[index], names);
      } };
    },
    async add(name, activity, { registration = JSON.stringify({ pid: process.pid }) } = {}) {
      const directory = join(agents, name);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "socket.json"), registration);
      const path = join(directory, "activity.ndjson");
      await writeFile(path, activity);
      return { path, directory };
    },
  };
}

test("working agent reader returns sorted live workers despite trailing non-lifecycle records", async t => {
  const { read, add } = await fixture(t);
  assert.deepEqual(await read(), [], "missing runtime directory is empty");
  // Put the working phase more than one scan chunk behind the end of the log.
  await add("zeta", event("working") + event("tool", "x".repeat(20_000)) + '{"type":"idle"');
  await add("alpha", event("idle") + event("working"));
  await add("idle-agent", event("working") + event("idle") + event("tool"));
  await add("failed-agent", event("working") + event("error"));
  await add("invalid-pid", event("working"), { registration: '{"pid":0}' });
  await add("bad-registration", event("working"), { registration: "not JSON" });
  assert.deepEqual(await read(), ["alpha", "zeta"]);
});

test("the same reader refreshes after lifecycle changes and removed agents", async t => {
  const { read, add } = await fixture(t);
  const alpha = await add("alpha", event("working"));
  const beta = await add("beta", event("working"));
  assert.deepEqual(await read(), ["alpha", "beta"]);
  assert.deepEqual(await read(), ["alpha", "beta"], "unchanged files keep their phases");

  await appendFile(alpha.path, event("idle"));
  assert.deepEqual(await read(), ["beta"]);
  await appendFile(alpha.path, event("working"));
  await rm(beta.directory, { recursive: true });
  assert.deepEqual(await read(), ["alpha"]);
  await appendFile(alpha.path, event("error"));
  assert.deepEqual(await read(), []);
});

test("working agent reader rechecks cached workers for process liveness", async t => {
  const { read, add } = await fixture(t);
  const stoppedPid = 12345;
  const restrictedPid = 12346;
  const probes = [];
  let stopped = false;
  t.mock.method(process, "kill", (pid, signal) => {
    probes.push({ pid, signal });
    const code = pid === restrictedPid ? "EPERM" : pid === stoppedPid && stopped ? "ESRCH" : "";
    if (code) throw Object.assign(new Error(code), { code });
    return true;
  });
  await add("stopping", event("working"), { registration: JSON.stringify({ pid: stoppedPid }) });
  await add("restricted", event("working"), { registration: JSON.stringify({ pid: restrictedPid }) });
  assert.deepEqual(await read(), ["restricted", "stopping"]);

  // The dead worker leaves its registration and activity log unchanged.
  stopped = true;
  probes.length = 0;
  assert.deepEqual(await read(), ["restricted"]);
  assert.deepEqual(probes.sort((a, b) => a.pid - b.pid), [
    { pid: stoppedPid, signal: 0 },
    { pid: restrictedPid, signal: 0 },
  ]);
});

async function until(predicate, description) {
  const deadline = Date.now() + 4_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(5);
  }
}

function mockBuiltin(t, module, name, replacement) {
  const mock = t.mock.method(module, name, replacement);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

function mockWatches(t, available = () => true) {
  const watches = new Map();
  mockBuiltin(t, fs, "watch", (path, options, notify) => {
    assert.equal(options.persistent, false);
    if (!available()) throw new Error("watch unavailable");
    const watcher = new EventEmitter();
    watcher.notify = notify;
    watcher.close = () => {
      assert.equal(watches.get(path), watcher);
      watches.delete(path);
      watcher.emit("close");
    };
    watches.set(path, watcher);
    return watcher;
  });
  return watches;
}

test("native watches handle a missing runtime, lifecycle updates and directory recreation", async t => {
  const { workspace, agents, add, watch } = await fixture(t);
  const nativeWatch = fs.watch;
  let watchingRoot = false;
  mockBuiltin(t, fs, "watch", (path, ...args) => {
    const watcher = nativeWatch(path, ...args);
    if (path === workspace) watchingRoot = true;
    return watcher;
  });
  // No fallback tick can produce these events.
  const roster = watch();
  await until(() => watchingRoot, "workspace watch");
  const alpha = await add("Alpha", event("working"));
  await roster.expect(0, ["Alpha"]);

  await appendFile(alpha.path, event("idle"));
  await roster.expect(1, []);
  const replacement = join(alpha.directory, ".new-activity");
  await writeFile(replacement, event("working"));
  await rename(replacement, alpha.path);
  await roster.expect(2, ["Alpha"]);

  await rm(dirname(agents), { recursive: true, maxRetries: 5 });
  await roster.expect(3, []);
  const beta = await add("beta", event("working"));
  await roster.expect(4, ["beta"]);
  await appendFile(beta.path, event("idle"));
  await roster.expect(5, []);
});

test("fallback reconciles unsupported watches, watcher errors, missed events and silent PID death", async t => {
  const { add, watch } = await fixture(t);
  let available = false, alive = true;
  const watches = mockWatches(t, () => available);
  const pid = 12345;
  t.mock.method(process, "kill", (target, signal) => {
    assert.equal(target, pid);
    assert.equal(signal, 0);
    if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return true;
  });
  const roster = watch(25);
  const alpha = await add("alpha", event("working"), { registration: JSON.stringify({ pid }) });
  await roster.expect(0, ["alpha"]);
  assert.equal(watches.size, 0);

  await appendFile(alpha.path, event("idle"));
  await roster.expect(1, []);
  available = true;
  await until(() => watches.has(alpha.directory), "fallback to rearm watches");
  const lost = watches.get(alpha.directory);
  lost.emit("error", new Error("watch lost"));
  await until(() => watches.has(alpha.directory), "errored watcher to rearm");
  assert.notEqual(watches.get(alpha.directory), lost);

  // Fake watches emit no events here: both changes must come from reconciliation.
  await appendFile(alpha.path, event("working"));
  await roster.expect(2, ["alpha"]);
  alive = false;
  await roster.expect(3, []);
  roster.stop();
  assert.equal(watches.size, 0);
});

test("watch bursts queue one trailing read and stop suppresses in-flight results", async t => {
  const { add, watch } = await fixture(t);
  const alpha = await add("alpha", event("working"));
  const registration = join(alpha.directory, "socket.json");
  const watches = mockWatches(t);
  const readFile = fsp.readFile;
  let reads = 0, gate;
  mockBuiltin(t, fsp, "readFile", async (path, ...args) => {
    if (path !== registration) return readFile(path, ...args);
    const result = await readFile(path, ...args);
    const wait = gate;
    gate = undefined;
    ++reads;
    if (wait) await wait;
    return result;
  });
  const roster = watch();
  await roster.expect(0, ["alpha"]);
  const agent = watches.get(alpha.directory);

  const blocked = Promise.withResolvers();
  gate = blocked.promise;
  for (let i = 0; i < 20; ++i) agent.notify("change", "activity.ndjson");
  try {
    await until(() => reads === 2, "blocked refresh");
    await writeFile(registration, '{"pid":0}');
    for (let i = 0; i < 20; ++i) agent.notify("rename", null);
    await delay(20);
    assert.equal(reads, 2, "no overlapping refresh");
  } finally {
    blocked.resolve();
  }
  await roster.expect(1, []);
  assert.equal(reads, 3, "one trailing refresh observed the new registration");

  await writeFile(registration, JSON.stringify({ pid: process.pid }));
  const stopping = Promise.withResolvers();
  gate = stopping.promise;
  agent.notify("change", "socket.json");
  try {
    await until(() => reads === 4, "refresh before stop");
    agent.notify("change", "socket.json");
    roster.stop();
    assert.equal(watches.size, 0);
  } finally {
    stopping.resolve();
  }
  await delay(20);
  assert.equal(reads, 4, "no queued refresh after stop");
  assert.deepEqual(roster.changes, [["alpha"], []]);
});
