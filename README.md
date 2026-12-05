# graph-execution

**Turn a spec into a reviewed, tested pull request.**

graph-execution plans a task graph from your PRD, runs coding agents in parallel in their own git worktrees, gates every task, then has a code reviewer and a live tester check the merged result before you open the PR. It works with Claude Code, Codex, OpenCode and Qwen Code, and runs on your machine.

Website: [graph-execution.com](https://graph-execution.com)

[![graph-execution showing a live task graph: tasks 2 to 7 running in parallel, then validate, code review, live test and fixer. Click to watch the 60-second demo.](docs/assets/demo-poster.jpg)](docs/assets/demo.mp4)

▶ [Watch the 60-second demo](docs/assets/demo.mp4)

## Why graph-execution

Most agent tools make code faster. graph-execution makes the result something you can merge.

- **Verified, not just generated.** Every task passes your gate (build, lint, tests) before it merges. Then a code reviewer and a live tester check the merged result against the spec, and a fixer handles blockers and majors.
- **Any agent.** Claude Code, Codex, OpenCode or Qwen Code, chosen per run.
- **Parallel by default.** Independent tasks run at the same time, each in its own git worktree. A task that depends on others starts after they have merged.
- **A web app for the whole loop.** `graph-execution manager` clones your repos, opens agent terminals, shows every run live and creates the pull request. The same app runs as a desktop app on macOS and Windows, and in a phone browser, where HTTPS lets you add it to the home screen.
- **Multi-repo runs and sandboxes.** A project runs one change across several repos of one forge: one feature per repo, a joint check, then one pull request per repo that changed. Agents can run in their own Docker container.

## Quick start

Node.js 20 or later.

```bash
npm install -g graph-execution && graph-execution manager
```

It listens on http://127.0.0.1:7420, prints a generated password saved in its data directory, and opens the browser.

**Use the CLI directly.** The same package is the engine you can run without the web app. The minimal run is in the [CLI quick start](packages/graph-execution/README.md#quick-start).

## How it works

1. Connect GitHub or GitLab with a personal access token, then clone a repository into a workspace.
2. Open a terminal in that workspace (Claude Code, Codex, OpenCode, Qwen Code, or a plain shell). Each workspace terminal works in its own git worktree and branch, so that terminal and the runs do not share a folder. Closing one that has commits or uncommitted edits asks **Delete**, **Keep** or **Create PR**.
3. Plan the tasks from a PRD in the terminal. The spec file opens beside the terminal when it is created. **Start run** takes that spec, the tasks folder and the branch to **Start from**.
4. Watch the run live. Independent tasks run at the same time, each agent in its own git worktree. A task that depends on others starts after those have merged. By default a validation gate runs on each task before it merges.
5. After every task has merged, one code reviewer and a live tester judge the whole result, then a fixer handles blockers and majors. That review runs once for the merged graph, not on each task. Human review is off unless you turn it on in Start run, pass `--human-review`, or set `"humanReview": true`.
6. A workspace run leaves its result on `graph/<run-id>` and leaves the checkout as it was. **Create PR** (or **Create MR** on GitLab) pushes that branch and opens the pull request into the branch you pick under **Merge into**. If a step fails, it says why and offers **Retry**. A project run opens one pull request per repo that changed.

Agents run in full-auto mode with your user's permissions unless you run them in a sandbox ([sandboxed runs](apps/graph-manager/README.md#sandboxed-runs)).

## Built by itself

graph-execution is developed with graph-execution. Every feature started as a spec and shipped as a run: the specs are in [`docs/prd/done/`](docs/prd/done/), the task graphs in [`.agents/tasks/`](.agents/tasks/), and the workflow in [`CLAUDE.md`](CLAUDE.md).

## Docs

- [CLI documentation](packages/graph-execution/README.md)
- [Embedding the run graph in another app](packages/graph-execution/README.md#embedding-the-graph)
- [Web app](apps/graph-manager/README.md)
- [Desktop app](apps/graph-manager-desktop/README.md)

## The web app

`graph-execution manager` is the web app. From the browser you connect GitHub or GitLab, clone repositories into workspaces, open terminals, follow every run, and open a pull request when a workspace run is `done`.

The quick start command prints the address it is listening on, then a password line, and opens the browser. With the defaults the address is http://127.0.0.1:7420.

When no password is saved yet, one is generated (24 random bytes, base64url) and written to `password` in the data directory (mode 600). Later starts read that file. Set `GM_PASSWORD` to a non-blank value to choose your own. A blank value counts as unset. A password taken from `GM_PASSWORD` is not written to the file. The flags are `--port`, `--host`, `--data-dir`, `--workspaces-dir`, `--tls-cert`, `--tls-key` and `--no-open`. On Linux, `npm install` compiles `node-pty` and needs Python 3, make and a C++ compiler; macOS and Windows get a prebuilt binary.

On a narrow screen the nav is a top bar with a menu, and a terminal is one pane. On a touch screen, tapping a terminal opens the phone keyboard, with Esc, Tab, Ctrl, the arrow keys and Ctrl-Space above it. Over HTTPS the app can be added to the home screen from Settings → **Install app**. Plain HTTP shows why that install is unavailable. See [HTTPS setup](apps/graph-manager/README.md#https-setup-phones-and-installing-the-app).

A desktop app for macOS and Windows runs the same app on your computer and logs in for you, or connects to a server on another machine. On this computer it uses the data folder `~/.graph-manager`. On the login page, **Switch server** returns to the mode picker. The installers are unsigned. Download the macOS `.dmg` files (arm64 and x64) and the Windows setup `.exe` from [GitHub Releases](https://github.com/romm0109/graph-execution/releases). A push to `main` that changes the version in `packages/graph-execution/package.json` tags `v<version>` and attaches those installers. See the [desktop app](apps/graph-manager-desktop/README.md).

The default data directory and the Docker image are under [Development](#development).

## Automation API

graph-manager has a versioned HTTP API under `/api/v1` for scripts, CI jobs and other services. A client sends markdown (`content`) with an API token. graph-manager starts a run whose first stage plans a spec and tasks from it ([`--content`](packages/graph-execution/README.md#starting-from-plain-content)). The client polls the run, then approves or rejects the plan.

**Token.** In graph-manager open **Settings → API tokens**, enter a name, pick the scopes and press **Create token**. The token (`gmt_…`) is shown once: copy it then. Only its SHA-256 hash is stored. You can also create one with the login cookie: `POST /api/tokens` with `{"name":"ci","scopes":["runs:start","runs:read"]}` answers `201` with the `token` field.

**Start a run, then poll it.** The workspace id is the clone's path with `~` between the parts: `<forge>~<owner>~<repo>`, for example `github~octo~hello` (`GET /api/v1/workspaces` lists them).

```bash
TOKEN=gmt_...
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"content":"# Add a dark mode toggle\n...","refs":[{"ref":"KAN-41","url":"https://…/browse/KAN-41"}],"provider":"claude","openPr":true}' \
  http://127.0.0.1:7420/api/v1/workspaces/github~octo~hello/runs        # 201 {"runId":"gm-…","viewUrl":"/runs/github~octo~hello/gm-…"}
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7420/api/v1/runs/<runId>   # {"runId":"gm-…","status":"planning", …}
curl -s -X POST -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7420/api/v1/runs/<runId>/approve   # needs runs:approve
```

The run goes `planning` → `awaiting-approval` (or `needs-info`, with the planner's questions in `questions`) → `running` → `applied`. A planned run also waits on graph-manager's **Approvals** page. By default the run starts in a Docker sandbox (`"sandbox": false` runs it on the server). With `"openPr": true` graph-manager opens the pull request once the run is `applied`.

The scopes, every endpoint, the run object and the extension slot (`GM_EXTENSIONS`) are in [graph-manager's README](apps/graph-manager/README.md#automation-api).

## Development

This repository is an npm workspaces monorepo.

| Workspace | What it is |
| --- | --- |
| [`packages/graph-execution`](packages/graph-execution/README.md) | The CLI engine, published to npm as `graph-execution` |
| [`apps/graph-manager`](apps/graph-manager/README.md) | The web app source, shipped inside the `graph-execution` npm package (`graph-execution manager`) and as a Docker image |
| [`apps/graph-manager-desktop`](apps/graph-manager-desktop/README.md) | The Electron desktop app for macOS and Windows: local mode with the bundled server, or remote mode against a server on another machine |
| [`apps/site`](apps/site/README.md) | The [graph-execution.com](https://graph-execution.com) landing site (Astro, static) |

`graph-execution manager` keeps its data in `~/.graph-manager` unless `GM_DATA_DIR` or `--data-dir` is set. The generated password is `~/.graph-manager/password`. Repositories are cloned under `~/graph-manager-workspaces` unless `GM_WORKSPACES_DIR` or `--workspaces-dir` is set.

The web app also ships as one Docker image, built from this repo:

```bash
docker build -f apps/graph-manager/Dockerfile -t graph-manager:dev .
docker run -d -e GM_PASSWORD='choose-a-password' -p 127.0.0.1:7420:7420 \
  -v gm-data:/data -v gm-workspaces:/workspaces graph-manager:dev
```

See [`apps/graph-manager/README.md`](apps/graph-manager/README.md) for configuration, setup, sandboxed runs and the security notes.

Run these at the repository root:

```bash
npm ci                              # install all workspaces
npm run typecheck                   # runs the build below, then type-checks every workspace
npm run lint                        # eslint over the whole repo
npm test                            # every workspace's tests
npm run build                       # build the engine, then the web app, then copy it into the engine's dist/manager
npm run build -w graph-execution    # build the engine into packages/graph-execution/dist
```

After a build, run the CLI from the root with `node packages/graph-execution/dist/cli.js`. `node packages/graph-execution/dist/cli.js manager` needs the full `npm run build`: an engine build on its own removes `dist/manager`, and the command then exits 2 with `graph-manager is not part of this build: run npm run build at the repository root`.

Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT, see [LICENSE](LICENSE). Contributions are accepted under the [Contributor License Agreement](CLA.md).
