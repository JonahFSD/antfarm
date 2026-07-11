#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createClient } from "@supabase/supabase-js";
import { config as loadEnv } from "dotenv";
import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

// Load mcp-server/.env explicitly (not process cwd) since Claude Code /
// Cowork may launch this from an arbitrary working directory.
loadEnv({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), ".env") });

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase =
  SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
    : null;

if (!supabase) {
  console.error(
    "[antfarm-engine] warning: missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in mcp-server/.env. " +
      "dispatch_* / get_job / list_jobs / approve_job tools will report this error when called."
  );
}

function requireSupabase() {
  if (!supabase) {
    return {
      content: [
        {
          type: "text",
          text: "Supabase is not configured — set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in mcp-server/.env (see .env.example).",
        },
      ],
    };
  }
  return null;
}

function textResult(value) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

const ANTFARM_BIN =
  process.env.ANTFARM_BIN ||
  "/Users/connordore/Desktop/antfarm/src-tauri/target/release/ant-farm";
const AGENTS_DIR = path.join(os.homedir(), "Desktop", "antfarm-memory", "agents");
const EXEC_OPTS = { maxBuffer: 50 * 1024 * 1024, timeout: 1200000 };

// Default task for an audit when the caller omits one. jobs.task is NOT NULL,
// so dispatch_audit always inserts a task; kept in sync with the `audit`
// subcommand default in src-tauri/src/main.rs.
const DEFAULT_AUDIT_TASK =
  "run a full read-only foundational audit of this repo and return a ranked findings report.";

if (!fs.existsSync(ANTFARM_BIN)) {
  console.error(
    `[antfarm-engine] warning: binary not found at ${ANTFARM_BIN} (set ANTFARM_BIN to override). Tools will report this error when called.`
  );
}

