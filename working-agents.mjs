import { watch } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { registrationLeaseIsCurrent } from "./live-registration.mjs";

const rosterName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const phases = new Set(["working", "idle", "error"]);

async function latestPhase(path, size) {
  const file = await open(path, "r");
  try {
    // Scan backward: tool events can outnumber the lifecycle events by a lot.
    let suffix = Buffer.alloc(0);
    for (let end = size; end > 0;) {
      const start = Math.max(0, end - 8192);
      const chunk = Buffer.allocUnsafe(end - start);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, start);
      const data = Buffer.concat([chunk.subarray(0, bytesRead), suffix]);
      let right = data.length;
      while (right > 0) {
        const left = data.lastIndexOf(10, right - 1);
        if (left < 0 && start > 0) break;
        try {
          const { type } = JSON.parse(data.subarray(left + 1, right).toString("utf8"));
          if (phases.has(type)) return type;
        } catch { /* An incomplete or malformed record is not a transition. */ }
        right = left;
      }
      suffix = data.subarray(0, right);
      end = start;
    }
  } finally {
    await file.close();
  }
}

export function createWorkingAgentReader(workspace) {
  const directory = resolve(workspace, ".ultraagent", "agents");
  const cache = new Map();
  return async function readWorkingAgents() {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const names = entries.filter(entry => entry.isDirectory() && rosterName.test(entry.name))
      .map(entry => entry.name).sort();
    const present = new Set(names);
    for (const name of cache.keys()) if (!present.has(name)) cache.delete(name);
    const working = [];
    // Bound parallel filesystem requests even in a large room.
    for (let i = 0; i < names.length; i += 16) {
      const batch = await Promise.all(names.slice(i, i + 16).map(async name => {
        try {
          const agent = resolve(directory, name);
          const registrationPath = resolve(agent, "socket.json");
          const registration = JSON.parse(await readFile(registrationPath, "utf8"));
          const { pid } = registration;
          if (!Number.isSafeInteger(pid) || pid < 1) return;
          if (registration.leaseVersion !== undefined) {
            const { mtimeMs } = await stat(registrationPath);
            if (!registrationLeaseIsCurrent(registration, mtimeMs)) return;
          }
          try { process.kill(pid, 0); }
          catch (error) { if (error.code !== "EPERM") return; }
          const path = resolve(agent, "activity.ndjson");
          const { ino, size, mtimeMs, ctimeMs } = await stat(path);
          const version = `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
          let state = cache.get(name);
          if (state?.version !== version) {
            state = { version, phase: await latestPhase(path, size) };
            cache.set(name, state);
          }
          if (state.phase === "working") return name;
        } catch { return; }
      }));
      working.push(...batch.filter(Boolean));
    }
    return working;
  };
}

export function watchWorkingAgents(workspace, onChange, interval = 5_000) {
  const root = resolve(workspace);
  const runtime = resolve(root, ".ultraagent");
  const directory = resolve(runtime, "agents");
  const read = createWorkingAgentReader(root);
  const watchers = new Map();
  let previous = "", closed = false, pending = false, topology = false;
  let reading = false, immediate;

  function request(reconcile = false) {
    if (closed) return;
    pending = true;
    topology ||= reconcile;
    if (!reading && immediate === undefined) immediate = setImmediate(refresh);
  }

  function drop(path, record) {
    if (watchers.get(path) !== record) return;
    watchers.delete(path);
    record.watcher.close();
  }

  async function watchDirectory(path, desired) {
    const info = await stat(path, { bigint: true }).catch(() => null);
    if (closed || !info?.isDirectory()) return false;
    desired.add(path);
    const identity = `${info.dev}:${info.ino}`;
    const existing = watchers.get(path);
    if (existing?.identity === identity) return true;
    if (existing) drop(path, existing);
    const record = { identity, watcher: undefined };
    try {
      record.watcher = watch(path, { persistent: false }, (type, filename) => {
        if (watchers.get(path) !== record) return;
        // Missing filenames are allowed. Treat them as possible topology changes.
        const name = process.platform === "win32" ? filename?.toLowerCase() : filename;
        if (!name) request(true);
        else if (path === root) {
          if (name === ".ultraagent") request(true);
        } else if (path === runtime) {
          if (name === "agents") request(true);
        } else if (path === directory) {
          if (rosterName.test(name)) request(true);
        } else if (name === "socket.json" || name === "activity.ndjson") {
          request();
        } else if (type === "rename") {
          // A watcher can report its own directory being renamed.
          request(true);
        }
      });
    } catch {
      // Unsupported or temporarily unavailable; the fallback retries.
      return true;
    }
    watchers.set(path, record);
    // Do not retry immediately: persistent asynchronous errors could cause a spin.
    record.watcher.on("error", () => drop(path, record));
    record.watcher.on("close", () => {
      if (watchers.get(path) === record) watchers.delete(path);
    });
    return true;
  }

  async function reconcileWatchers() {
    // Directory watches cover file replacement and work without recursive watch.
    // Install each ancestor first so changes during discovery queue another pass.
    const desired = new Set();
    if (await watchDirectory(root, desired) &&
        await watchDirectory(runtime, desired) &&
        await watchDirectory(directory, desired)) {
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      const agents = entries.filter(entry => entry.isDirectory() && rosterName.test(entry.name));
      for (let i = 0; !closed && i < agents.length; i += 16) {
        await Promise.all(agents.slice(i, i + 16).map(({ name }) =>
          watchDirectory(resolve(directory, name), desired)));
      }
    }
    // Identity checks also detach watches from directories replaced without an event.
    for (const [path, record] of watchers) if (!desired.has(path)) drop(path, record);
  }

  async function refresh() {
    immediate = undefined;
    reading = true;
    pending = false;
    const reconcile = topology;
    topology = false;
    try {
      if (reconcile) await reconcileWatchers();
      if (closed) return;
      const names = await read();
      if (closed) return;
      const key = names.join(",");
      if (previous !== key) {
        previous = key;
        onChange(names);
      }
    } finally {
      reading = false;
      if (pending) request();
    }
  }

  // Filesystem notifications do not cover PID death and can be lost or unsupported.
  const fallback = setInterval(() => request(true), interval).unref();
  request(true);
  return () => {
    closed = true;
    clearImmediate(immediate);
    clearInterval(fallback);
    for (const [path, record] of watchers) drop(path, record);
  };
}
