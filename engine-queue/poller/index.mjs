#!/usr/bin/env node
import "dotenv/config";
import { createClient } from "@supabase/supabase-js";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANTFARM_BIN =
  process.env.ANTFARM_BIN ||
  "/Users/connordore/Desktop/antfarm/src-tauri/target/release/ant-farm";
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 5000;
// Pods run in isolated worktrees now (see pod.rs), so multiple forge/spec/
// delegate jobs can build concurrently without clobbering each other. Small
// default to protect the Mac and Claude rate limits — concurrent agent
// processes multiply both.
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT) || 2);

// Chat (Agents tab): how far back to pull prior messages as context, and how
// long messages live before periodic cleanup deletes them.
const CHAT_MEMORY_HOURS = Number(process.env.CHAT_MEMORY_HOURS) || 12;
const CHAT_RETENTION_DAYS = Number(process.env.CHAT_RETENTION_DAYS) || 3;

// Roots scanned for git repos that get published to the `repos` table so the
// console can show a dropdown. Override with REPO_ROOTS (comma-separated).
const REPO_ROOTS = (process.env.REPO_ROOTS || path.join(os.homedir(), "Desktop"))
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const REPO_SCAN_INTERVAL_MS = 60000;

// Friendly labels shown in the dropdown, and name aliases so "roastlytics"
// resolves to the roast-dash folder. Extend freely.
const REPO_LABELS = {
  "roast-dash": "Roastlytics",
  antfarm: "Antfarm",
  "antfarm-write-test": "Antfarm Test",
  "connordore-com": "connordore.com",
};
const REPO_ALIASES = { roastlytics: "roast-dash" };

// Nightly read-only audit sweep — the FIND stage of the overnight loop. Once per
// day around 03:00 local, enqueue one kind="audit" job per repo listed in
// engine-queue/sweep-repos.json. Audits are read-only (no fix, no push), so this
// is safe to run unattended.
const SWEEP_REPOS_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "sweep-repos.json"
);
const SWEEP_HOUR = 3; // 03:00 local
const SWEEP_DEDUPE_HOURS = 20; // skip a repo already enqueued within this window
const SWEEP_CHECK_INTERVAL_MS = 15 * 60 * 1000; // re-check the clock every 15 min

