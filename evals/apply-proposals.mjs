#!/usr/bin/env node
// Mechanical apply step for distiller proposals. See
// /Users/connordore/Desktop/antfarm-memory/tools-built/ant-farm/context-packs-spec.md
// (Part 2, "Approval loop"). Connor is the gate: this script lands EXACTLY
// what he approves — no regeneration, no LLM calls, no auto-commit. It does
// three things:
//   1. Applies approved contextProposals[] to the target repo's CONTEXT.md,
//      mechanically, respecting the 120-line cap.
//   2. Writes approved evalCandidates[] to evals/candidates/<id>.json (same
//      shape the flywheel writes — Connor's normal move-to-evals/cases/ flow
//      still applies from there).
//   3. Appends rejected items to evals/context-proposals/rejected.json so
//      evals/distiller.mjs stops re-proposing them.
//
// Usage:
//   node evals/apply-proposals.mjs <proposal.json> --list
//   node evals/apply-proposals.mjs <proposal.json> --approve-context 1,3 --approve-eval 2 --reject-context 4
//   node evals/apply-proposals.mjs <proposal.json> --approve-eval 1 --reject-unlisted
//
// Indices are 1-based, into the proposal's own contextProposals[] /
// evalCandidates[] arrays (use --list to print them numbered). Items not
// mentioned at all are left pending — re-run the same file later to decide
// on them, unless --reject-unlisted is passed to close out the rest as noise.
//
// CONTEXT.md edits are written to disk but NEVER committed here — pack edits
// go through the normal diff-review path, like any other code change.

import fs from "node:fs";
import path from "node:path";

const HERE = new URL(".", import.meta.url).pathname;
const PROPOSALS_DIR = path.join(HERE, "context-proposals");
const CANDIDATES_DIR = path.join(HERE, "candidates");
const CASES_DIR = path.join(HERE, "cases");
const REJECT_LEDGER_PATH = path.join(PROPOSALS_DIR, "rejected.json");

const CONTEXT_PACK_MAX_LINES = 120;

const SECTION_ORDER = ["Commands", "Map", "Invariants", "Gotchas", "Do not touch", "House patterns"];
const SECTION_HEADERS = {
  Commands: "## Commands (the real gates)",
  Map: "## Map",
  Invariants: "## Invariants (LOCKED — violating these fails review)",
  Gotchas: "## Gotchas (earned lessons)",
  "Do not touch": "## Do not touch",
  "House patterns": "## House patterns",
};

function log(...parts) {
  console.log(`[${new Date().toISOString()}]`, ...parts);
}

function parseArgs(argv) {
  const csv = (s) =>
    (s || "")
      .split(",")
      .map((x) => parseInt(x.trim(), 10))
      .filter((n) => Number.isInteger(n) && n > 0);

  const args = {
    file: null,
    list: false,
    approveContext: [],
    approveEval: [],
    rejectContext: [],
    rejectEval: [],
    rejectUnlisted: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") args.list = true;
    else if (a === "--reject-unlisted") args.rejectUnlisted = true;
    else if (a === "--approve-context") args.approveContext = csv(argv[++i]);
    else if (a === "--approve-eval") args.approveEval = csv(argv[++i]);
    else if (a === "--reject-context") args.rejectContext = csv(argv[++i]);
    else if (a === "--reject-eval") args.rejectEval = csv(argv[++i]);
    else if (!a.startsWith("--") && !args.file) args.file = a;
  }
  return args;
}

function printUsage() {
  console.log(`usage: node evals/apply-proposals.mjs <proposal.json> [options]

  --list                        print numbered context proposals + eval candidates, no changes
  --approve-context 1,3         land these context proposal(s) (1-based) into the repo's CONTEXT.md
  --approve-eval 2              write these eval candidate(s) (1-based) to evals/candidates/
  --reject-context 4            log these context proposal(s) as rejected (distiller won't re-propose)
  --reject-eval 1               log this eval candidate as rejected
  --reject-unlisted             reject every item not explicitly approved this run`);
}

function loadProposal(file) {
  const raw = fs.readFileSync(file, "utf8");
  const data = JSON.parse(raw);
  data.contextProposals = Array.isArray(data.contextProposals) ? data.contextProposals : [];
  data.evalCandidates = Array.isArray(data.evalCandidates) ? data.evalCandidates : [];
  return data;
}

