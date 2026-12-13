# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A harness that lets an LLM agent play *Dungeons & Degenerate Gamblers* (Godot 4.6.3, `DnDG_64.exe`) through JSON only, with no vision. There are two halves:

- **`bridge/`**: a GDScript mod loaded into the unmodified game as an autoload. It observes live state, decides when the screen is "settled", and performs actions by calling the same handlers the UI calls.
- **`src/`**: TypeScript (Node, ESM). It has the launcher, the NDJSON TCP client, the protocol schemas, the agent loop (OpenRouter, DeepSeek, Ollama Cloud or a local Strata server), the live viewer and the developer CLI.

`docs/architecture.md` is the spec and the source of truth for the protocol, the bridge design, the agent loop, the viewer and every ruling made so far (§5.5 records fixes and known gaps). Read the relevant section before changing behaviour, and keep it in step with the code. §1 has the repository layout.

## Commands

```
npm run lint          # eslint . --max-warnings 0 (strict: no shadowing, explicit return types, exhaustive switches)
npm run typecheck     # Node tsconfig and the browser tsconfig (src/viewer/web)
npm test              # vitest run
npx vitest run src/protocol/protocol.test.ts       # one test file
npx vitest run -t "name of the test"               # tests by name
npm run build:web     # compile the viewer page into dist/viewer-web (npm run cli does this first)
```

CLI (`src/cli/main.ts`; each command launches the real game unless noted):

```
npm run cli -- launch [--profile <name>] [--fresh] [--dev] ...   # game + interactive REPL (observe/act/wait/...)
npm run cli -- smoke [--policy first|random|explore] [--seed <n>] [--max-decisions <n>]
npm run cli -- event-test --room <id> [--chips <n>] [--add-card <id>]... [--seed <n>] [--time-scale <n>] [--animation-speed <n>]   # jump to one room (dev methods; default speed 4 and 3, the agent plays at 1)
npm run cli -- agent [--config <path>] [--runs <n>] [--stub-model first|random]       # the real agent run (config/agent.json = Ollama Cloud)
npm run cli -- agent --config config/agent.openrouter.json                            # the OpenRouter backend
npm run cli -- agent --config config/agent.memtest.json                               # the DeepSeek backend, scratch profile
npm run cli -- agent --continue [<run id>] [--config <path>]                           # carry on a run that ended `split` (split mode, config/agent.strata.json)
npm run cli -- agent --config config/agent.strata.json                                # the Strata backend, a local model (Strata must be running)
npm run cli -- view <run id> [--port <n>]                                              # replay a stored run (no game)
npm run cli -- memory view [--port <n>]                                                # browse the agents' memories in a browser (no game)
npm run cli -- memory delete <path> [<path> ...]                                       # delete a memory (e.g. one that records a harness bug)
npm run cli -- memory link <path> <target>                                             # make a path point to an existing memory (no game)
npm run cli -- repl list|show <name>|forget <name>|clear [--config <path> | --database <path>]   # the REPL player's stored environment (no game)
npm run cli -- runs list                                                               # the runs in output/logs.sqlite
npm run cli -- runs export <run id> [--out <dir>]                                      # a run as config/turns/events/records/summary files
npm run cli -- import-logs                                                             # import the old per-run files into output/logs.sqlite
.\scripts\launch.ps1 [-Config <path>] [-Continue]                                                 # agent run + viewer opened in Firefox
```

Room ids for `event-test` come from the bridge's `dev_list_rooms`. `--stub-model` runs the agent loop without a model backend. `config/agent.json` is the default (the Ollama Cloud backend) and the user changes its model often, so nothing may depend on which model it names; `config/agent.openrouter.json` is the OpenRouter/Xiaomi one, `config/agent.memtest.json` the DeepSeek one (a scratch profile with every deck unlocked) and `config/agent.strata.json` the Strata one (a local model: start it first with `strata launch --preset "Qwen4-35B-A3B"`).

## Architecture (big picture)

- **Launch** (`src/launcher/`): the install dir is never touched. The launcher builds a launch dir (`E:\DegenerateGamblers\Launch`) of hardlinks to the game files, plus an `override.cfg`. That file sets an isolated save profile (`%APPDATA%\DnDG_harness_<profile>`) and autoloads `bridge/Bridge.gd` **by absolute path from this repo**, so bridge edits take effect on the next game launch with no build step. The game's stdout and stderr go to the log database (`output/logs.sqlite`, table `game_log_chunks`), and its exit code is recorded in `game_logs`. The launcher fails the handshake on script errors found in the game output.
- **Protocol** (`src/protocol/`): zod schemas are the single source of truth for every message (`hello`, `observe`, `wait`, `act`, `configure`, `frames`, and the `dev_*` methods, which exist only under `--dev`). A bridge change that adds or renames a field needs the schema and the tests updated in step.
- **Bridge** (`bridge/`):
  - `Bridge.gd`: TCP server, request queue, per-frame settle loop, `act`.
  - `Observer.gd`: phase detection, run and encounter state.
  - `Views.gd`: card, charm and relic views.
  - `GameLog.gd`: per-frame diffs that become `{kind:"game"}` log entries.
  - Handlers: one per phase in `bridge/handlers/` and one per event in `bridge/handlers/events/`. Each implements `matches / is_ready / decision / perform / fingerprint / realtime / error_text` (spec §4). The first match wins.
  - A decision is **settled** when the handler is ready and the signature (phase + actions + options + handler fingerprint) has been stable for a few frames. After every action, the bridge waits for a fresh settle. The fingerprint must include anything an action can change without changing the action list.
