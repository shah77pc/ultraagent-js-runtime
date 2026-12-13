import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const cli = fileURLToPath(new URL("./ultraagent.mjs", import.meta.url));

test("detached shell job streams stdout and stderr before publishing its persisted result", { timeout: 20_000 }, async t => {
  const workspace = mkdtempSync(join(tmpdir(), "ultraagent-shell-stream-"));
  const operator = join(workspace, "_operator");
  const gate = join(workspace, "release");
  const result = join(workspace, "result.txt");
  const spec = join(workspace, "job.json");
  const operatorSocket = join(operator, "socket.json");
  const key = randomUUID();
  const jobId = randomUUID();
  const owner = "stream-test-agent";
  const stdout = "live-stdout-marker";
  const stderr = "live-stderr-marker";
  const tail = "post-release-stdout-marker";
  const frames = [];
  const senders = new Set();
  let child, closed, exit, spawnError, wireError, diagnostics = "";
  mkdirSync(operator);

  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    try {
      if (child) {
        writeFileSync(gate, "");
        const kill = setTimeout(() => child.kill(), 2_000);
        try { await closed; } finally { clearTimeout(kill); }
      }
    } finally {
      for (const socket of server.clients) socket.terminate();
      await new Promise(resolve => server.close(resolve));
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  server.on("connection", socket => {
    socket.on("error", error => { wireError = error; });
    socket.on("message", raw => {
      senders.add(socket);
      try { frames.push(JSON.parse(raw.toString())); }
      catch (error) { wireError = error; }
    });
  });
  await once(server, "listening");
  writeFileSync(operatorSocket, JSON.stringify({ port: server.address().port, key }));

  // Gate completion on the test, not a fixed sleep or machine timing.
  writeFileSync(spec, JSON.stringify({
    id: jobId, owner, result, operatorSocket, cwd: workspace,
    executable: process.execPath,
    args: ["-e", `
      const { existsSync } = require("node:fs");
      console.log(${JSON.stringify(stdout)});
      console.error(${JSON.stringify(stderr)});
      const poll = setInterval(() => {
        if (!existsSync(process.argv[1])) return;
        clearInterval(poll);
        clearTimeout(expire);
        console.log(${JSON.stringify(tail)});
        process.exitCode = 7;
      }, 20);
      const expire = setTimeout(() => process.exit(91), 15_000);
    `, gate],
  }));
  child = spawn(process.execPath, [cli, "--shell-job", spec], {
    cwd: workspace, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
  child.on("error", error => { spawnError = error; });
  closed = new Promise(resolve => child.once("close", (code, signal) => {
    exit = { code, signal };
    resolve(exit);
  }));

  async function waitFor(description, predicate) {
    const deadline = Date.now() + 6_000;
    do {
      if (spawnError) throw spawnError;
      if (wireError) throw wireError;
      const value = predicate();
      if (value) return value;
      await delay(20);
    } while ((!exit || exit.code === 0) && Date.now() < deadline);
    // Socket delivery can race child close.
    const value = predicate();
    if (value) return value;
    assert.fail(`Missing ${description}; exit=${JSON.stringify(exit)}; frames=${JSON.stringify(frames)}; runner=${diagnostics}`);
  }

  const streamText = (collection, stream) => collection
    .filter(frame => frame.kind === "shell_job_output" && frame.stream === stream)
    .map(frame => frame.delta)
    .join("");
  await waitFor("live stdout and stderr", () =>
    streamText(frames, "stdout").includes(stdout) && streamText(frames, "stderr").includes(stderr));
  assert.equal(existsSync(result), false, "disk result published before release");
  assert.equal(frames.some(frame => frame.kind === "shell_job_result"), false, "result frame sent before release");

  writeFileSync(gate, "");
  const final = await waitFor("final result frame", () => frames.find(frame => frame.kind === "shell_job_result"));
  assert.deepEqual(await closed, { code: 0, signal: null }, diagnostics);
  assert.equal(senders.size, 1, "deltas and result must use the same connection");
  for (const frame of frames) {
    assert.equal(frame.key, key);
    assert.equal(frame.jobId, jobId);
    assert.equal(frame.from, owner);
    assert.match(frame.id, /^[0-9]+-[0-9a-f-]+$/);
  }
  assert.equal(frames.at(-1), final);
  const live = frames.slice(0, -1);
  for (const frame of live) {
    assert.equal(frame.kind, "shell_job_output");
    assert.equal(frame.eventId, undefined);
  }
  assert.equal(streamText(live, "stdout").replace(/\r\n/g, "\n"), `${stdout}\n${tail}\n`);
  assert.equal(streamText(live, "stderr").replace(/\r\n/g, "\n"), `${stderr}\n`);

  const status = readFileSync(result, "utf8").replace(/\r\n/g, "\n");
  assert.equal(status, `Exit code: 7\n${stdout}\n${tail}\nstderr:\n${stderr}`);
  assert.equal(final.output.replace(/\r\n/g, "\n"), status);
  assert.equal(final.truncated, false);
  assert.match(final.eventId, /^[0-9]+-[0-9a-f-]+$/);
  const events = join(operator, "tool-events");
  const eventFile = `${final.eventId}.json`;
  assert.deepEqual(readdirSync(events), [eventFile], "only the final result should persist");
  const persisted = JSON.parse(readFileSync(join(events, eventFile), "utf8"));
  const { key: wireKey, ...record } = final;
  assert.deepEqual(persisted, record);
});
