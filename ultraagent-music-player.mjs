import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { exchange } from "./ultraagent-endpoint.mjs";
import { runMixPlayer } from "./ultraagent-live-mix.mjs";

const cli = fileURLToPath(new URL("./ultraagent.mjs", import.meta.url));
const isId = id => typeof id === "string" && /^[a-f\d-]{36}$/i.test(id);
const musicDir = workDir => resolve(workDir, ".ultraagent", "music-playback");

function readState(dir) {
  try {
    return JSON.parse(readFileSync(resolve(dir, "state.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function writeState(dir, state) {
  const path = resolve(dir, "state.json");
  writeFileSync(path + ".tmp", JSON.stringify(state), "utf8");
  renameSync(path + ".tmp", path);
}

function isOnline(state) {
  return state?.status === "playing" && Number.isInteger(state.port) && state.port > 0 && state.port <= 65535 &&
    isId(state.key) && isProcessAlive(state.pid);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

function playbackState(workDir, id) {
  const root = musicDir(workDir);
  if (id !== undefined) {
    if (!isId(id)) throw new Error("Invalid music playback ID.");
    const state = readState(resolve(root, id));
    if (!state) throw new Error(`Music playback not found: ${id}`);
    return state;
  }
  if (!existsSync(root)) return;
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && isId(entry.name))
    .map(entry => readState(resolve(root, entry.name)))
    .filter(isOnline)
    .sort((first, second) => second.started_at - first.started_at)[0];
}

function playbackRequest(state, action, instruction) {
  const socket = new WebSocket(`ws://127.0.0.1:${state.port}`, {
    headers: { authorization: `Bearer ${state.key}` }, handshakeTimeout: 1_000,
  });
  return exchange(socket, (event, send, finish) => {
    if (event.type === "socket.open") send({ action, instruction });
    if (event.type === "result") finish(null, event.result);
  }, ["edit", "listen"].includes(action) ? 65_000 : 5_000);
}

export async function playMusic({ path, output_path, loop = false }, workDir, ownerPid) {
  if (typeof path !== "string" || !path.trim()) throw new Error("Supply a music file path.");
  const source = resolve(workDir, path);
  if (!statSync(source, { throwIfNoEntry: false })?.isFile()) throw new Error(`Music file not found: ${source}`);
  const out = output_path && resolve(workDir, output_path);
  if (out && (extname(out).toLowerCase() !== ".wav" || existsSync(out))) {
    throw new Error("The mix output must be a new .wav file.");
  }
  // A new audition replaces the currently playing track in this workspace.
  const active = playbackState(workDir);
  if (active) await playbackRequest(active, "stop");
  const id = randomUUID();
  const dir = resolve(musicDir(workDir), id);
  mkdirSync(dir, { recursive: true });
  const spec = resolve(dir, "playback.json");
  writeFileSync(spec, JSON.stringify({ id, path: source, out, loop: loop === true, ownerPid }), "utf8");
  const child = spawn(process.execPath, [cli, "--music-playback-worker", spec], { detached: true, windowsHide: true, stdio: "ignore" });
  let launchError;
  child.once("error", error => { launchError = error; });
  try {
    const deadline = Date.now() + 65_000;
    while (Date.now() < deadline) {
      if (launchError) throw launchError;
      const state = readState(dir);
      if (state?.status === "error") throw new Error(state.error);
      if (isOnline(state)) return playbackRequest(state, "status");
      if (child.exitCode !== null) throw new Error("Music playback stopped during startup.");
      await wait(100);
    }
    throw new Error("Music playback did not start in time.");
  } finally {
    child.unref();
  }
}

export async function controlMusic({ action, playback_id, instruction }, workDir) {
  if (!["status", "edit", "listen", "stop"].includes(action)) throw new Error("Choose a music playback action.");
  const state = playbackState(workDir, playback_id);
  if (!state) {
    if (action === "listen") throw new Error("No music is playing. Start playback or supply an audio path.");
    return { status: "idle" };
  }
  if (isOnline(state)) {
    const result = await playbackRequest(state, action, instruction);
    if (action !== "stop") return result;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const latest = playbackState(workDir, state.id);
      if (latest.status !== "playing") return latest;
      if (!isOnline(latest)) return { id: state.id, status: "ended" };
      await wait(100);
    }
    return result;
  }
  if (action !== "status") throw new Error("That music playback has ended.");
  const { key, port, pid, ...result } = state;
  return result.status === "playing" ? { ...result, status: "ended" } : result;
}

export async function runMusicPlaybackWorker(spec) {
  const dir = resolve(spec, "..");
  const { id, path, out, loop, ownerPid } = JSON.parse(readFileSync(spec, "utf8"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: 4096 });
  const key = randomUUID();
  let controls;
  let stopping = false;
  const base = { id, path, started_at: Date.now() };
  try {
    await once(server, "listening");
    server.on("connection", (socket, request) => {
      socket.on("error", () => {});
      if (request.headers.authorization !== `Bearer ${key}`) {
        socket.close(1008);
        return;
      }
      socket.once("message", async raw => {
        try {
          const { action, instruction } = JSON.parse(raw.toString());
          if (!controls) throw new Error("Playback has not started.");
          let result;
          switch (action) {
            case "status": result = { ...base, status: stopping ? "stopping" : "playing", ...controls.status() }; break;
            case "edit": result = { id, ...await controls.edit(instruction) }; break;
            case "listen": result = { id, path, ...await controls.listen(instruction) }; break;
            case "stop":
              stopping = true;
              controls.stop();
              result = { id, status: "stopping" };
              break;
            default: throw new Error("Unknown music playback action.");
          }
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "result", result }));
        } catch (error) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "error", error: { message: error.message } }));
          }
        }
      });
    });
    const result = await runMixPlayer({ path, out, loop }, current => {
      controls = current;
      writeState(dir, { ...base, status: "playing", pid: process.pid, key, port: server.address().port });
      if (!ownerPid) return;
      const owner = setInterval(() => { if (!isProcessAlive(ownerPid)) controls.stop(); }, 500);
      return () => clearInterval(owner);
    }, () => {});
    writeState(dir, { ...base, status: "finished", ...result });
  } catch (error) {
    writeState(dir, { ...base, status: "error", error: error.message });
    throw error;
  } finally {
    for (const socket of server.clients) socket.close();
    await new Promise(resolve => server.close(resolve));
  }
}
