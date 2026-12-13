import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const cli = fileURLToPath(new URL("./ultraagent.mjs", import.meta.url));

async function mockRealtime(t, finalStatus, voice = false) {
  const workspace = mkdtempSync(join(tmpdir(), "ultraagent-realtime-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const preload = `
    import { createRequire, syncBuiltinESMExports } from "node:module";
    const require = createRequire(${JSON.stringify(cli)});
    const fs = require("node:fs");
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => String(path).endsWith("auth.json")
      ? JSON.stringify({ tokens: { access_token: "fixture-token", account_id: "fixture-account" } })
      : read(path, ...args);
    const childProcess = require("node:child_process");
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (command !== "powershell.exe" && command !== "ffplay") return spawn(command, args, options);
      return spawn(process.execPath, ["-e", "process.stdin.pipe(require('fs').createWriteStream('played.wav'))"], options);
    };
    syncBuiltinESMExports();
    const https = require("node:https");
    const http = require("node:http");
    https.request = options => {
      if (options.host !== "api.openai.com") throw new Error("Unexpected remote host " + options.host);
      const { createConnection, ...request } = options;
      return http.request({ ...request, protocol: "http:", host: "127.0.0.1",
        port: ${server.address().port} });
    };
  `;
  const received = [];
  const file = join(workspace, "realtime-result.txt");
  const args = JSON.stringify({ path: "realtime-result.txt", content: "hello" });
  const call = { type: "function_call", id: "item_1", call_id: "call_1", name: "write_file", arguments: args };
  server.on("connection", (socket, request) => {
    assert.match(request.url, /^\/v1\/realtime\?model=gpt-realtime-/);
    assert.equal(request.headers.authorization, "Bearer fixture-token");
    const send = (type, fields = {}) => socket.send(JSON.stringify({ type, ...fields }));
    send("session.created");
    let requests = 0;
    socket.on("message", raw => {
      const event = JSON.parse(raw);
      received.push(event);
      if (event.type === "session.update") send("session.updated");
      if (event.type !== "response.create") return;
      if (++requests === 1) {
        send("response.output_item.added", { item: { ...call, arguments: "" } });
        send("response.function_call_arguments.delta", { item_id: call.id, delta: args });
        send("response.function_call_arguments.done", { item_id: call.id, arguments: args });
        send("response.output_item.done", { item: call });
        send("response.done", { response: { id: "response_1", status: finalStatus, output: [call] } });
      } else {
        const output = voice ? "output_audio_transcript" : "output_text";
        send(`response.${output}.delta`, { delta: "REALTIME_TOOL_OK" });
        if (voice) send("response.output_audio.delta", { delta: "AQIDBA==" });
        send(`response.${output}.done`);
        send("response.done", { response: { id: "response_2", status: "completed" } });
      }
    });
  });
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload),
    cli, ...(voice ? ["--voice"] : []), "--foreground", "Use the write_file tool."], {
    cwd: workspace, env: { ...process.env, ULTRAAGENT_ENDPOINT: "realtime", ULTRAAGENT_VOICE: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    for (const socket of server.clients) socket.terminate();
    await closed;
    await new Promise(resolve => server.close(resolve));
    rmSync(workspace, { recursive: true, force: true });
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", chunk => { output += chunk; });
  }
  const [exit] = await closed;
  const wave = join(workspace, "played.wav");
  return { exit, output, received, createdFile: existsSync(file),
    playback: existsSync(wave) ? readFileSync(wave) : undefined };
}

test("Realtime completes one tool call and returns one result on the same session", { timeout: 15_000 }, async t => {
  const { exit, output, received, createdFile } = await mockRealtime(t, "completed");
  assert.equal(exit, 0, output);
  assert.match(output, /REALTIME_TOOL_OK/);
  assert.equal(createdFile, true);
  assert.deepEqual(received[0], { type: "session.update", session: { type: "realtime", output_modalities: ["text"] } });
  assert.equal(received.filter(e => e.type === "response.create").length, 2);
  const results = received.filter(e => e.item?.type === "function_call_output");
  assert.equal(results.length, 1);
  assert.equal(results[0].item.call_id, "call_1");
});

test("Realtime does not execute a tool from an incomplete response", { timeout: 15_000 }, async t => {
  const { exit, output, received, createdFile } = await mockRealtime(t, "incomplete");
  assert.equal(exit, 1, output);
  assert.match(output, /Realtime response incomplete/);
  assert.equal(createdFile, false);
  assert.equal(received.some(e => e.item?.type === "function_call_output"), false);
});

test("Realtime voice plays PCM and shows the transcript after a tool call", { timeout: 15_000 }, async t => {
  const { exit, output, received, playback } = await mockRealtime(t, "completed", true);
  assert.equal(exit, 0, output);
  assert.match(output, /REALTIME_TOOL_OK/);
  assert.deepEqual(received[0].session.output_modalities, ["audio"]);
  assert.equal(received[0].session.audio.output.voice, "echo");
  assert.equal(received[0].session.audio.output.format.rate, 24_000);
  assert.equal(received[0].session.audio.output.speed, 24_000 / 21_000);
  assert.equal(playback?.toString("ascii", 0, 4), "RIFF");
  assert.equal(playback.readUInt32LE(24), 21_000);
  assert.equal(playback.readUInt32LE(28), 42_000);
  assert.deepEqual(playback.subarray(44), Buffer.from([1, 2, 3, 4]));
});
