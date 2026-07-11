# antfarm-engine MCP server

Local stdio MCP server that wraps the `ant-farm` headless CLI so Claude Code
and Cowork can trigger the Forge agent crew as native tools, with no GUI and
no networking.

## What it exposes

### Blocking tools (run the CLI in-process, wait for it to finish)

- `forge_run_pod { repo, task }` — runs the Planner/Builder/Reviewer pod loop. Commits locally only, never pushes.
- `forge_run_spec { repo, scope }` — auto-decomposes a scope and runs the pod loop per item. Commits locally only, never pushes.
- `delegate_agent { agent, task }` — runs a single read/connector agent (jack, clerk, scout, scribe, pulitzer, scholar).
- `list_agents {}` — lists agents from `~/Desktop/antfarm-memory/agents/*/agent.json`. Pure file read, no CLI call.
- `approve_and_push { repo }` — pushes local commit(s) via `git push` directly. Run this after reviewing the local commit(s) from `forge_run_pod` / `forge_run_spec`.

### Async dispatch tools (seamless dispatch — insert/read the queue, never block)

These write to the same `antfarm-queue` `jobs` table used by the Console app.
They never shell the `ant-farm` binary and never wait — they just insert or
read a row and return immediately. The Mac poller (`engine-queue/poller`,
which runs jobs concurrently) picks up queued jobs in the background, runs
them, and commits locally; it never pushes until you call `approve_job`.

- `dispatch_forge { repo, task }` — queues a Forge pod run. Returns a job id immediately; the pod runs in the background via the poller and commits locally only.
- `dispatch_spec { repo, scope }` — queues a spec-mode run. Returns a job id immediately; each item runs in the background via the poller and commits locally only.
- `dispatch_delegate { agent, task }` — queues a delegate-agent task. Returns a job id immediately; runs in the background via the poller.
- `get_job { id }` — reads a job's status, current_phase, steps, result_summary, reviewer_note, diff, commit_hash, error. Pure Supabase read.
- `list_jobs { limit? }` — lists recent jobs (id, kind, repo, status, truncated task, created_at). Default limit 15.
- `approve_job { id }` — sets a job's status to `approved`; the poller pushes it to origin on its next tick. This is the async equivalent of `approve_and_push`.

## Setup

```
cd ~/Desktop/antfarm/src-tauri
cargo build --release
cd ../mcp-server
npm install
```

The server reads `ANTFARM_BIN` to locate the CLI binary, defaulting to
`/Users/connordore/Desktop/antfarm/src-tauri/target/release/ant-farm`. If the
binary is missing at startup the server still starts; each blocking tool call
reports the missing-binary error instead of crashing.

### `.env`

The `dispatch_*` / `get_job` / `list_jobs` / `approve_job` tools need Supabase
credentials to reach the `antfarm-queue` `jobs` table — the same project the
poller uses. Copy `.env.example` to `.env` and fill in the same values as
`engine-queue/poller/.env`:

```
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
```

`.env` is gitignored. If it's missing or incomplete, the server still starts;
those tools report a clear "not configured" error instead of crashing, and
the blocking tools above are unaffected.

## Register with Claude Code

```
claude mcp add antfarm-engine -- node /Users/connordore/Desktop/antfarm/mcp-server/index.mjs
```

## Register with Cowork desktop

Add an MCP server entry with:

```
command: node
args: ["/Users/connordore/Desktop/antfarm/mcp-server/index.mjs"]
```