function printList(proposal) {
  console.log(`repo: ${proposal.repo}`);
  console.log(`summary: ${proposal.summary || "(none)"}`);
  console.log("\nContext proposals:");
  if (!proposal.contextProposals.length) console.log("  (none)");
  proposal.contextProposals.forEach((p, i) => {
    console.log(`  ${i + 1}. [${p.action}] ${p.section}: "${p.line}"`);
    console.log(`     replaces: ${p.replaces}`);
    console.log(`     evidence: ${p.evidence}`);
  });
  console.log("\nEval candidates:");
  if (!proposal.evalCandidates.length) console.log("  (none)");
  proposal.evalCandidates.forEach((c, i) => {
    console.log(`  ${i + 1}. ${c.id} — ${c.notes || "(no rationale)"}`);
  });
}

// ── Reject ledger ─────────────────────────────────────────────────────────────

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

function appendToRejectLedger(entries) {
  if (!entries.length) return;
  fs.mkdirSync(PROPOSALS_DIR, { recursive: true });
  const ledger = loadRejectLedger();
  ledger.push(...entries);
  fs.writeFileSync(REJECT_LEDGER_PATH, JSON.stringify(ledger, null, 2));
}

// ── CONTEXT.md mechanical edit ────────────────────────────────────────────────

function findHeaderIndex(lines, sectionName) {
  const header = SECTION_HEADERS[sectionName];
  return lines.findIndex((l) => l.trim().startsWith(header));
}

function findSectionEnd(lines, headerIdx) {
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (lines[i].trim().startsWith("## ")) return i;
  }
  return lines.length;
}

// Inserts `line` at the end of `sectionName`'s content, creating the section
// (in the spec's fixed canonical order) if it doesn't exist yet.
function insertIntoSection(lines, sectionName, line) {
  const headerIdx = findHeaderIndex(lines, sectionName);
  if (headerIdx !== -1) {
    let end = findSectionEnd(lines, headerIdx);
    while (end > headerIdx + 1 && lines[end - 1].trim() === "") end--;
    lines.splice(end, 0, line);
    return;
  }

  // Section doesn't exist — create it in canonical order.
  const myRank = SECTION_ORDER.indexOf(sectionName);
  let insertAt = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith("## ")) continue;
    const existingName = SECTION_ORDER.find((n) => trimmed.startsWith(SECTION_HEADERS[n]));
    if (existingName && SECTION_ORDER.indexOf(existingName) > myRank) {
      insertAt = i;
      break;
    }
  }
  const block = ["", SECTION_HEADERS[sectionName], line];
  lines.splice(insertAt, 0, ...block);
}

// Returns { ok, lines, reason }. Never guesses on a missing `replaces` match —
// that's a hard skip so a stale/hallucinated proposal can't silently corrupt
// the pack.
function applyOneContextItem(lines, item) {
  if (item.action === "add") {
    if (lines.some((l) => l.trim() === item.line.trim())) {
      return { ok: false, lines, reason: "line already present — skipping" };
    }
    const next = [...lines];
    insertIntoSection(next, item.section, item.line);
    return { ok: true, lines: next };
  }

  // merge-replace / remove both operate on `replaces`, which must match a
  // real line in the file verbatim.
  const idx = lines.findIndex((l) => l.trim() === (item.replaces || "").trim());
  if (idx === -1) {
    return { ok: false, lines, reason: `"replaces" text not found verbatim in CONTEXT.md — skipping` };
  }
  const next = [...lines];
  if (item.action === "remove") {
    next.splice(idx, 1);
  } else if (item.action === "merge-replace") {
    next[idx] = item.line;
  } else {
    return { ok: false, lines, reason: `unknown action "${item.action}"` };
  }
  return { ok: true, lines: next };
}

// Applies items in an order that respects the 120-line cap: removes and
// merge-replaces first (net-neutral or shrinking), adds last, each add
// individually refused (and logged) if it would push the pack over budget —
// mechanical teeth behind the spec's "never add to a full pack without a
// remove/merge in the same batch" rule, not just a prompt-level request.
function applyContextItems(contextMdText, items) {
  let lines = contextMdText.split("\n");
  // A trailing newline in the source file becomes a stray trailing "" here —
  // strip it so appending a brand-new section doesn't stack its own blank-line
  // separator on top of it. Restored as a single trailing newline on write.
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const results = [];

  const shrinking = items.filter((i) => i.item.action !== "add");
  const growing = items.filter((i) => i.item.action === "add");

  for (const { index, item } of shrinking) {
    const r = applyOneContextItem(lines, item);
    if (r.ok) lines = r.lines;
    results.push({ index, item, applied: r.ok, reason: r.reason });
  }
  for (const { index, item } of growing) {
    const r = applyOneContextItem(lines, item);
    if (r.ok && r.lines.length > CONTEXT_PACK_MAX_LINES) {
      results.push({
        index,
        item,
        applied: false,
        reason: `would push CONTEXT.md to ${r.lines.length}/${CONTEXT_PACK_MAX_LINES} lines — remove or merge a line first`,
      });
      continue;
    }
    if (r.ok) lines = r.lines;
    results.push({ index, item, applied: r.ok, reason: r.reason });
  }

  return { text: `${lines.join("\n")}\n`, results };
}

