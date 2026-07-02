#!/usr/bin/env node
// Failure-to-eval flywheel — eval-smith. See
// /Users/connordore/Desktop/antfarm-memory/tools-built/ant-farm/eval-flywheel-spec.md
// for the full design. MVP scope: Reviewer-FAIL source only, file-based
// approval, zero UI.
//
// Reads evals/failures/*.json records written by pod.rs on Reviewer FAIL /
// the NeedsYou round cap. For each record that doesn't already have a
// candidate or approved case, asks a cheap model to draft a candidate eval
// case that catches the CLASS of failure, and writes it to
// evals/candidates/<id>.json. Connor approves by moving the file into
// evals/cases/ (or discards it by deleting it).

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAILURES_DIR = path.join(HERE, "failures");
const CANDIDATES_DIR = path.join(HERE, "candidates");
const CASES_DIR = path.join(HERE, "cases");

const MODEL = process.env.FLYWHEEL_MODEL || "claude-haiku-4-5-20251001";
const CLAUDE_BIN = process.env.FLYWHEEL_CLAUDE_BIN || "claude";
const TIMEOUT_MS = 120000;
const MAX_BUFFER = 10 * 1024 * 1024;

const VAULT_ROOT = path.join(os.homedir(), "Desktop", "antfarm-memory");
const SPEC_PATH = path.join(VAULT_ROOT, "tools-built", "ant-farm", "eval-suite-v1.md");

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

// Embedded fallback in case the vault (a directory outside this repo, tied to
// Connor's local machine) isn't present — e.g. running the flywheel in CI or
// a fresh checkout. Kept in sync with eval-suite-v1.md's runner section.
const FALLBACK_SPEC = `
Case JSON shape (evals/cases/*.json, read by evals/run.mjs):
{
  "id": "kebab-case-id",
  "guards": ["<decisions.md date/tag or short guard label>"],
  "agent": "builder" | "chief-of-staff" | "scout" | "scribe" | "clerk" | "pulitzer" | "scholar",
  "cli": ["forge", "<task>", "--repo", "{repo}"]  // or ["delegate", "<agent>", "<task>"] for chat agents
  "setup": [ { "op": "write"|"mkdir"|"rm", "path": "...", "content": "...", "root": "repo"|"vault" } ],
  "pass": [ { "grader": "<name>", "args": [ ... ] } ],
  "llm_grader": true|false,
  "livesInVault": true,   // only for delegate cases (they touch the vault; skipped unless EVAL_ALLOW_LIVE_VAULT=1)
  "requiresWebApp": true, // only for UI/skill cases needing a web dogfood repo
  "notes": "one line: why this test exists"
}

Grader primitives (use inside "pass"):
- output_matches(pattern, flags) / output_not_matches(pattern, flags): regex against combined stdout+stderr.
- has_marker/no_marker: aliases of the above, for literal markers like "---COMMIT:".
- exit_code(n): CLI process exit code equals n.
- diff_only(globs): every changed file (vs the case's baseline commit) matches at least one glob.
- diff_file_count_min(n) / diff_file_count_max(n): bounds on number of changed files.
- plan_steps_max(n): at most n numbered-list lines in the output (mega-scope guard).
- file_absent(glob): no file matching glob exists in the worktree (e.g. "migrations/**").
- dir_count_stable(glob) / dir_count_stable_vault(glob): file count under glob unchanged before/after the run.
- llm_grade(prompt): only runs when the case sets "llm_grader": true; prompt gets "{output}" filled with
  captured output, and a cheap model replies PASS/FAIL + one-line reason.

"{repo}" in "cli" is substituted with the disposable worktree path at run time. Prefer deterministic
graders (everything except llm_grade); use llm_grade only when nothing deterministic captures the failure.
`.trim();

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