function expandTilde(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

// Mirrors resolve_cli_repo in src-tauri/src/main.rs: absolute/~ paths are used
// as-is, a bare name resolves under ~/Desktop/<name>.
function resolveRepo(value) {
  const raw =
    value.startsWith("/") || value.startsWith("~")
      ? value
      : path.join(os.homedir(), "Desktop", value);
  return expandTilde(raw);
}

// The CLI prints the result to stdout and diagnostics + the NEEDS YOU reason
// to stderr, exiting 0 on success and 1 on NEEDS YOU/error. Both are valid
// outcomes the caller must see, so this never throws.
async function runBin(args) {
  if (!fs.existsSync(ANTFARM_BIN)) {
    return {
      content: [
        {
          type: "text",
          text: `antfarm binary not found at ${ANTFARM_BIN}. Set ANTFARM_BIN or build it: cd src-tauri && cargo build --release.`,
        },
      ],
    };
  }
  try {
    const { stdout } = await execFileAsync(ANTFARM_BIN, args, EXEC_OPTS);
    return { content: [{ type: "text", text: stdout || "(no output)" }] };
  } catch (err) {
    const text = (err.stderr && err.stderr.trim()) || err.message || "unknown error";
    return { content: [{ type: "text", text }] };
  }
}

const server = new McpServer({ name: "antfarm-engine", version: "1.0.0" });

server.tool(
  "forge_run_pod",
  "Run the Forge Planner/Builder/Reviewer pod loop on a coding task in a repo. " +
    "COMMITS LOCALLY ONLY — it never pushes. On success it leaves a local commit " +
    "with the diff for human review; call approve_and_push afterward to publish. " +
    "May return NEEDS YOU if the pod gets stuck and needs human input — that is a " +
    "normal outcome, not a failure.",
  {
    repo: z.string().describe("Repo name (resolved under ~/Desktop/<name>) or an absolute/~ path"),
    task: z.string().describe("The coding task for the pod to complete"),
  },
  async ({ repo, task }) => runBin(["forge", task, "--repo", repo])
);

server.tool(
  "forge_run_spec",
  "Run spec mode: auto-decomposes a broader scope into items and runs the pod loop " +
    "on each, COMMITTING EACH GREEN ITEM LOCALLY ONLY — it never pushes. Use for " +
    "larger units of work that benefit from being broken down. Review the local " +
    "commits, then call approve_and_push to publish.",
  {
    repo: z.string().describe("Repo name (resolved under ~/Desktop/<name>) or an absolute/~ path"),
    scope: z.string().describe("The broader scope to decompose and implement"),
  },
  async ({ repo, scope }) => runBin(["spec", scope, "--repo", repo])
);

server.tool(
  "delegate_agent",
  "Delegate a task to a read/connector agent (jack, clerk, scout, scribe, pulitzer, " +
    "scholar) for a single response, e.g. research, drafting, or analysis — not code " +
    "writes. Use forge_run_pod for code changes; the builder agent cannot be " +
    "delegated to directly.",
  {
    agent: z.string().describe("Agent id, e.g. jack, clerk, scout, scribe, pulitzer, scholar"),
    task: z.string().describe("The task or question for the agent"),
  },
  async ({ agent, task }) => runBin(["delegate", agent, task])
);

server.tool(
  "list_agents",
  "List the available antfarm agents (id, role, and description) read from local " +
    "agent.json files. Pure local file read, no CLI call.",
  {},
  async () => {
    let entries;
    try {
      entries = fs.readdirSync(AGENTS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch (err) {
      return {
        content: [{ type: "text", text: `could not read agents dir ${AGENTS_DIR}: ${err.message}` }],
      };
    }
    const agents = [];
    for (const entry of entries) {
      const jsonPath = path.join(AGENTS_DIR, entry.name, "agent.json");
      try {
        const data = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
        agents.push({
          id: entry.name,
          role: data.role ?? null,
          description: data.description ?? data.one_liner ?? null,
        });
      } catch {
        // skip folders without a readable agent.json
      }
    }
    return { content: [{ type: "text", text: JSON.stringify(agents, null, 2) }] };
  }
);

server.tool(
  "approve_and_push",
  "Push the local commits made by forge_run_pod / forge_run_spec to origin. This is " +
    "the ONLY tool that publishes — call it only after the human has reviewed the " +
    "local diff and approves.",
  {
    repo: z.string().describe("Repo name (resolved under ~/Desktop/<name>) or an absolute/~ path"),
  },
  async ({ repo }) => {
    const resolved = resolveRepo(repo);
    if (!fs.existsSync(resolved)) {
      return { content: [{ type: "text", text: `repo not found: ${resolved}` }] };
    }
    try {
      const { stdout, stderr } = await execFileAsync("git", ["-C", resolved, "push"], EXEC_OPTS);
      return {
        content: [{ type: "text", text: [stdout, stderr].filter(Boolean).join("\n") || "(pushed, no output)" }],
      };
    } catch (err) {
      const text = [err.stdout, err.stderr].filter(Boolean).join("\n") || err.message;
      return { content: [{ type: "text", text }] };
    }
  }
);

// --- Async dispatch tools -------------------------------------------------
// These insert/read the Supabase `jobs` table only — they never shell the
// antfarm binary and never wait for a job to finish. The Mac poller
// (engine-queue/poller) claims queued jobs and runs them in the background.

server.tool(
  "dispatch_forge",
  "Queue a Forge Planner/Builder/Reviewer pod run for a coding task. Returns " +
    "immediately with a job id — the job runs in the BACKGROUND via the Mac poller, " +
    "not in this call. The pod COMMITS LOCALLY ONLY and never pushes. Poll progress " +
    "with get_job, then call approve_job (the poller pushes once you do).",
  {
    repo: z.string().describe("Repo name (resolved under ~/Desktop/<name>) or an absolute/~ path"),
    task: z.string().describe("The coding task for the pod to complete"),
  },
  async ({ repo, task }) => {
    const notReady = requireSupabase();
    if (notReady) return notReady;
    const { data, error } = await supabase
      .from("jobs")
      .insert({ repo, kind: "forge", task, status: "queued" })
      .select("id")
      .single();
    if (error) return textResult(`failed to queue job: ${error.message}`);
    return textResult({ id: data.id, status: "queued" });
  }
);

server.tool(
  "dispatch_spec",
  "Queue a spec-mode run that auto-decomposes a broader scope into items and runs " +
    "the pod loop on each. Returns immediately with a job id — the job runs in the " +
    "BACKGROUND via the Mac poller, not in this call. Each green item is COMMITTED " +
    "LOCALLY ONLY and never pushed. Poll progress with get_job, then call approve_job " +
    "(the poller pushes once you do).",
  {
    repo: z.string().describe("Repo name (resolved under ~/Desktop/<name>) or an absolute/~ path"),
    scope: z.string().describe("The broader scope to decompose and implement"),
  },
  async ({ repo, scope }) => {
    const notReady = requireSupabase();
    if (notReady) return notReady;
    const { data, error } = await supabase
      .from("jobs")
      .insert({ repo, kind: "spec", task: scope, status: "queued" })
      .select("id")
      .single();
    if (error) return textResult(`failed to queue job: ${error.message}`);
    return textResult({ id: data.id, status: "queued" });
  }
);

server.tool(
  "dispatch_delegate",
  "Queue a task for a read/connector agent (jack, clerk, scout, scribe, pulitzer, " +
    "scholar) — research, drafting, or analysis, not code writes. Returns immediately " +
    "with a job id — the job runs in the BACKGROUND via the Mac poller, not in this " +
    "call. Delegate jobs don't touch a repo, so there is nothing to approve/push; poll " +
    "the result with get_job.",
  {
    agent: z.string().describe("Agent id, e.g. jack, clerk, scout, scribe, pulitzer, scholar"),
    task: z.string().describe("The task or question for the agent"),
  },
  async ({ agent, task }) => {
    const notReady = requireSupabase();
    if (notReady) return notReady;
    const { data, error } = await supabase
      .from("jobs")
      .insert({ repo: "-", kind: "delegate", agent, task, status: "queued" })
      .select("id")
      .single();
    if (error) return textResult(`failed to queue job: ${error.message}`);
    return textResult({ id: data.id, status: "queued" });
  }
);

server.tool(
  "dispatch_audit",
  "Queue a READ-ONLY repo audit: runs the vault Auditor agent against the repo and " +
    "returns a ranked, evidence-backed findings report. Returns immediately with a job " +
    "id — the job runs in the BACKGROUND via the Mac poller, not in this call. Audits " +
    "change NOTHING (no writes, commits, or pushes), so there is nothing to " +
    "approve/push; poll the report with get_job (it lands in result_summary).",
  {
    repo: z.string().describe("Repo name (resolved under ~/Desktop/<name>) or an absolute/~ path"),
    task: z
      .string()
      .optional()
      .describe("Optional audit focus; defaults to a full read-only foundational audit"),
  },
  async ({ repo, task }) => {
    const notReady = requireSupabase();
    if (notReady) return notReady;
    const { data, error } = await supabase
      .from("jobs")
      .insert({
        repo,
        kind: "audit",
        task: task && task.trim() ? task : DEFAULT_AUDIT_TASK,
        status: "queued",
      })
      .select("id")
      .single();
    if (error) return textResult(`failed to queue job: ${error.message}`);
    return textResult({ id: data.id, status: "queued" });
  }
);

server.tool(
  "get_job",
  "Look up the status of a job dispatched via dispatch_forge / dispatch_spec / " +
    "dispatch_delegate. Pure Supabase read, no CLI call.",
  {
    id: z.string().describe("The job id returned by a dispatch_* tool"),
  },
  async ({ id }) => {
    const notReady = requireSupabase();
    if (notReady) return notReady;
    const { data, error } = await supabase
      .from("jobs")
      .select("status, current_phase, steps, result_summary, reviewer_note, diff, commit_hash, error")
      .eq("id", id)
      .maybeSingle();
    if (error) return textResult(`failed to fetch job ${id}: ${error.message}`);
    if (!data) return textResult(`no job found with id ${id}`);
    return textResult(data);
  }
);

server.tool(
  "list_jobs",
  "List recent jobs (dispatched or otherwise) with id, kind, repo, status, a " +
    "truncated task, and created_at. Pure Supabase read, no CLI call.",
  {
    limit: z.number().int().positive().max(100).optional().describe("Max jobs to return (default 15)"),
  },
  async ({ limit }) => {
    const notReady = requireSupabase();
    if (notReady) return notReady;
    const { data, error } = await supabase
      .from("jobs")
      .select("id, kind, repo, status, task, created_at")
      .order("created_at", { ascending: false })
      .limit(limit ?? 15);
    if (error) return textResult(`failed to list jobs: ${error.message}`);
    const jobs = (data || []).map((j) => ({
      ...j,
      task: j.task && j.task.length > 120 ? `${j.task.slice(0, 120)}…` : j.task,
    }));
    return textResult(jobs);
  }
);

server.tool(
  "approve_job",
  "Approve a job dispatched via dispatch_forge / dispatch_spec so the Mac poller " +
    "pushes its local commit(s) to origin on its next tick. Only call this after the " +
    "human has reviewed the diff (e.g. via get_job).",
  {
    id: z.string().describe("The job id to approve"),
  },
  async ({ id }) => {
    const notReady = requireSupabase();
    if (notReady) return notReady;
    const { data, error } = await supabase
      .from("jobs")
      .update({ status: "approved" })
      .eq("id", id)
      .select("id, status")
      .maybeSingle();
    if (error) return textResult(`failed to approve job ${id}: ${error.message}`);
    if (!data) return textResult(`no job found with id ${id}`);
    return textResult(`job ${data.id} approved — the poller will push it shortly.`);
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
