# Changelog

## 2.0.7 (unreleased)

### Added

- `graph-execution/graph` and `graph-execution/graph.css`: the run page's task graph as a public browser module, with `mountGraph(host, options)` (`update`, `fit`, `destroy`), a read-only mode, timers and keyboard shortcuts scoped to the host, `ge-` prefixed classes and documented CSS custom properties. See README › Embedding the graph.
- `readRunGraph(runDir)` in `graph-execution/api`: the `GraphData` the live web view draws, read from the run directory by any process, while the run is live and after it ended, without the lock. Runs now keep `<runDir>/graph.json` up to date for it. The node ids (`@gate`, `@gate-fixer`, `@reviewer`, `@tester`, `@<reviewer id>`, `@fixer`, `@human`, `@merge`, and task ids) are public API. See README › Reading the graph from another process.
- `--config <file>`: read that config file instead of `graph-execution.config.json` at the repo root, with the same validation. It is saved with the run; `--resume` reads it again and refuses the flag.
- Review escalations (docs/prd/done/test-escalation.md): the live tester escalates a test plan case that contradicts the spec (node `@tester`), and an exhausted review escalates instead of failing (node `@review`, at most twice per review phase, one extra fix pass after "fix with guidance"). Resolutions take `waive: [<finding id>]`; a waived case gets the new verdict `waived`, counted apart in the summary and in `planStats`, and is kept in `<runDir>/reviews/waivers.json`. New refusal codes `invalid_waive`, `unknown_finding` and `fix_budget_spent`. The run page's Decision tab lists the findings with **Waive selected**.

### Changed

- The review-phase fixer's escalation node is now `@fixer` (records saved as `fixer` are still read). Escalation records and the `escalation:open` event carry `findings`, and `cases` for `@tester`; `source` can be `tester` or `review`.
- An `abort` resolution of a `@tester` or `@review` escalation ends the review as exhausted (exit 1) instead of aborting the run.
- The run page's human review node and its card's second line now come from the server's graph (`GET /state`), the same code `readRunGraph` uses. Its nodes carry a `detail` field.

## 2.0.5 (2026-11-15)