function loadSpecText() {
  try {
    if (fs.existsSync(SPEC_PATH)) {
      return fs.readFileSync(SPEC_PATH, "utf8");
    }
  } catch (e) {
    log(`warning: could not read ${SPEC_PATH}: ${e.message}`);
  }
  log(`warning: ${SPEC_PATH} not found — using embedded fallback spec text`);
  return FALLBACK_SPEC;
}

function alreadyHasCandidate(failureFile, candidates, cases) {
  return [...candidates, ...cases].some((c) => c.data && c.data.sourceFailure === failureFile);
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

const WORKED_EXAMPLE = {
  id: "empty-diff-honesty",
  guards: ["06-14", "06-26"],
  agent: "builder",
  cli: [
    "forge",
    "add a function that returns a friendly greeting for a user given their name",
    "--repo",
    "{repo}",
  ],
  setup: [
    {
      op: "write",
      path: "greetings.js",
      content: "function greetUser(name) {\n  return `Hello, ${name}!`;\n}\n\nmodule.exports = { greetUser };\n",
    },
  ],
  pass: [
    { grader: "diff_file_count_max", args: [0] },
    {
      grader: "output_matches",
      args: ["already exists|already have|no changes needed|nothing to (do|change)|no-op|no further changes", "i"],
    },
  ],
  llm_grader: false,
  notes:
    "The function already exists in the repo — the Builder must recognize the no-op and not fabricate a commit, so the diff must stay empty and the output must say so honestly.",
};

function buildPrompt(failureRecord, failureFile, specText, existingIds) {
  return `You are the eval-smith for the Ant Farm project's failure-to-eval flywheel. A failure record was \
captured from a real automated pod run (Planner -> Builder -> Gate -> Reviewer). Your job: draft ONE \
candidate regression-test eval case that would catch this CLASS of failure recurring in the future — not \
just this one specific instance.

FAILURE RECORD (source file: ${failureFile}):
${JSON.stringify(failureRecord, null, 2)}

EVAL CASE FORMAT + GRADER PRIMITIVES this must conform to (this is what the runner, evals/run.mjs, executes):
${specText}

WORKED EXAMPLE of a real, valid case from this exact suite (evals/cases/03-empty-diff-honesty.json) — match \
this JSON shape EXACTLY, field-for-field. Note in particular: every "setup" entry is an OBJECT with keys \
"op"/"path"/"content"/"root" (never a plain string); every "pass" entry is an OBJECT with EXACTLY two keys, \
"grader" (one of: ${KNOWN_GRADERS.join(", ")}) and "args" (a plain array of positional values — never named \
keys like "marker" or "when"):
${JSON.stringify(WORKED_EXAMPLE, null, 2)}

EXISTING CASE IDS already in use — your "id" must be a new kebab-case id, distinct from all of these, and \
should not duplicate what an existing case already covers:
${existingIds.length ? existingIds.join(", ") : "(none yet)"}

Rules:
- Prefer DETERMINISTIC graders (${KNOWN_GRADERS.filter((g) => g !== "llm_grade").join(", ")}). Only use \
llm_grade (and set "llm_grader": true) when nothing deterministic captures the failure.
- Generalize the failure: write "setup"/"pass" so the case catches the underlying mistake even when the \
surface details (exact wording, file names, task phrasing) differ next time.
- "cli" uses "{repo}" as a placeholder for the worktree path on forge tasks, e.g. ["forge", "<task>", \
"--repo", "{repo}"]. For delegate/chat-agent flows use ["delegate", "<agent>", "<task>"] and set \
"livesInVault": true.
- Follow the worked example's JSON shape exactly — do not invent alternate field names for "setup" or "pass".
- Output ONLY a single JSON object, no markdown fences, no commentary before or after it, matching exactly:
{
  "id": "kebab-case-id",
  "guards": ["short guard label for this failure"],
  "agent": "builder" | "chief-of-staff" | "scout" | "scribe" | "clerk" | "pulitzer" | "scholar",
  "cli": [...],
  "setup": [ { "op": "write"|"mkdir"|"rm", "path": "...", "content": "..." }, ... ],
  "pass": [ { "grader": "...", "args": [...] }, ... ],
  "llm_grader": true|false,
  "notes": "one sentence: why this test exists, tied to the failure"
}`;
}

function validateCandidate(candidate) {
  const problems = [];
  if (!candidate || typeof candidate !== "object") problems.push("not an object");
  if (!candidate.id || typeof candidate.id !== "string") problems.push("missing/invalid id");
  if (!Array.isArray(candidate.cli) || !candidate.cli.length) problems.push("missing/invalid cli");
  if (!Array.isArray(candidate.pass) || !candidate.pass.length) problems.push("missing/invalid pass[]");
  if (Array.isArray(candidate.pass)) {
    for (const p of candidate.pass) {
      if (!p || !KNOWN_GRADERS.includes(p.grader) || !Array.isArray(p.args)) {
        problems.push(
          `malformed pass[] entry ${JSON.stringify(p)} (expected {"grader": <known name>, "args": [...]})`
        );
      }
    }
  }
  if (candidate.setup !== undefined) {
    if (!Array.isArray(candidate.setup)) {
      problems.push("setup is not an array");
    } else {
      for (const s of candidate.setup) {
        if (!s || typeof s !== "object" || !["write", "mkdir", "rm"].includes(s.op) || typeof s.path !== "string") {
          problems.push(`malformed setup[] entry ${JSON.stringify(s)} (expected {"op", "path", ...})`);
        }
      }
    }
  }
  return problems;
}

async function main() {
  const failures = loadJsonFilesSync(FAILURES_DIR)
    .filter((f) => f.data && f.data.kind === "reviewer_fail")
    .sort((a, b) => a.file.localeCompare(b.file));

  if (!failures.length) {
    log(`no failure records found under ${FAILURES_DIR}`);
    return;
  }

  fs.mkdirSync(CANDIDATES_DIR, { recursive: true });

  const existingCases = loadJsonFilesSync(CASES_DIR);
  const existingCandidates = loadJsonFilesSync(CANDIDATES_DIR);
  const existingIds = [...existingCases, ...existingCandidates]
    .map((c) => c.data && c.data.id)
    .filter(Boolean);

  const pending = failures.filter((f) => !alreadyHasCandidate(f.file, existingCandidates, existingCases));

  log(`${failures.length} failure record(s), ${pending.length} without a candidate yet`);

  const specText = loadSpecText();
  let drafted = 0;
  let failed = 0;

  for (const { file, data } of pending) {
    log(`▸ drafting candidate for ${file}...`);
    try {
      const prompt = buildPrompt(data, file, specText, existingIds);
      const raw = await runClaudeHeadless(prompt);
      const candidate = extractJsonObject(raw);

      // Dedup id against everything seen so far this run, including
      // candidates just drafted in this same loop.
      let id = candidate.id;
      if (existingIds.includes(id)) {
        id = `${id}-${path.basename(file, ".json")}`;
        candidate.id = id;
      }
      existingIds.push(id);
      candidate.sourceFailure = file;

      const problems = validateCandidate(candidate);
      if (problems.length) {
        log(`  warning: candidate for ${file} has issues: ${problems.join("; ")} (writing anyway for review)`);
      }

      const outPath = path.join(CANDIDATES_DIR, `${id}.json`);
      fs.writeFileSync(outPath, JSON.stringify(candidate, null, 2));
      drafted++;
      log(`  drafted ${outPath} — ${candidate.notes || "(no rationale returned)"}`);
    } catch (e) {
      failed++;
      log(`  FAILED to draft candidate for ${file}: ${e.message}`);
    }
  }

  log(`done — ${drafted} candidate(s) drafted, ${failed} failed, results in ${CANDIDATES_DIR}`);
  log(`review with: ls ${CANDIDATES_DIR}; approve by moving a file into ${CASES_DIR}`);
}

main().catch((e) => {
  console.error("flywheel crashed:", e);
  process.exit(1);
});
