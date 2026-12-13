import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const cli = fileURLToPath(new URL("./ultraagent.mjs", import.meta.url));
const peer = "plain-reply-test-peer";
const reply = "The plain reply is complete.";

async function startOperator(t) {
  const workspace = mkdtempSync(join(tmpdir(), "ultraagent-plain-reply-"));
  const operator = join(workspace, ".ultraagent", "agents", "_operator");
  const config = join(workspace, "config.json");
  const registration = join(operator, "socket.json");
  let child, closed, socket, exit, error;
  let stdout = "", stderr = "";
  t.after(async () => {
    socket?.terminate();
    if (child && !exit) child.kill();
    await closed;
    rmSync(workspace, { recursive: true, force: true });
  });
  writeFileSync(config, JSON.stringify({
    name: "plain-reply-test-operator", workDir: workspace, persistent: false, caveman: false,
  }));
  child = spawn(process.execPath, [cli, "--config", config], {
    cwd: workspace, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ULTRAAGENT_PLAIN: "1" },
  });
  child.stdout.setEncoding("utf8").on("data", data => { stdout += data; });
  child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
  child.on("error", cause => { error = cause; });
  closed = new Promise(resolve => child.once("close", (code, signal) => {
    exit = { code, signal };
    resolve();
  }));

  async function waitFor(description, predicate) {
    const deadline = Date.now() + 5_000;
    do {
      if (error) throw error;
      if (predicate()) return;
      if (exit) break;
      await delay(10);
    } while (Date.now() < deadline);
    assert.fail(`Missing ${description}; exit=${JSON.stringify(exit)}\n${stdout}\n${stderr}`);
  }

  await waitFor("WebSocket registration", () => existsSync(registration));
  const { key, port } = JSON.parse(readFileSync(registration, "utf8"));
  socket = new WebSocket(`ws://127.0.0.1:${port}`, { handshakeTimeout: 5_000 });
  socket.on("error", cause => { error = cause; });
  await once(socket, "open");
  const send = frame => socket.send(JSON.stringify({ ...frame, key }));
  const sendReply = (text, end = false) => send({ kind: "reply_delta", id: "1-a", from: peer, text, end });
  let barrierId = 0;
  async function barrier() {
    // The socket processes earlier frames first; stdout preserves that order.
    const marker = `wire-barrier-${++barrierId}`;
    send({ kind: "activity", id: `${barrierId + 10}-b`, from: "barrier-peer", text: marker });
    await waitFor(marker, () => stdout.includes(`[barrier-peer] ${marker}\n`));
  }
  async function diskFinal(kind = "reply") {
    const path = join(operator, "inbox", "2-b.json");
    writeFileSync(`${path}.tmp`, JSON.stringify({ id: "2-b", streamId: "1-a", from: peer, text: reply, kind }));
    renameSync(`${path}.tmp`, path);
    await waitFor("mailbox final consumed", () => !existsSync(path));
    // The drain unlinks before printing. A subsequent barrier also orders the output.
    await barrier();
  }
  function replyLines() {
    // The initial plain prompt has no newline and can prefix the first reply.
    return stdout.match(/\[plain-reply-test-peer\] [^\r\n]*/g) ?? [];
  }
  async function stop() {
    socket.terminate();
    child.stdin.end("/exit\n");
    await waitFor("operator exit", () => exit);
    assert.deepEqual(exit, { code: 0, signal: null }, stderr);
  }
  return { barrier, diskFinal, replyLines, sendReply, stop };
}

const completeLine = `[${peer}] ${reply}`;

test("plain operator ignores WebSocket delta and end after durable reply", { timeout: 20_000 }, async t => {
  const op = await startOperator(t);
  await op.diskFinal();
  assert.deepEqual(op.replyLines(), [completeLine]);
  op.sendReply(reply);
  op.sendReply("", true);
  await op.barrier();
  assert.deepEqual(op.replyLines(), [completeLine]);
  await op.stop();
});

test("plain operator does not repeat complete WebSocket reply on durable delivery", { timeout: 20_000 }, async t => {
  const op = await startOperator(t);
  op.sendReply(reply);
  op.sendReply("", true);
  await op.barrier();
  assert.deepEqual(op.replyLines(), [completeLine]);
  await op.diskFinal("room_reply");
  assert.deepEqual(op.replyLines(), [completeLine]);
  await op.stop();
});

test("plain operator finishes a buffered partial WebSocket reply from disk", { timeout: 20_000 }, async t => {
  const op = await startOperator(t);
  const prefix = "The plain reply";
  op.sendReply(prefix);
  await op.barrier();
  assert.deepEqual(op.replyLines(), [], "partial sentence should still be buffered");
  await op.diskFinal();
  assert.deepEqual(op.replyLines(), [completeLine], "mailbox final must print without waiting for WebSocket end");
  op.sendReply(reply.slice(prefix.length));
  op.sendReply("", true);
  await op.barrier();
  assert.deepEqual(op.replyLines(), [completeLine], "late continuation must not revive the buffered reply");
  await op.stop();
});
