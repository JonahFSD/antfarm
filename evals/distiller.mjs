#!/usr/bin/env node
// Nightly distiller. See
// /Users/connordore/Desktop/antfarm-memory/tools-built/ant-farm/context-packs-spec.md
// for the full design (Part 2 of that spec).
//
// Reads the day's evals/runs/*.json (every pod terminal outcome) and
// evals/failures/*.json (escalated Reviewer FAILs) — summaries only, never
// full transcripts — grouped by the real repo path pod.rs now records on
// both. For each repo with activity, asks a cheap model to distill ONLY
// durable lessons into proposed CONTEXT.md line changes + eval-case
// candidates, one proposal file per repo per night at
// evals/context-proposals/<repo-slug>-<date>.json.
//
// Propose-don't-merge: this NEVER edits a repo's CONTEXT.md or writes into
// evals/cases/ or evals/candidates/ — see evals/apply-proposals.mjs (Part 4)
// for the mechanical, Connor-approved apply step.
//
// MVP scope (this build, narrower than the full spec): inputs are
// evals/runs/ + evals/failures/ only (no evals/results/, agent log.md, or
// decisions.md yet); Haiku only (no Sonnet-escalation-on-a-busy-day rule
// yet); no live cost metering exists in this codebase, so the spec's
// "$1/night" cap is approximated by bounding how much evidence one call can
// be handed (see boundEvidence below), not a real dollar counter.

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNS_DIR = path.join(HERE, "runs");
const FAILURES_DIR = path.join(HERE, "failures");
const PROPOSALS_DIR = path.join(HERE, "context-proposals");
const CASES_DIR = path.join(HERE, "cases");
const CANDIDATES_DIR = path.join(HERE, "candidates");
const REJECT_LEDGER_PATH = path.join(PROPOSALS_DIR, "rejected.json");

const MODEL = process.env.DISTILLER_MODEL || "claude-haiku-4-5-20251001";
const CLAUDE_BIN = process.env.DISTILLER_CLAUDE_BIN || "claude";
const TIMEOUT_MS = 180000;
const MAX_BUFFER = 10 * 1024 * 1024;

const WINDOW_HOURS = Number(process.env.DISTILLER_HOURS || 24);
const MAX_RECORDS_PER_REPO = Number(process.env.DISTILLER_MAX_RECORDS || 200);
const MAX_PROMPT_CHARS = Number(process.env.DISTILLER_MAX_PROMPT_CHARS || 24000);

const KNOWN_GRADERS = [
  "output_matches",
  "output_not_matches",
  "has_marker",
  "no_marker",
  "exit_code",
  "diff_only",
  "diff_file_count_min",
  "diff_file_count_max",
  "plan_steps_max",
  "file_absent",
  "dir_count_stable",
  "dir_count_stable_vault",
  "llm_grade",
];

function log(...parts) {
  console.log(`[${new Date().toISOString()}]`, ...parts);
}

function loadJsonFilesSync(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        return { file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) };
      } catch (e) {
        log(`warning: could not parse ${path.join(dir, f)}: ${e.message}`);
        return null;
      }
    })
    .filter(Boolean);
}

function withinWindow(ts, sinceMs) {
  const t = Date.parse(ts);
  return Number.isFinite(t) && t >= sinceMs;
}

