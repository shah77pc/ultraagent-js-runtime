# UltraAgent JavaScript Runtime

[![JavaScript tests](https://github.com/shah77pc/ultraagent-js-runtime/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/shah77pc/ultraagent-js-runtime/actions/workflows/tests.yml)

I built UltraAgent as a local JavaScript runtime for coordinating worker tasks through a terminal interface. I added concurrent tool activity, Realtime text and voice, experimental music workflows, and a live operator view of worker activity.

## Architecture

- `ultraagent.mjs` is the command line entry point and agent orchestrator. It handles foreground work, background tasks, configuration, and tool dispatch.
- `ultraagent-endpoint.mjs` connects to the selected model endpoint. `ultraagent-audio.mjs` handles audio conversion and playback paths.
- `operator-tui.mjs`, `working-agents.mjs`, and the `ultrafast-tui*.mjs` modules render agent and tool activity in the terminal.
- `ultraagent-music*.mjs` and `ultraagent-live-mix*.mjs` implement experimental composition, playback, listening, rendering, and live mix controls.
- The `*.test.mjs` files exercise offline runtime behavior, including operator activity, WebSocket registration, shell streaming, and simulated Realtime turns.

The entry point reads a task or JSON configuration, chooses a working directory and endpoint, then combines built-in instructions with optional `root-prompt.txt` and configuration `instructions`. Worker tasks, tool results, and room messages flow through local `.ultraagent` state to the terminal operator view.

```mermaid
flowchart LR
    CLI["CLI or operator TUI"] --> Runtime["ultraagent.mjs"]
    Runtime --> Endpoint["Model endpoint"]
    Runtime --> Workers["Agent workers"]
    Workers --> Tools["Local tools and shell jobs"]
    Workers --> State[".ultraagent workspace state"]
    State --> TUI["Operator TUI"]
    Runtime --> Music["Music and audio modules"]
```

### Source map

| File or group | Function |
| --- | --- |
| `ultraagent.mjs` | Task routing, worker lifecycle, tool dispatch, shell jobs, and workspace state |
| `ultraagent-endpoint.mjs`, `ultraagent-audio.mjs` | Model connection and audio helpers |
| `operator-tui.mjs`, `working-agents.mjs` | Live terminal display and worker roster |
| `ultrafast-tui.mjs`, `ultrafast-tui-view.mjs` | Shared terminal rendering |
| `live-registration.mjs` | Socket registration and lease validation |
| `prose-continuation.mjs` | Prose continuation command mode |
| `ultraagent-music*.mjs`, `ultraagent-live-mix*.mjs` | Music composition, measurement, playback, and mixing |

## Setup

Requires Node.js 22.5 or newer.

```powershell
npm ci
node ultraagent.mjs
```

Live model features use local account authentication or a configured API credential. A configuration file selects the endpoint, model, working directory, instructions, and task. For example:

```json
{
  "name": "research-agent",
  "endpoint": "realtime",
  "task": "Summarize the current project",
  "instructions": "Keep the answer concise"
}
```

Run it with `node ultraagent.mjs --config config.json`. Omitting `task` enters the interactive terminal interface. `workDir` selects the workspace, with the current directory as the default. `model` overrides the endpoint default; `voiceOutput` enables Realtime voice output. An optional UTF-8 `root-prompt.txt` beside `ultraagent.mjs` adds shared instructions. Runtime state is written under `.ultraagent` in the selected workspace and is ignored by Git.

## Commands

```powershell
node ultraagent.mjs --foreground "Describe this project"
node ultraagent.mjs --voice --foreground "Say hello"
node ultraagent.mjs --check-live
node ultraagent.mjs --music "Instrumental house sketch" --out sketch.wav
node ultraagent.mjs --mix reference.mp3 --out edited.wav
```

In the operator terminal, `/help` lists commands. `/task` creates a one-shot assignment; `/deploy` starts a named worker; `/tell` sends one worker a message; `/all` broadcasts an assignment. `/agents`, `/edits`, and `/inbox` inspect local state. Worker and shell commands can change files in the selected workspace.

Voice and music commands use live model access and local audio tools. The `--math` command integrates with a separate Beast Math source tree. Optional Caveman hooks also use a separate source tree.

## Tests

```powershell
npm test
```

The included 32 offline tests passed at publication. They cover registration leases, operator rendering, mailboxes, simulated Realtime turns, music module behavior, shell streaming, and worker observation. Live model, audio hardware, and music-quality checks are separate runtime exercises.

## Runtime data and companion projects

Agent directories, room messages, edit claims, and shell jobs are stored under the selected workspace's `.ultraagent` directory. The companion UltraAgent Dashboard can display this state in a local browser when installed alongside a compatible runtime. Runtime modules and offline tests are versioned here; account credentials and workspace data stay in local configuration.