// ── Main ──────────────────────────────────────────────────────────────────────

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) {
    printUsage();
    process.exit(1);
  }
  if (!fs.existsSync(args.file)) {
    console.error(`proposal file not found: ${args.file}`);
    process.exit(1);
  }

  const proposal = loadProposal(args.file);

  if (args.list) {
    printList(proposal);
    return;
  }

  const contextIdx = new Set([...args.approveContext, ...args.rejectContext]);
  const evalIdx = new Set([...args.approveEval, ...args.rejectEval]);

  if (args.rejectUnlisted) {
    proposal.contextProposals.forEach((_, i) => {
      if (!contextIdx.has(i + 1) ) args.rejectContext.push(i + 1);
    });
    proposal.evalCandidates.forEach((_, i) => {
      if (!evalIdx.has(i + 1)) args.rejectEval.push(i + 1);
    });
  }

  const rejectLedgerEntries = [];
  const now = new Date().toISOString();

  // ── Context proposals ──────────────────────────────────────────────────────
  const toApplyContext = args.approveContext
    .filter((n) => proposal.contextProposals[n - 1])
    .map((n) => ({ index: n, item: proposal.contextProposals[n - 1] }));

  if (toApplyContext.length) {
    if (!fs.existsSync(path.join(proposal.repo, "CONTEXT.md"))) {
      console.error(
        `${proposal.repo}/CONTEXT.md does not exist — seed it first (a one-off pod task per the spec), ` +
          `then re-run this apply.`
      );
    } else {
      const contextMdPath = path.join(proposal.repo, "CONTEXT.md");
      const original = fs.readFileSync(contextMdPath, "utf8");
      const { text, results } = applyContextItems(original, toApplyContext);
      const anyApplied = results.some((r) => r.applied);
      if (anyApplied) {
        fs.writeFileSync(contextMdPath, text);
      }
      for (const r of results) {
        if (r.applied) {
          log(`  applied context #${r.index}: [${r.item.action}] ${r.item.section}: "${r.item.line}"`);
        } else {
          log(`  SKIPPED context #${r.index}: ${r.reason}`);
        }
      }
      if (anyApplied) {
        log(`CONTEXT.md updated at ${contextMdPath} — review and commit like any other change.`);
      }
    }
  }

  for (const n of args.rejectContext) {
    const item = proposal.contextProposals[n - 1];
    if (!item) continue;
    rejectLedgerEntries.push({ repo: proposal.repo, kind: "context_line", content: item.line, rejectedAt: now });
    log(`  rejected context #${n}: "${item.line}"`);
  }

  // ── Eval candidates ────────────────────────────────────────────────────────
  fs.mkdirSync(CANDIDATES_DIR, { recursive: true });
  for (const n of args.approveEval) {
    const candidate = proposal.evalCandidates[n - 1];
    if (!candidate || !candidate.id) continue;
    const candPath = path.join(CANDIDATES_DIR, `${candidate.id}.json`);
    const casePath = path.join(CASES_DIR, `${candidate.id}.json`);
    if (fs.existsSync(candPath) || fs.existsSync(casePath)) {
      log(`  SKIPPED eval #${n} (${candidate.id}): a candidate or case with this id already exists`);
      continue;
    }
    candidate.sourceProposal = path.basename(args.file);
    fs.writeFileSync(candPath, JSON.stringify(candidate, null, 2));
    log(`  wrote ${candPath} — approve into evals/cases/ the usual way when ready`);
  }

  for (const n of args.rejectEval) {
    const candidate = proposal.evalCandidates[n - 1];
    if (!candidate || !candidate.id) continue;
    rejectLedgerEntries.push({ repo: proposal.repo, kind: "eval_case", content: candidate.id, rejectedAt: now });
    log(`  rejected eval #${n}: ${candidate.id}`);
  }

  appendToRejectLedger(rejectLedgerEntries);
  if (rejectLedgerEntries.length) {
    log(`${rejectLedgerEntries.length} item(s) added to the reject ledger at ${REJECT_LEDGER_PATH}`);
  }

  if (!toApplyContext.length && !args.approveEval.length && !rejectLedgerEntries.length) {
    log("nothing to do — pass --list to see numbered items, or --approve-*/--reject-* to act on them");
  }
}

main();