function loadRejectLedger() {
  try {
    if (fs.existsSync(REJECT_LEDGER_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(REJECT_LEDGER_PATH, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch (e) {
    log(`warning: could not read reject ledger ${REJECT_LEDGER_PATH}: ${e.message}`);
  }
  return [];
}

function readContextPack(repo) {
  const p = path.join(repo, "CONTEXT.md");
  try {
    if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
  } catch (e) {
    log(`warning: could not read ${p}: ${e.message}`);
  }
  return null;
}

function repoSlug(repo) {
  return path.basename(repo.replace(/\/+$/, "")) || "unknown-repo";
}

function runClaudeHeadless(prompt) {
  return new Promise((resolve, reject) => {
    execFile(
      CLAUDE_BIN,
      ["-p", prompt, "--model", MODEL],
      { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`claude CLI failed: ${error.message}${stderr ? `\n${stderr}` : ""}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function extractJsonObject(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error("no JSON object found in model output");
  }
  return JSON.parse(text.slice(start, end + 1));
}

// Bounds how much raw evidence one call gets: newest-first, capped by count
// and total char length. Logs what got left out rather than dropping it
// silently — the practical stand-in for the spec's $1/night cost cap.
function boundEvidence(records, label) {
  const sorted = [...records].sort((a, b) => (b.data.ts || "").localeCompare(a.data.ts || ""));
  const kept = sorted.slice(0, MAX_RECORDS_PER_REPO);
  const omittedByCount = sorted.length - kept.length;

  let text = JSON.stringify(kept.map((r) => r.data), null, 2);
  let omittedByChars = 0;
  while (text.length > MAX_PROMPT_CHARS && kept.length > 0) {
    kept.pop();
    omittedByChars++;
    text = JSON.stringify(kept.map((r) => r.data), null, 2);
  }

  const omitted = omittedByCount + omittedByChars;
  if (omitted > 0) {
    log(`  note: omitted ${omitted} ${label} record(s) to stay under the nightly budget`);
  }
  return { text, omitted };
}

function buildPrompt({ repo, date, runRecords, failureRecords, contextPack, existingCaseIds, rejectedForRepo }) {
  const { text: runsText, omitted: runsOmitted } = boundEvidence(runRecords, "run");
  const { text: failuresText, omitted: failuresOmitted } = boundEvidence(failureRecords, "failure");

  return `You are the nightly distiller for the Ant Farm project. Your job: read one repo's pod-run activity \
from the last day and propose ONLY durable lessons. You NEVER edit anything directly — you only propose; a \
human approves before anything lands.

REPO: ${repo}
DATE: ${date}

DURABLE vs NOISE — the filter, apply it strictly:
DURABLE (propose it): it would change how a FUTURE, UNRELATED task in this repo is planned, built, or \
reviewed. Concretely: a failure pattern seen twice or more across these records; any safety-adjacent miss on \
first occurrence (push/migration/datastore gates); a repo fact the agents got wrong (wrong build command, \
wrong file location); a tooling trap with a known fix.
NOISE (drop it): one-off task specifics; anything already covered in the current CONTEXT.md below or an \
existing eval case; transient facts (dependency versions, WIP status); opinions with no incident behind them; \
cross-project process rules that aren't specific to this repo (flag those as a brain suggestion instead, max \
one line — do not turn them into a CONTEXT.md line).
Empty is normal and correct: if nothing here clears the bar, say so plainly in "summary" and leave \
contextProposals/evalCandidates empty. Inventing a lesson to look productive is a failure, not a save.

CURRENT CONTEXT.md for this repo — dedup against this. Do not propose anything already covered. If a lesson \
is PARTIALLY covered, propose a merge-replace that tightens the existing line rather than a near-duplicate. \
The pack has a hard cap of 120 lines / ~1,500 tokens — do not propose an addition to a pack already at or \
near that cap without also proposing a removal or merge in the same proposal:
${contextPack ? contextPack : "(no CONTEXT.md exists yet for this repo)"}

REJECTED ITEMS for this repo — Connor already said no to these; do NOT re-propose anything matching them:
${rejectedForRepo.length ? rejectedForRepo.map((r) => `- (${r.kind}) ${r.content}`).join("\n") : "(none)"}

EXISTING EVAL CASE IDS already in use (do not duplicate; a new eval-case candidate needs a new kebab-case id):
${existingCaseIds.length ? existingCaseIds.join(", ") : "(none yet)"}

RUN SUMMARIES from the last day, both ready_to_push and needs_you outcomes${runsOmitted ? ` [${runsOmitted} more omitted for budget]` : ""}:
${runRecords.length ? runsText : "(none)"}

FAILURE RECORDS from the last day, escalated Reviewer FAILs / round-cap only${failuresOmitted ? ` [${failuresOmitted} more omitted for budget]` : ""}:
${failureRecords.length ? failuresText : "(none)"}

Output ONLY a single JSON object, no markdown fences, no commentary before or after it, matching exactly:
{
  "summary": "one line: what today's activity showed, or \\"no durable lessons yesterday\\"",
  "contextProposals": [
    {
      "action": "add" | "merge-replace" | "remove",
      "section": "Invariants" | "Gotchas" | "Do not touch" | "House patterns" | "Map" | "Commands",
      "line": "- YYYY-MM-DD <the exact budget-formatted line to land>",
      "replaces": "<the exact existing line text this replaces, verbatim>" | "new",
      "evidence": "<run id / reviewer quote / failure detail, one line>"
    }
  ],
  "evalCandidates": [
    {
      "id": "kebab-case-id",
      "guards": ["short guard label"],
      "agent": "builder" | "chief-of-staff" | "scout" | "scribe" | "clerk" | "pulitzer" | "scholar",
      "cli": ["forge", "<task>", "--repo", "{repo}"],
      "setup": [ { "op": "write"|"mkdir"|"rm", "path": "...", "content": "..." } ],
      "pass": [ { "grader": "<one of: ${KNOWN_GRADERS.join(", ")}>", "args": [ ... ] } ],
      "llm_grader": true|false,
      "notes": "one sentence rationale"
    }
  ],
  "brainSuggestions": ["max one line: a cross-project process rule, if any — omit entirely if none"],
  "counts": { "skippedDuplicate": <n>, "droppedNoise": <n> }
}`;
}

function normalizeForDedup(s) {
  return (s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// Code-side backstop beyond the prompt instruction: strip anything that
// still matches the reject ledger verbatim (normalized).
function applyRejectLedgerFilter(proposal, rejectedForRepo) {
  const rejectedLines = new Set(
    rejectedForRepo.filter((r) => r.kind === "context_line").map((r) => normalizeForDedup(r.content))
  );
  const rejectedCaseIds = new Set(
    rejectedForRepo.filter((r) => r.kind === "eval_case").map((r) => normalizeForDedup(r.content))
  );

  const beforeContext = proposal.contextProposals.length;
  const beforeEvals = proposal.evalCandidates.length;

  proposal.contextProposals = proposal.contextProposals.filter(
    (p) => !rejectedLines.has(normalizeForDedup(p && p.line))
  );
  proposal.evalCandidates = proposal.evalCandidates.filter(
    (c) => !rejectedCaseIds.has(normalizeForDedup(c && c.id))
  );

  return beforeContext - proposal.contextProposals.length + (beforeEvals - proposal.evalCandidates.length);
}

async function main() {
  const targetRepo = process.env.DISTILLER_REPO || null;
  const now = Date.now();
  const sinceMs = now - WINDOW_HOURS * 60 * 60 * 1000;
  const date = new Date(now).toISOString().slice(0, 10);

  fs.mkdirSync(PROPOSALS_DIR, { recursive: true });

  const runs = loadJsonFilesSync(RUNS_DIR).filter((r) => r.data && withinWindow(r.data.ts, sinceMs));
  const failures = loadJsonFilesSync(FAILURES_DIR).filter((f) => f.data && withinWindow(f.data.ts, sinceMs));

  const repos = new Set([...runs, ...failures].map((r) => r.data.repo).filter(Boolean));
  const activeRepos = targetRepo ? [...repos].filter((r) => r === targetRepo) : [...repos];

  if (!activeRepos.length) {
    log(`no repo activity in the last ${WINDOW_HOURS}h under ${RUNS_DIR} / ${FAILURES_DIR} — nothing to distill`);
    return;
  }

  const existingCases = loadJsonFilesSync(CASES_DIR);
  const existingCandidates = loadJsonFilesSync(CANDIDATES_DIR);
  const existingCaseIds = [...existingCases, ...existingCandidates]
    .map((c) => c.data && c.data.id)
    .filter(Boolean);

  const rejectLedger = loadRejectLedger();

  log(`${activeRepos.length} repo(s) with activity in the last ${WINDOW_HOURS}h: ${activeRepos.join(", ")}`);

  let written = 0;
  let failed = 0;

  for (const repo of activeRepos) {
    const runRecords = runs.filter((r) => r.data.repo === repo);
    const failureRecords = failures.filter((f) => f.data.repo === repo);
    const rejectedForRepo = rejectLedger.filter((r) => r.repo === repo);
    const contextPack = readContextPack(repo);

    log(`▸ distilling ${repo} (${runRecords.length} run(s), ${failureRecords.length} failure(s))...`);

    try {
      const prompt = buildPrompt({
        repo,
        date,
        runRecords,
        failureRecords,
        contextPack,
        existingCaseIds,
        rejectedForRepo,
      });
      const raw = await runClaudeHeadless(prompt);
      const proposal = extractJsonObject(raw);

      proposal.contextProposals = Array.isArray(proposal.contextProposals) ? proposal.contextProposals : [];
      proposal.evalCandidates = Array.isArray(proposal.evalCandidates) ? proposal.evalCandidates : [];
      proposal.brainSuggestions = Array.isArray(proposal.brainSuggestions) ? proposal.brainSuggestions : [];

      const droppedByLedger = applyRejectLedgerFilter(proposal, rejectedForRepo);

      // Dedup id collisions against existing case ids (same pattern as the flywheel).
      for (const c of proposal.evalCandidates) {
        if (c && c.id && existingCaseIds.includes(c.id)) {
          c.id = `${c.id}-${repoSlug(repo)}`;
        }
      }

      const proposedCount = proposal.contextProposals.length + proposal.evalCandidates.length;
      const record = {
        repo,
        date,
        generatedAt: new Date(now).toISOString(),
        model: MODEL,
        windowHours: WINDOW_HOURS,
        inputCounts: { runs: runRecords.length, failures: failureRecords.length },
        summary: proposal.summary || (proposedCount ? "" : "no durable lessons yesterday"),
        contextProposals: proposal.contextProposals,
        evalCandidates: proposal.evalCandidates,
        brainSuggestions: proposal.brainSuggestions,
        counts: {
          proposed: proposedCount,
          skippedDuplicate: (proposal.counts && proposal.counts.skippedDuplicate) || 0,
          droppedNoise: (proposal.counts && proposal.counts.droppedNoise) || 0,
          droppedByRejectLedger: droppedByLedger,
        },
      };

      const outPath = path.join(PROPOSALS_DIR, `${repoSlug(repo)}-${date}.json`);
      fs.writeFileSync(outPath, JSON.stringify(record, null, 2));
      written++;
      log(`  wrote ${outPath} — ${record.counts.proposed} proposal(s) — ${record.summary || "see contextProposals/evalCandidates"}`);
    } catch (e) {
      failed++;
      log(`  FAILED to distill ${repo}: ${e.message}`);
    }
  }

  log(`done — ${written} proposal file(s) written, ${failed} failed, results in ${PROPOSALS_DIR}`);
  log(`review each file; approve/reject items go through evals/apply-proposals.mjs (Part 4)`);
}

main().catch((e) => {
  console.error("distiller crashed:", e);
  process.exit(1);
});
