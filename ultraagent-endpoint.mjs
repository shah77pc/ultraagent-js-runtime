import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import WebSocket from "ws";

export const defaultRealtimeModel = "gpt-realtime-2.1";
export const defaultLiveModel = "gpt-live-1.1";

export function readAuth() {
  try {
    const codexDir = process.env.CODEX_HOME || resolve(process.env.USERPROFILE || process.env.HOME, ".codex");
    const { access_token: token, account_id: accountId } = JSON.parse(readFileSync(resolve(codexDir, "auth.json"), "utf8")).tokens;
    if (typeof token === "string" && token && typeof accountId === "string" && accountId) return { token, accountId };
  } catch {}
  throw new Error("UltraAgent needs a Codex ChatGPT session. Run codex login and try again.");
}

export function connectResponses(sessionId) {
  const { token, accountId } = readAuth();
  return new WebSocket("wss://chatgpt.com/backend-api/codex/responses", {
    handshakeTimeout: 15_000,
    headers: {
      authorization: `Bearer ${token}`,
      "chatgpt-account-id": accountId,
      originator: "codex-tui",
      "user-agent": "codex-agent/0.1.0",
      "openai-beta": "responses_websockets=2026-02-06",
      version: "0.172.0",
      "x-codex-turn-metadata": JSON.stringify({
        session_id: sessionId, thread_id: sessionId,
        thread_source: "user", turn_id: "", sandbox: "none",
      }),
      "x-client-request-id": sessionId,
      session_id: sessionId,
      thread_id: sessionId,
      "x-codex-window-id": `${sessionId}:0`,
    },
  });
}

export function connectRealtime(model) {
  const { token } = readAuth();
  const url = new URL("wss://api.openai.com/v1/realtime");
  url.searchParams.set("model", model);
  return new WebSocket(url, {
    handshakeTimeout: 15_000,
    headers: { authorization: `Bearer ${token}` },
  });
}

export function connectLive() {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const headers = { authorization: `Bearer ${apiKey || readAuth().token}` };
  if (apiKey) {
    const project = process.env.OPENAI_PROJECT_ID?.trim();
    const organization = process.env.OPENAI_ORG_ID?.trim();
    if (project) headers["OpenAI-Project"] = project;
    if (organization) headers["OpenAI-Organization"] = organization;
  }
  return new WebSocket("wss://api.openai.com/v1/live/sessions", {
    handshakeTimeout: 10_000, headers,
  });
}

export async function checkLiveAccess() {
  const credential = process.env.OPENAI_API_KEY?.trim() ? "OPENAI_API_KEY" : "Codex login";
  try {
    let started = false;
    await exchange(connectLive(), (event, send, finish) => {
      if (event.type === "socket.open") {
        send({ type: "session.start", session: { model: defaultLiveModel } });
      }
      if (event.type === "session.started") {
        started = true;
        send({ type: "session.close" });
      }
      if (event.type === "session.closed") {
        if (!started) throw new Error("OpenAI closed the session before it started.");
        finish();
      }
    }, 15_000);
  } catch (error) {
    const detail = error.message.replace(/sk-[\w-]+/g, "[redacted]");
    throw new Error(`GPT-Live check failed using ${credential}: ${detail}`, { cause: error });
  }
  return `GPT-Live session verified using ${credential} (${defaultLiveModel}).`;
}

export function realtimeRequest({ input, instructions, tools, model, parallel_tool_calls }) {
  return [
    ...input.map(item => ({
      type: "conversation.item.create",
      item: item.role === "developer" ? { ...item, role: "system" } : item,
    })),
    {
      type: "response.create",
      response: {
        instructions,
        tools: tools.map(({ type, name, description, parameters }) => ({ type, name, description, parameters })),
        tool_choice: tools.length ? "auto" : "none",
        ...(/^gpt-realtime-2(?:[.-]|$)/.test(model) && { parallel_tool_calls }),
      },
    },
  ];
}

export function exchange(socket, onEvent, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => finish(new Error("The endpoint timed out.")), timeoutMs);
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(result);
      socket.close();
    }
    const send = event => socket.send(JSON.stringify(event), error => { if (error) finish(error); });
    socket.on("open", () => onEvent({ type: "socket.open" }, send, finish));
    socket.on("message", raw => {
      if (settled) return;
      try {
        const event = JSON.parse(raw.toString());
        if (event.type === "error") throw new Error(event.error?.message || "The endpoint returned an error.");
        onEvent(event, send, finish);
      } catch (error) {
        finish(error);
      }
    });
    socket.on("error", finish);
    socket.on("close", code => finish(new Error(`The connection closed before completion (${code}).`)));
  });
}

export function requestStructured(model, instructions, input, format, timeoutMs, effort) {
  let output = "";
  return exchange(connectResponses(randomUUID()), (event, send, finish) => {
    if (event.type === "socket.open") {
      send({
        type: "response.create", model, tools: [],
        instructions,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }],
        text: { format }, ...(effort && { reasoning: { effort } }),
      });
    }
    if (event.type === "response.output_text.delta") output += event.delta;
    if (event.type === "response.completed") finish(null, JSON.parse(output));
    if (["response.failed", "response.incomplete", "response.output_refusal.done"].includes(event.type)) {
      finish(new Error(event.response?.error?.message ?? "The model could not complete the request."));
    }
  }, timeoutMs);
}