// Default audit task, kept in sync with the `audit` subcommand
// (src-tauri/src/main.rs) and dispatch_audit (mcp-server). jobs.task is NOT
// NULL, so the sweep always inserts a task.
const DEFAULT_AUDIT_TASK =
  "run a full read-only foundational audit of this repo and return a ranked findings report.";

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("[antfarm-poller] missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

// Short, bounded helper calls (git push, chat delegate) keep this 20-min timeout.
const EXEC_OPTS = { maxBuffer: 50 * 1024 * 1024, timeout: 1200000 };

// Long-running spec/forge/audit dispatches must NOT inherit that 20-min timeout.
// A multi-item spec batch (decompose plus 7-12 min per item) blows past 20 min,
// and the old shared timeout SIGTERM-killed the whole run mid-item-1 every night.
// These are backstops that should only fire on a genuinely hung process, never on
// a legitimately long batch. Kills deliver SIGTERM, which the close handler turns
// into a "timeout" outcome (not "error") so already-committed items are preserved.
const DISPATCH_TIMEOUT_MS = {
  spec: 6 * 60 * 60 * 1000,  // 6h  - multi-item batches
  forge: 2 * 60 * 60 * 1000, // 2h  - single pod loop, up to MAX_ROUNDS
  audit: 90 * 60 * 1000,     // 90m - read-only, single agent, five passes
};
const DEFAULT_DISPATCH_TIMEOUT_MS = 3 * 60 * 60 * 1000; // 3h backstop

function log(...parts) {
  console.error(`[${new Date().toISOString()}]`, ...parts);
}

function expandTilde(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

// Mirrors resolve_cli_repo in src-tauri/src/main.rs: absolute/~ paths are used
// as-is, a bare name resolves under ~/Desktop/<name>. Also applies friendly
// aliases (e.g. "roastlytics" -> "roast-dash") before resolving.
function resolveRepo(value) {
  const trimmed = (value || "").trim();
  const aliased = REPO_ALIASES[trimmed.toLowerCase()] || trimmed;
  const raw =
    aliased.startsWith("/") || aliased.startsWith("~")
      ? aliased
      : path.join(os.homedir(), "Desktop", aliased);
  return expandTilde(raw);
}

// Scan the configured roots for git repos and publish them to the `repos`
// table so the console can offer a dropdown instead of free-text entry.
function findRepos() {
  const found = [];
  for (const root of REPO_ROOTS) {
    const dir = expandTilde(root);
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (fs.existsSync(path.join(full, ".git"))) {
        found.push({ name: e.name, path: full, label: REPO_LABELS[e.name] || e.name });
      }
    }
  }
  return found;
}

async function publishRepos() {
  const repos = findRepos();
  if (!repos.length) return;
  const rows = repos.map((r) => ({ ...r, updated_at: new Date().toISOString() }));
  const { error } = await supabase.from("repos").upsert(rows, { onConflict: "name" });
  if (error) log("repo publish failed:", error.message);
  else log(`published ${rows.length} repos`);
}

// Best-effort scrape of the antfarm CLI's stdout for forge runs. See
// run_cli's "forge" branch in src-tauri/src/main.rs for the exact format:
// "Committed locally: <hash>\n\nCommit message: ...\n\nReviewer note:\n<note>\n\nDiff:\n<diff>"
function parseForgeOutput(stdout) {
  let commitHash = null;
  let reviewerNote = null;
  let diff = null;

  const commitMatch = stdout.match(/Committed locally:\s*([^\n]+)/);
  if (commitMatch) commitHash = commitMatch[1].trim();

  const noteIdx = stdout.indexOf("Reviewer note:");
  const diffIdx = stdout.indexOf("Diff:");
  if (noteIdx !== -1) {
    const noteEnd = diffIdx !== -1 ? diffIdx : stdout.length;
    reviewerNote = stdout.slice(noteIdx + "Reviewer note:".length, noteEnd).trim();
  }
  if (diffIdx !== -1) {
    diff = stdout.slice(diffIdx + "Diff:".length).trim();
  }

  return { commitHash, reviewerNote, diff };
}

// Deletes messages older than CHAT_RETENTION_DAYS so the Agents tab's chat
// memory stays short-lived. Run on the same interval as the repo scan.
async function cleanupMessages() {
  const cutoff = new Date(Date.now() - CHAT_RETENTION_DAYS * 86400 * 1000).toISOString();
  const { error } = await supabase.from("messages").delete().lt("created_at", cutoff);
  if (error) log("message cleanup failed:", error.message);
}

// Read the sweep list (array of repo names) from engine-queue/sweep-repos.json.
// A missing file just means no sweep; anything else is logged and treated as empty.
function loadSweepRepos() {
  try {
    const list = JSON.parse(fs.readFileSync(SWEEP_REPOS_PATH, "utf8"));
    return Array.isArray(list) ? list.filter((r) => typeof r === "string" && r.trim()) : [];
  } catch (e) {
    if (e.code !== "ENOENT") log("sweep list read failed:", e.message);
    return [];
  }
}

// Enqueue one read-only audit per swept repo, once per day around 03:00 local.
// Only acts during the SWEEP_HOUR; the 20h dedupe window means the handful of
// checks that land inside that hour enqueue at most once, and a restart later
// the same day won't re-book. Repos audited manually in the last 20h are skipped
// too. Read-only, so there is no fix/push behavior here.
async function runNightlySweep() {
  const now = new Date();
  if (now.getHours() !== SWEEP_HOUR) return;
  const repos = loadSweepRepos();
  if (!repos.length) return;
  const cutoff = new Date(Date.now() - SWEEP_DEDUPE_HOURS * 3600 * 1000).toISOString();
  for (const repo of repos) {
    const { data: recent, error } = await supabase
      .from("jobs")
      .select("id")
      .eq("kind", "audit")
      .eq("repo", repo)
      .gte("created_at", cutoff)
      .limit(1);
    if (error) {
      log(`sweep dedupe query failed for ${repo}:`, error.message);
      continue;
    }
    if (recent && recent.length) continue; // already enqueued within the window
    const { data, error: insErr } = await supabase
      .from("jobs")
      .insert({ repo, kind: "audit", task: DEFAULT_AUDIT_TASK, status: "queued" })
      .select("id")
      .single();
    if (insErr) {
      log(`sweep enqueue failed for ${repo}:`, insErr.message);
      continue;
    }
    log(`nightly sweep: enqueued audit ${data.id} for ${repo}`);
  }
}

// Event-driven desktop notification. The poller is the process that knows the
// exact instant a job reaches a terminal state, so the ping fires from here —
// no polling timer, no wasted Claude sessions. macOS `osascript` is built in.
async function notify(subtitle, message) {
  try {
    const safeSub = String(subtitle).replace(/["\\]/g, " ").slice(0, 80);
    const safeMsg = String(message).replace(/["\\]/g, " ").slice(0, 180);
    await execFileAsync("osascript", [
      "-e",
      `display notification "${safeMsg}" with title "Antfarm" subtitle "${safeSub}" sound name "Glass"`,
    ]);
  } catch (e) {
    log("notify failed:", e.message);
  }
}

// Terminal statuses worth a desktop ping, with the human-readable label.
const NOTIFY_LABELS = {
  done: "ready to review",
  error: "failed",
  needs_you: "needs your input",
  pushed: "pushed live",
  timeout: "timed out",
};

async function setJob(id, fields) {
  const { error } = await supabase.from("jobs").update(fields).eq("id", id);
  if (error) {
    log(`failed to update job ${id}:`, error.message);
    return;
  }
  const label = fields.status && NOTIFY_LABELS[fields.status];
  if (!label) return;
  try {
    const { data } = await supabase
      .from("jobs")
      .select("repo,task,kind")
      .eq("id", id)
      .single();
    // Only ping for code jobs — chat replies from the phone shouldn't buzz the desk.
    if (!data || data.kind === "chat") return;
    const repo = data.repo && data.repo !== "-" ? data.repo : data.kind || "job";
    await notify(`${repo}: ${label}`, data.task || "");
  } catch (e) {
    log("notify lookup failed:", e.message);
  }
}

async function processApproval() {
  const { data: rows, error } = await supabase
    .from("jobs")
    .select("*")
    .eq("status", "approved")
    .order("created_at", { ascending: true })
    .limit(1);

  if (error) {
    log("approval query failed:", error.message);
    return false;
  }
  const job = rows && rows[0];
  if (!job) return false;

  const repoPath = resolveRepo(job.repo);
  log(`job ${job.id} [${job.kind}] repo=${job.repo} -> pushing`);

  try {
    await execFileAsync("git", ["-C", repoPath, "push"], EXEC_OPTS);
    await setJob(job.id, { status: "pushed" });
    log(`job ${job.id} -> pushed`);
  } catch (err) {
    const text = (err.stderr && err.stderr.trim()) || err.message || "unknown push error";
    await setJob(job.id, { status: "error", error: text });
    log(`job ${job.id} -> error (push failed): ${text}`);
  }

  return true;
}

// Atomically claims one queued job, optionally filtered by kind. Several
// concurrent claim attempts (one per open pool slot) can race to grab from
// the same small candidate batch — a plain select-then-update would let two
// slots both pick up the same row, so the actual claim is a conditional
// update (status='queued' -> 'running' only if it's still 'queued'), which
// Postgres resolves atomically. A candidate that loses the race just falls
// through to the next one.
async function tryClaimJob(kind) {
  let query = supabase
    .from("jobs")
    .select("id")
    .eq("status", "queued")
    .order("created_at", { ascending: true })
    .limit(5);
  if (kind) query = query.eq("kind", kind);

  const { data: candidates, error } = await query;
  if (error) {
    log(`${kind || "queued"} query failed:`, error.message);
    return null;
  }

  for (const row of candidates || []) {
    const { data: claimed, error: claimError } = await supabase
      .from("jobs")
      .update({ status: "running" })
      .eq("id", row.id)
      .eq("status", "queued")
      .select()
      .maybeSingle();
    if (claimError) {
      log(`failed to claim job ${row.id}:`, claimError.message);
      continue;
    }
    if (claimed) return claimed;
    // else: another slot claimed it between our select and update — try the next candidate.
  }
  return null;
}

// Chat jobs (Agents tab) are claimed ahead of forge/spec/delegate so
// conversation stays snappy even when long pod/spec runs are already using
// up the pool's other slots.
async function runChatJob(job) {
  log(`job ${job.id} [chat] agent=${job.agent} -> running`);

  const sinceIso = new Date(Date.now() - CHAT_MEMORY_HOURS * 3600 * 1000).toISOString();
  const { data: history, error: historyError } = await supabase
    .from("messages")
    .select("*")
    .eq("agent", job.agent)
    .gte("created_at", sinceIso)
    .order("created_at", { ascending: true });

  if (historyError) {
    await setJob(job.id, { status: "error", error: historyError.message });
    log(`job ${job.id} -> error (history fetch failed): ${historyError.message}`);
    return;
  }

  const transcript = (history || [])
    .map((m) => `${m.role === "user" ? "User" : job.agent}: ${m.content}`)
    .join("\n\n");

  try {
    const { stdout } = await execFileAsync(ANTFARM_BIN, ["delegate", job.agent, transcript], EXEC_OPTS);
    const reply = stdout.trim();
    await supabase.from("messages").insert({ agent: job.agent, role: "assistant", content: reply });
    await setJob(job.id, { status: "done", result_summary: reply });
    log(`job ${job.id} -> done`);
  } catch (err) {
    const text = (err.stderr && err.stderr.trim()) || err.message || "unknown error";
    await supabase.from("messages").insert({ agent: job.agent, role: "assistant", content: text });
    await setJob(job.id, { status: "error", error: text });
    log(`job ${job.id} -> error: ${text}`);
  }
}

async function runQueuedJob(job) {
  log(`job ${job.id} [${job.kind}] repo=${job.repo} -> running`);

  let args;
  if (job.kind === "forge") {
    args = ["forge", job.task, "--repo", job.repo];
  } else if (job.kind === "spec") {
    args = ["spec", job.task, "--repo", job.repo];
  } else if (job.kind === "delegate") {
    args = ["delegate", job.agent, job.task];
  } else if (job.kind === "audit") {
    // Read-only, repo-aware auditor run. task is NOT NULL in the jobs table, so
    // it is always present (the sweep + dispatch_audit default it when omitted).
    args = ["audit", job.task, "--repo", job.repo];
  } else {
    await setJob(job.id, { status: "error", error: `unknown job kind: ${job.kind}` });
    log(`job ${job.id} -> error (unknown kind ${job.kind})`);
    return;
  }

  try {
    const { code, signal, stdout, stderr } = await runAntfarmStreamed(args, job.id, job.kind);
    if (signal) {
      // Killed by the dispatch backstop (a genuinely hung run), NOT a normal
      // failure. Record it as "timeout" and keep stdout so any items already
      // committed to branches this run stay visible; git keeps the commits.
      await setJob(job.id, {
        status: "timeout",
        result_summary: stdout,
        error: `dispatch killed by ${signal} after the ${job.kind} backstop`,
        current_phase: "timeout",
      });
      log(`job ${job.id} -> timeout (killed by ${signal})`);
    } else if (code === 0) {
      if (job.kind === "audit") {
        // Audits change nothing, so there is no commit or diff to parse. The full
        // stdout IS the findings report, so store it verbatim as the summary.
        await setJob(job.id, { status: "done", result_summary: stdout, current_phase: "done" });
      } else {
        const { commitHash, reviewerNote, diff } = parseForgeOutput(stdout);
        await setJob(job.id, {
          status: "done",
          result_summary: stdout,
          commit_hash: commitHash,
          reviewer_note: reviewerNote,
          diff,
          current_phase: "done",
        });
      }
      log(`job ${job.id} -> done`);
    } else if (stderr.includes("HALTED_NEEDS_YOU")) {
      // Exact final marker printed by the CLI only when a run genuinely stops for
      // a human (see main.rs). Keying off this instead of the substring "NEEDS
      // YOU" stops a batch that merely CONTAINS a flagged migration item from
      // being mislabeled needs_you.
      await setJob(job.id, { status: "needs_you", result_summary: stderr });
      log(`job ${job.id} -> needs_you`);
    } else {
      const text = stderr || `antfarm exited with code ${code}`;
      await setJob(job.id, { status: "error", error: text });
      log(`job ${job.id} -> error: ${text}`);
    }
  } catch (err) {
    const text = err.message || "unknown error";
    await setJob(job.id, { status: "error", error: text });
    log(`job ${job.id} -> error: ${text}`);
  }
}

// Pool of currently in-flight job runs (chat + forge/spec/delegate combined),
// capped at MAX_CONCURRENT. Each entry is a promise that resolves when that
// job finishes; the per-job try/catch above means a failing job just updates
// its own row to "error" — it never rejects, so a bug that somehow escapes it
// is caught here too rather than becoming an unhandled rejection that could
// take down the poller.
const activeJobs = new Set();

function launchJob(job, runner) {
  const p = runner(job).catch((err) => {
    log(`job ${job.id} -> unexpected error: ${err.message || err}`);
  });
  activeJobs.add(p);
  p.finally(() => activeJobs.delete(p));
}

// Fills open pool slots with newly claimed jobs — chat jobs first (so
// conversation stays snappy), then forge/spec/delegate. Stops as soon as the
// pool is full or there's nothing left to claim.
async function fillJobSlots() {
  while (activeJobs.size < MAX_CONCURRENT) {
    const chatJob = await tryClaimJob("chat");
    if (chatJob) {
      launchJob(chatJob, runChatJob);
      continue;
    }
    const job = await tryClaimJob();
    if (job) {
      launchJob(job, runQueuedJob);
      continue;
    }
    break; // nothing queued right now
  }
}

// Spawns the antfarm binary and streams stderr line-by-line, watching for
// "[STEP]\t<phase>\t<text>" lines emitted by pod.rs/spec.rs so the console's
// current_phase/steps columns update live while the job runs.
function runAntfarmStreamed(args, jobId, kind) {
  return new Promise((resolve, reject) => {
    // Generous per-kind backstop instead of the 20-min EXEC_OPTS timeout. spawn
    // kills with SIGTERM on expiry, which surfaces as `signal` in the close event.
    const timeout = DISPATCH_TIMEOUT_MS[kind] || DEFAULT_DISPATCH_TIMEOUT_MS;
    const child = spawn(ANTFARM_BIN, args, { timeout, killSignal: "SIGTERM" });

    let stdout = "";
    let stderr = "";
    let stderrBuf = "";
    const steps = [];

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      stderrBuf += text;
      const lines = stderrBuf.split("\n");
      stderrBuf = lines.pop();
      for (const line of lines) {
        const match = line.match(/^\[STEP\]\t([^\t]*)\t(.*)$/);
        if (!match) continue;
        const [, phase, stepText] = match;
        steps.push({ phase, text: stepText, ts: new Date().toISOString() });
        supabase
          .from("jobs")
          .update({ current_phase: phase, steps })
          .eq("id", jobId)
          .then(({ error }) => {
            if (error) log(`failed to update job ${jobId} step:`, error.message);
          });
      }
    });

    child.on("error", (err) => reject(err));
    // signal is set when the process was killed - here, only by the backstop
    // timeout above (SIGTERM). runQueuedJob keys off it to mark the job "timeout"
    // rather than "error", so items already committed to branches are preserved.
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function tick() {
  // Approvals first, every tick — pushes are a single fast `git push`, so
  // there's no reason to let them wait behind job-slot filling.
  try {
    await processApproval();
  } catch (err) {
    log("unexpected error in poll tick (approval):", err.message || err);
  }

  // Launching a job here means claiming it and kicking off its promise —
  // fillJobSlots itself never awaits a job's completion, so this stays fast
  // even when the pool is running long forge/spec builds.
  try {
    await fillJobSlots();
  } catch (err) {
    log("unexpected error in poll tick (fill slots):", err.message || err);
  }
}

async function main() {
  if (!fs.existsSync(ANTFARM_BIN)) {
    log(`warning: antfarm binary not found at ${ANTFARM_BIN}. Jobs will error until it is built.`);
  }
  log(`antfarm engine queue poller started. polling every ${POLL_INTERVAL_MS}ms.`);

  // Publish the repo list now and refresh it periodically. Reuse the same
  // interval to sweep out expired chat messages.
  await publishRepos();
  await cleanupMessages();
  setInterval(() => {
    publishRepos().catch((e) => log("repo scan error:", e.message || e));
    cleanupMessages().catch((e) => log("message cleanup error:", e.message || e));
  }, REPO_SCAN_INTERVAL_MS);

  // Nightly read-only audit sweep. Check now (so a poller that boots during the
  // 03:00 hour still runs it) and on its own cadence thereafter — runNightlySweep
  // only acts during SWEEP_HOUR and dedupes on a 20h window, so frequent checks
  // are cheap and idempotent.
  runNightlySweep().catch((e) => log("nightly sweep error:", e.message || e));
  setInterval(() => {
    runNightlySweep().catch((e) => log("nightly sweep error:", e.message || e));
  }, SWEEP_CHECK_INTERVAL_MS);
  log(`nightly audit sweep armed — enqueues read-only audits at ~${String(SWEEP_HOUR).padStart(2, "0")}:00 local for repos in sweep-repos.json.`);

  log(`up to ${MAX_CONCURRENT} job(s) run concurrently — pods build in isolated worktrees (see pod.rs).`);

  // Each tick claims as many queued jobs as there's room for in the pool and
  // moves on; running jobs finish asynchronously and free their slot when done.
  for (;;) {
    await tick();
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

main();