Tagged `v2.0.5` at `e1b4669`. The [GitHub release](https://github.com/romm0109/graph-execution/releases/tag/v2.0.5) attaches the desktop installers (`graph-manager-0.1.0-arm64.dmg`, `graph-manager-0.1.0.dmg`, `graph-manager.Setup.0.1.0.exe`). Not published to npm. The latest npm release is 2.0.4.

### Added

- Desktop app for macOS and Windows ([#38](https://github.com/romm0109/graph-execution/pull/38)). Local mode runs the bundled server on `127.0.0.1` and logs in from `~/.graph-manager/password`. Remote mode loads a server's own UI. `server.lock` keeps a single server on one data folder. The installers are unsigned. A push to `main` that bumps `packages/graph-execution/package.json` tags `v<version>` and publishes the release with those installers ([#40](https://github.com/romm0109/graph-execution/pull/40)).
- **Switch server** on the desktop app's login page, which opens the mode picker ([#40](https://github.com/romm0109/graph-execution/pull/40)).
- Phone use of the web app ([#37](https://github.com/romm0109/graph-execution/pull/37)): a nav drawer below 900 px, a touch terminal with Esc, Tab, Ctrl, arrow keys and Ctrl-Space, a home-screen install over HTTPS, and optional TLS (`GM_TLS_CERT` and `GM_TLS_KEY`, or `--tls-cert` and `--tls-key`).
- Isolated workspace runs and terminals ([#39](https://github.com/romm0109/graph-execution/pull/39)). `--base <ref>` starts a run from a branch or commit. A workspace run passes `--base <branch> --no-merge` and ends on `graph/<run-id>`. Each workspace terminal gets its own worktree. **Create PR** checks push access, moves the spec in a throwaway worktree, pushes `graph/<run-id>` and opens the pull request into **Merge into**. **Retry** runs those steps again. After a resume, tasks and reports are marked **reused** or **ran again**. Validation shows **fixing N/M**, then **checking fix N/M**.
- The landing site ([#33](https://github.com/romm0109/graph-execution/pull/33), [#34](https://github.com/romm0109/graph-execution/pull/34)).

### Fixed

- Terminal input on a slow link: each typed character is drawn at once, the terminal uses WebGL, and PTY output is batched ([#35](https://github.com/romm0109/graph-execution/pull/35)).
- Listing runs no longer walks every file of every run folder to measure its size ([#35](https://github.com/romm0109/graph-execution/pull/35), [#36](https://github.com/romm0109/graph-execution/pull/36)).
- Sandboxes negotiate the Docker API version, so they run on Docker 20.10 and newer. A named-volume subpath mount still needs Docker 26 ([#39](https://github.com/romm0109/graph-execution/pull/39)).
- The packaged macOS app finds node-pty's `spawn-helper` ([#38](https://github.com/romm0109/graph-execution/pull/38)).

## 2.0.4 (2026-11-13)

Published to npm from `0d46d64`. That commit's `package.json` still said `2.0.3`. `a2911c8` sets the field to `2.0.4`.

### Added

- Multi-repo runs ([#31](https://github.com/romm0109/graph-execution/pull/31)). A project groups workspaces from one forge. `graph-execution suite --project <dir>` runs one feature per repo, then a joint validation, review and test, and applies to every repo or to none. **Create PR** opens one linked pull request per repo that changed.

## 2.0.3 (2026-11-12)

Published to npm from `20fd0c9`. `packages/graph-execution/package.json` is set to `2.0.3` to match that release.

### Fixed

- graph-manager's OpenCode terminal: OpenCode 2 and later is started as `opencode --standalone`. OpenCode 1, and a version that cannot be read, is started as `opencode`. On Windows the MCP command is `graph-manager-mcp.cmd` again (2.0.2 used `node` and the path of `mcp.js`).

## 2.0.2 (2026-11-12)

Published to npm from `1440c82`.

### Fixed

- graph-manager's OpenCode terminal on Windows started its MCP server as `node` with the path of `mcp.js`, instead of `graph-manager-mcp.cmd`. 2.0.3 starts `graph-manager-mcp.cmd` again.

## 2.0.1 (2026-11-12)

Published to npm from `d389547`. That commit's `package.json` still said `2.0.0`.

### Fixed

- graph-manager's OpenCode terminal runs `opencode --version` when the terminal opens. Major 2 and later gets the MCP server under `mcp.servers` (`disabled: false`). OpenCode 1, and a version that cannot be read, gets it under `mcp` (`enabled: true`). The source comment says OpenCode 2 ignores an entry directly under `mcp`, and OpenCode 1 rejects `mcp.servers`.

## 2.0.0 (2026-11-12)

### Added

- `graph-execution manager` starts graph-manager, the web app for workspaces, terminals and runs, from the npm package. Flags: `--port`, `--host`, `--data-dir`, `--workspaces-dir`, `--no-open`.
- graph-manager generates a password when `GM_PASSWORD` is unset, saves it in `<data dir>/password` (mode 600) and prints it at startup.
- graph-manager finds the Docker endpoint for sandboxes by itself: `DOCKER_HOST` (`unix://` or `npipe://`), the Docker Desktop sockets under `~/.docker`, and the named pipe `//./pipe/docker_engine` on Windows.
- Sandboxed runs on Windows with Docker Desktop in Linux-containers mode: the workspace is mounted at `/workspaces/<rel>` and the container runs as `1000:1000`. Covered by unit tests and CI, not yet run against a real Docker Desktop.
- `.cmd` shims (`graph-execution.cmd`, `graph-manager-mcp.cmd`) for graph-manager's terminals on Windows, so the `graph-execution` command and the agent tools work there.
- `GRAPH_EXECUTION_NO_OPEN=1` stops `graph-execution manager` from opening the browser.

### Changed

- The package now depends on `fastify`, `@fastify/cookie`, `@fastify/static`, `@fastify/websocket` and `node-pty`, which graph-manager uses. `node-pty` has prebuilt binaries for macOS and Windows only: on Linux, `npm install` compiles it and needs Python 3, make and a C++ compiler.

## 1.2.0 (2026-11-06)

### Fixed

- Ctrl-C during setup or validation stops their whole process tree, exits 2 and prints the resume hint (GE-01, GE-02).
- Agents left running by a CLI that was killed (`kill -9`, the OOM killer) are stopped by `--resume`, `suite --resume` and `clean` (GE-06).
- A hung provider or summarizer times out (`idleTimeoutMinutes`, default 20) and counts as a failed attempt; provider output lines are capped (GE-05, GE-12).
- A failed final apply exits 2, and `--resume` on a finished run refuses instead of applying again (GE-04, GE-08).
- Startup fails fast without a git identity or with leftover task worktrees (GE-03, GE-09).
- The suite page and a second browser tab on the run page no longer lose log text (GE-10).
- `GRAPH_EXECUTION_*_ARGS` respect shell-style quoting (GE-11).
- The run lock can't be taken twice in one process, and release is owner-safe (GE-13).
- Windows: leftover processes are killed after an agent exits, the provider CLI is found the way it is spawned, `--web` and `readme` work with spaces in paths, and setup/validate run through a POSIX `sh` (GE-14 … GE-17).
- `clean` no longer reports a run as skipped and then deletes it.

### Added

- `--version` / `-v` (GE-18).
- Config key `idleTimeoutMinutes`.
- `GRAPH_EXECUTION_SHELL` (Windows) to choose the shell for setup/validate.
- MIT `LICENSE`, and links from the npm page to GitHub.

### Changed

- A run whose final apply fails exits 2 instead of 0.
- `--resume` on a finished run exits 2.
- Windows: setup/validate commands run through `sh`, not `cmd.exe`. Set `GRAPH_EXECUTION_SHELL=cmd` for the old behaviour.

## 1.1.0

Published to npm from `dd6f53a`.
