# UltraAgent JavaScript Runtime

A local JavaScript agent runtime with a terminal interface, concurrent tool activity, Realtime text and voice, and experimental music workflows. It coordinates worker tasks and keeps live operator feedback in the terminal.

## Architecture

- `ultraagent.mjs` is the command line entry point and agent orchestrator. It handles foreground work, background tasks, configuration, and tool dispatch.
- `ultraagent-endpoint.mjs` connects to the selected model endpoint. `ultraagent-audio.mjs` handles voice input and output paths.
- `operator-tui.mjs`, `working-agents.mjs`, and the `ultrafast-tui*.mjs` modules render agent and tool activity in the terminal.
- `ultraagent-music*.mjs` and `ultraagent-live-mix*.mjs` implement experimental composition, playback, listening, rendering, and live mix controls.
- The `*.test.mjs` files exercise offline runtime behavior, including operator activity, WebSocket registration, shell streaming, and simulated Realtime turns.

## Setup

Requires Node.js 22.5 or newer.

```powershell
npm ci
node ultraagent.mjs
```

The runtime uses local account authentication for live model features; no credentials are included here. A configuration file can select the endpoint, model, working directory, instructions, and task. For example:

```json
{
  "name": "research-agent",
  "endpoint": "realtime",
  "task": "Summarize the current project",
  "instructions": "Keep the answer concise"
}
```

Run it with `node ultraagent.mjs --config config.json`. Omitting `task` enters the interactive terminal interface. Runtime state is written under `.ultraagent` in the selected workspace and is ignored by Git.

## Commands

```powershell
node ultraagent.mjs --foreground "Describe this project"
node ultraagent.mjs --voice --foreground "Say hello"
node ultraagent.mjs --music "Instrumental house sketch" --out sketch.wav
node ultraagent.mjs --mix reference.mp3 --out edited.wav
```

The voice and music commands require suitable local audio tools and live model access. The music workflows are experimental; rendered quality has not been established by the offline tests. The optional `--math` command references the separate Beast Math project and is not self-contained in this repository. Optional Caveman hooks also require that separate source.

## Tests

```powershell
npm test
```

The included 32 offline tests passed at publication. They cover module behavior with local fixtures and mocks; they do not verify live authentication, model responses, audio hardware, or music quality.

## Scope

This repository contains the JavaScript runtime, its local modules, and offline tests. Workspace state, credentials, generated media, logs, the C++ agent, and other projects are excluded.