- **Agent** (`src/agent/`, `src/repl/`, `src/chat/`, `src/openrouter/`, `src/deepseek/`, `src/ollama/`, `src/strata/`, `config/agent*.json`, `prompts/`): a chat loop on one model, configured in `config/agent.json` (the default), `config/agent.openrouter.json`, `config/agent.memtest.json` or `config/agent.strata.json`. The OpenRouter, DeepSeek and Strata clients are dialects of one chat-completions core (`src/chat/completions.ts`). The model's only tool is `run_code`. It runs a TypeScript script in an isolated-vm sandbox (`src/repl/`): the game state is read-only globals, actions are async functions, and the tool result is the script's output. No observation is sent (§5.17). Top-level definitions persist across runs in `data/repl.sqlite` (git-ignored; `repl list|show|forget|clear`). isolated-vm needs `--no-node-snapshot`: the `cli` script and `vitest.config.ts` pass it, and `agent` checks for it before launching the game. Run records go to the log database `output/logs.sqlite` (`runs`, `turns`, `events`, `records`, `game_logs`; payloads zstd-compressed JSON, secrets scrubbed before storage). Only the game frames stay as files, under `output/agent-runs/<run id>/frames/`. `runs export` writes the old per-run file layout when needed. Memories live in `data/memory.sqlite` (git-ignored, a file of its own so wiping the logs never touches them). Scripts write them with `memory.*`. `npm run cli -- memory list|clear` inspects them, `memory delete <path>` removes one, `memory link <path> <target>` makes a path point to another memory, and `memory view` opens a browser page on them.
- **Viewer** (`src/viewer/`): a local HTTP + SSE server with a browser page in `src/viewer/web`. It shows the PNG frame stream from the bridge and the decision feed. The same page replays a stored run (`view <run id>`, read from the log database).

## GDScript pitfalls (none of these are caught by lint, typecheck or tests)

- The npm gates never parse GDScript. A bridge file that fails to parse is skipped silently, and its handler or the whole bridge just goes missing. Every bridge change needs a live run (`event-test` or `smoke`).
- A syntax-only GDScript parse check is not a substitute for that run. `gdparse` (gdtoolkit) exits 0 on a file with a **duplicate function** and on one that calls an **undefined method** — both are parse errors the engine reports, and both break the whole bridge. A live run is the only check that catches them: the launcher fails the handshake on the `SCRIPT ERROR` in the game log.
- Runtime script errors print nothing in this release build. A clean grep for `SCRIPT ERROR` only proves the scripts parsed. A method call on a null or freed object, or on a card with no parent, kills the game silently (exit `0xC0000005`). Guard every access with `is_instance_valid`, prefer plain `get("var")` reads over Card methods, and skip nodes that are not inside the tree or are queued for deletion. Draw-pile cards are off-tree.
- Typed `:=` on a Variant expression is a parse error. Use `var x: bool = ...`.
- Never call game functions with side effects to compute a preview. For example, `Utilities.get_damage_with_adders` plays charm animations.

## Repository rules

- **TypeScript:** must pass the existing ESLint config. It may be made stricter, never looser.
- **Line endings:** every file is LF with no BOM, in the working tree too (`.gitattributes`: `* text=auto eol=lf`).
- **Game code:** decompiled game code (`E:\DegenerateGamblers\Decompiled`) is reference only. Never copy it into this repo. RE notes live in `E:\DegenerateGamblers\Notes\architecture.md`.
- **Off limits:**
  - Never modify the Steam install dir (`E:\SteamLibrary\steamapps\common\Dungeons & Degenerate Gamblers`).
  - Never read or write the real save (`%APPDATA%\Godot\app_userdata\Dungeons & Degenerate Gamblers`).
  - Profile cleanup may only delete `%APPDATA%\DnDG_harness_*`.
- **API keys:** the OpenRouter (`OPENROUTER_API_KEY`), DeepSeek (`DEEPSEEK_API_KEY`) and Ollama (`OLLAMA_API_KEY`) keys live in `.env` (git-ignored). Never print or copy them; tests use `sk-or-test-secret-value`.
- **Viewer browser:** open the viewer in Firefox Portable (`F:\FirefoxPortable\FirefoxPortable.exe`), never Vivaldi. The user streams with OBS.
- **Live runs:** while a run or stream of the user's is live, launch nothing that starts the game or binds the viewer or bridge port.
- **Workflow:** the main session acts as architect and orchestrator, and owns `docs/architecture.md` and `config/`. Code is written by the `code-writer` subagent, and game behaviour is found out by the `reverse-engineer` subagent (`.claude/agents/`). Commits go on `main`.
