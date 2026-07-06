// pod.rs — Planner → Builder → Gate → Reviewer loop controller (Phase 2c).
//
// run_pod spawns a background thread that drives the state machine and emits
// "pod-stream" events. It never pushes — it surfaces a ready_to_push event
// for Connor to approve and push manually.

use crate::agents::{clear_agent_session_id, spawn_agent_run, AgentRunState};
use crate::dispatch::DispatchState;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::process::Child;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

// ── Types ─────────────────────────────────────────────────────────────────────

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PodOptions {
    #[serde(default)]
    pub require_plan_approval: bool,
}

/// Event emitted on the "pod-stream" channel. Extends the AgentStreamEvent
/// shape with `pod_id` and `step` so the frontend can group by pod and track
/// the current stage.
///
/// kind: "start" | "step" | "ready_to_push" | "needs_you"
/// step: "planning" | "building" | "verifying" | "reviewing" | "ready_to_push" | "needs_you"
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PodStreamEvent {
    pub pod_id: String,
    pub step: String,
    pub kind: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_msg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<String>,
    /// Reviewer's verdict text — populated on ready_to_push so the card shows
    /// the actual review text, not just "ready." A fallback-PASS (no verdict
    /// emitted) is visible because this field will be empty or absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewer_note: Option<String>,
    /// Branch ref anchoring the pod's worktree commit in the real repo
    /// (see PodTerminal::ReadyToPush) — populated on ready_to_push only.
    /// The frontend passes this back into builder_commit_push at approve time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

// ── Helpers ───────────────────────────────────────────────────────────────────

pub fn new_pod_id() -> String {
    // Nanosecond resolution + pid: second-resolution alone collides whenever
    // two `forge` runs start in the same wall-clock second (the whole point
    // of running them concurrently), which would silently reunite two pods
    // onto the same namespaced builder session.
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("pod-{ts}-{}", std::process::id())
}

fn emit_pod(
    app: &AppHandle,
    pod_id: &str,
    step: &str,
    kind: &str,
    text: &str,
    commit_msg: Option<String>,
    diff: Option<String>,
    reviewer_note: Option<String>,
) {
    emit_pod_ready(app, pod_id, step, kind, text, commit_msg, diff, reviewer_note, None);
}

/// Like emit_pod, plus the branch ref — only the ready_to_push emit needs it.
fn emit_pod_ready(
    app: &AppHandle,
    pod_id: &str,
    step: &str,
    kind: &str,
    text: &str,
    commit_msg: Option<String>,
    diff: Option<String>,
    reviewer_note: Option<String>,
    branch: Option<String>,
) {
    let _ = app.emit(
        "pod-stream",
        PodStreamEvent {
            pod_id: pod_id.to_string(),
            step: step.to_string(),
            kind: kind.to_string(),
            text: text.to_string(),
            commit_msg,
            diff,
            reviewer_note,
            branch,
        },
    );
    eprintln!("[STEP]\t{}\t{}", step, text);
}

fn extract_plan(text: &str) -> String {
    if let Some(idx) = text.find("---PLAN-READY---") {
        text[..idx].trim().to_string()
    } else {
        text.trim().to_string()
    }
}

fn extract_commit_msg(text: &str) -> Option<String> {
    let marker = "---COMMIT:";
    let pos = text.rfind(marker)?;
    let rest = &text[pos + marker.len()..];
    let end = rest.find("---").unwrap_or(rest.len());
    Some(rest[..end].trim().to_string())
}

/// Returns Ok(()) for PASS, Err(notes) for FAIL.
/// If the reviewer emits no verdict, treat as PASS to avoid infinite loops.
fn parse_review(text: &str) -> Result<(), String> {
    if text.contains("---REVIEW: PASS---") {
        return Ok(());
    }
    let fail_marker = "---REVIEW: FAIL:";
    if let Some(pos) = text.rfind(fail_marker) {
        let rest = &text[pos + fail_marker.len()..];
        let end = rest.find("---").unwrap_or(rest.len());
        return Err(rest[..end].trim().to_string());
    }
    Ok(())
}

fn git_diff_head(repo_path: &str) -> String {
    // Mark untracked files as intent-to-add so they appear in git diff HEAD.
    // Failure is silently ignored — e.g. already-staged files are fine.
    let _ = std::process::Command::new("git")
        .args(["add", "-N", "."])
        .current_dir(repo_path)
        .status();
    std::process::Command::new("git")
        .args(["diff", "HEAD"])
        .current_dir(repo_path)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_else(|e| format!("(git diff failed: {e})"))
}

// ── Repo context pack (CONTEXT.md injection) ─────────────────────────────────
// Spec: /Users/connordore/Desktop/antfarm-memory/tools-built/ant-farm/context-packs-spec.md
// In-repo, versioned lessons file at <repo>/CONTEXT.md. Absence = current
// behavior unchanged — this is a pure addition, never required.

const CONTEXT_PACK_HEADER: &str = "== REPO CONTEXT PACK (read first) ==";
const CONTEXT_PACK_MAX_LINES: usize = 120;
// ~1,500 tokens at a ~4 chars/token rule of thumb.
const CONTEXT_PACK_MAX_CHARS: usize = 1500 * 4;

/// Reads `<repo_path>/CONTEXT.md` if present and enforces the spec's hard cap
/// (120 lines / ~1,500 tokens — whichever is hit first), truncating with a
/// visible note so an over-budget pack is obvious rather than silently cut.
/// Returns None when no pack exists.
fn read_context_pack(repo_path: &str) -> Option<String> {
    let path = std::path::Path::new(repo_path).join("CONTEXT.md");
    let raw = std::fs::read_to_string(&path).ok()?;

    let mut lines: Vec<&str> = raw.lines().collect();
    let mut truncated = false;
    if lines.len() > CONTEXT_PACK_MAX_LINES {
        lines.truncate(CONTEXT_PACK_MAX_LINES);
        truncated = true;
    }

    let mut body = lines.join("\n");
    if body.len() > CONTEXT_PACK_MAX_CHARS {
        let mut cut = CONTEXT_PACK_MAX_CHARS;
        while cut > 0 && !body.is_char_boundary(cut) {
            cut -= 1;
        }
        body.truncate(cut);
        truncated = true;
    }

    if truncated {
        body.push_str(
            "\n\n[CONTEXT.md truncated to the ~120 line / ~1,500 token budget — the distiller owes this pack a prune.]",
        );
    }

    Some(format!("{CONTEXT_PACK_HEADER}\n{body}"))
}

// ── Worktree isolation ────────────────────────────────────────────────────────
// Each pod run gets its own disposable `git worktree` (same pattern the eval
// runner uses) so concurrent pods on the SAME repo never fight over the same
// working tree/files. Builder writes, the gate, and git diff HEAD all happen
// there; only the final commit needs to make it back to the real repo.

fn create_worktree_at(repo_path: &str, ref_name: &str, label: &str) -> Result<String, String> {
    let _ = std::process::Command::new("git")
        .args(["-C", repo_path, "worktree", "prune"])
        .status();
    let dir = std::env::temp_dir().join(format!("antfarm-{label}"));
    let dir_str = dir.to_string_lossy().into_owned();
    let out = std::process::Command::new("git")
        .args(["-C", repo_path, "worktree", "add", "--detach", &dir_str, ref_name])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "git worktree add failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(dir_str)
}

fn create_worktree(repo_path: &str, pod_id: &str) -> Result<String, String> {
    create_worktree_at(repo_path, "HEAD", &format!("pod-{pod_id}"))
}

fn remove_worktree(repo_path: &str, worktree_dir: &str) {
    let out = std::process::Command::new("git")
        .args(["-C", repo_path, "worktree", "remove", "--force", worktree_dir])
        .output();
    if !out.map(|o| o.status.success()).unwrap_or(false) {
        eprintln!("[pod] warning: git worktree remove failed for {worktree_dir}, cleaning up manually");
        let _ = std::fs::remove_dir_all(worktree_dir);
        let _ = std::process::Command::new("git")
            .args(["-C", repo_path, "worktree", "prune"])
            .status();
    }
}

/// Commits whatever the Builder wrote inside the worktree and anchors it to a
/// plain branch ref so the commit survives `git worktree remove` — worktrees
/// share the repo's object store, but a detached-HEAD commit with no ref
/// pointing at it would be orphaned (and eventually gc'd) once the worktree
/// directory is gone. approve-and-push later fast-forwards this branch into
/// the real repo (see merge_pod_branch).
fn commit_and_anchor(worktree_dir: &str, pod_id: &str, message: &str) -> Result<String, String> {
    crate::spec::commit_local_impl(worktree_dir, message)?;
    let branch = format!("antfarm/{pod_id}");
    let out = std::process::Command::new("git")
        .args(["-C", worktree_dir, "branch", &branch])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "commit succeeded but failed to anchor it to branch {branch}: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(branch)
}

fn try_ff_only(repo_path: &str, target: &str) -> bool {
    std::process::Command::new("git")
        .args(["-C", repo_path, "merge", "--ff-only", target])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn current_head_sha(repo_path: &str) -> Result<String, String> {
    let out = std::process::Command::new("git")
        .args(["-C", repo_path, "rev-parse", "HEAD"])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "could not read HEAD in {repo_path}: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The commit now lives on repo_path's checked-out branch (via plain
/// fast-forward or rebase-then-fast-forward) — the pod's temp branch is
/// redundant. Force-delete (`-D`, not `-d`): after a rebase the original
/// branch's commit is content-equivalent but not an ancestor of the merged
/// commit (rebase creates new commit objects), so `-d`'s ancestry safety
/// check would incorrectly refuse to remove it.
fn finish_after_merge(repo_path: &str, branch: &str) -> Result<String, String> {
    let _ = std::process::Command::new("git")
        .args(["-C", repo_path, "branch", "-D", branch])
        .output();
    std::process::Command::new("git")
        .args(["-C", repo_path, "rev-parse", "--short", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .ok_or_else(|| "merged, but could not read HEAD".to_string())
}

/// Lands a pod's anchored commit on repo_path's checked-out branch.
///
/// Tries a plain fast-forward first (the common case: nothing else landed
/// since this pod's worktree was created). If that fails because repo_path
/// moved, rebases the pod's branch onto repo_path's current tip in an
/// isolated scratch worktree — so concurrent same-repo pods whose file
/// changes don't overlap still land automatically — then fast-forwards the
/// rebased result in. Only refuses (returns Err, branch preserved) when the
/// rebase hits a real content conflict, or in the rare case repo_path moves
/// again in the brief window between the rebase and the follow-up merge;
/// either way this never force-merges, so nothing is silently overwritten.
pub fn merge_pod_branch(repo_path: &str, branch: &str) -> Result<String, String> {
    if try_ff_only(repo_path, branch) {
        return finish_after_merge(repo_path, branch);
    }

    let head_sha = current_head_sha(repo_path)?;
    let label = branch.replace('/', "-");
    let worktree_dir = create_worktree_at(repo_path, branch, &format!("rebase-{label}"))?;

    let rebase = std::process::Command::new("git")
        .args(["-C", &worktree_dir, "rebase", &head_sha])
        .output()
        .map_err(|e| e.to_string())?;

    if !rebase.status.success() {
        let stderr = String::from_utf8_lossy(&rebase.stderr).trim().to_string();
        // Abort cleanly so the scratch worktree isn't left mid-rebase before removal.
        let _ = std::process::Command::new("git")
            .args(["-C", &worktree_dir, "rebase", "--abort"])
            .output();
        remove_worktree(repo_path, &worktree_dir);
        return Err(format!(
            "conflict: {branch} could not be rebased cleanly onto {repo_path}'s current tip — \
             a real content conflict, not just a race. The commit is preserved on {branch}; \
             resolve manually (e.g. `git -C {repo_path} rebase {branch}` and fix conflicts, or \
             merge by hand), then delete the pod branch.\n\ngit said: {stderr}"
        ));
    }

    let new_sha = std::process::Command::new("git")
        .args(["-C", &worktree_dir, "rev-parse", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());

    let result = match new_sha {
        Some(sha) if try_ff_only(repo_path, &sha) => finish_after_merge(repo_path, branch),
        Some(_) => Err(format!(
            "non-fast-forward: {repo_path} moved again while rebasing {branch}. The commit is \
             preserved on {branch} — retry, or merge manually."
        )),
        None => Err("rebase succeeded but could not read the new HEAD".to_string()),
    };

    // Always clean up the scratch worktree, whichever branch above returned.
    remove_worktree(repo_path, &worktree_dir);
    result
}

// ── Failure capture (eval flywheel) ──────────────────────────────────────────
// Best-effort: a capture failure must never block or fail the pod itself.
// Feeds evals/flywheel.mjs, which drafts a candidate eval case per record so
// a real failure becomes a permanent regression test instead of a one-off.

/// The antfarm engine's own repo root (where `evals/` lives) — distinct from
/// `repo_path`, which is whatever target repo this pod is building in.
/// CARGO_MANIFEST_DIR is baked in at compile time as `<repo>/src-tauri`, so
/// this resolves correctly regardless of the pod's runtime cwd.
fn engine_root() -> std::path::PathBuf {
    if let Ok(over) = std::env::var("ANTFARM_ENGINE_ROOT") {
        if !over.is_empty() {
            return std::path::PathBuf::from(over);
        }
    }
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| std::path::PathBuf::from("."))
}

#[derive(Serialize)]
struct FailureRecord<'a> {
    ts: String,
    repo: &'a str,
    agent: &'a str,
    kind: &'a str,
    task: &'a str,
    detail: &'a str,
    diff: &'a str,
    pod_id: &'a str,
}

/// Appends `record` (already carrying its own `ts` field) to
/// `<engine repo>/evals/<subdir>/<ts>.json`. Never returns an error to the
/// caller — every failure mode is logged and swallowed so this can be called
/// freely from the pod loop's hot path.
fn write_eval_record<T: Serialize>(subdir: &str, pod_id: &str, ts: &str, record: &T) {
    let dir = engine_root().join("evals").join(subdir);
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[pod] {pod_id} warning: could not create evals/{subdir} dir: {e}");
        return;
    }
    let file_name = format!("{}.json", ts.replace([':', '.'], "-"));
    let path = dir.join(file_name);
    match serde_json::to_string_pretty(record) {
        Ok(json) => {
            if let Err(e) = std::fs::write(&path, json) {
                eprintln!("[pod] {pod_id} warning: could not write {subdir} record to {path:?}: {e}");
            }
        }
        Err(e) => eprintln!("[pod] {pod_id} warning: could not serialize {subdir} record: {e}"),
    }
}

/// Appends a failure record to `<engine repo>/evals/failures/<ts>.json`.
fn write_failure_record(repo_path: &str, pod_id: &str, task: &str, detail: &str, diff: &str) {
    let ts = chrono::Utc::now().to_rfc3339();
    let record = FailureRecord {
        ts: ts.clone(),
        repo: repo_path,
        agent: "builder",
        kind: "reviewer_fail",
        task,
        detail,
        diff,
        pod_id,
    };
    write_eval_record("failures", pod_id, &ts, &record);
}

// ── Run summary capture (nightly distiller input) ────────────────────────────
// Best-effort, same posture as the failure capture above: never blocks the
// pod. Feeds evals/distiller.mjs alongside the flywheel's failure records —
// unlike those (Reviewer-FAIL only), this fires on EVERY terminal outcome
// (ReadyToPush and NeedsYou alike) so the distiller can see the full day,
// not just the escalations.

#[derive(Serialize)]
struct RunSummary<'a> {
    ts: String,
    repo: &'a str,
    task: &'a str,
    outcome: &'a str,
    reviewer_verdict: &'a str,
    commit_msg: &'a str,
    pod_id: &'a str,
}

/// Appends a run summary to `<engine repo>/evals/runs/<ts>.json`. `repo_path`
/// must be the REAL target repo (the caller's own path, not a pod's disposable
/// worktree) — this is what the distiller groups runs by and writes proposals
/// against, so it has to survive after the worktree is torn down.
fn write_run_summary(repo_path: &str, pod_id: &str, task: &str, terminal: &PodTerminal) {
    let ts = chrono::Utc::now().to_rfc3339();
    let (outcome, reviewer_verdict, commit_msg) = match terminal {
        PodTerminal::ReadyToPush { commit_msg, reviewer_note, .. } => {
            ("ready_to_push", reviewer_note.as_str(), commit_msg.as_str())
        }
        PodTerminal::NeedsYou { reason } => ("needs_you", reason.as_str(), ""),
    };
    let record = RunSummary {
        ts: ts.clone(),
        repo: repo_path,
        task,
        outcome,
        reviewer_verdict,
        commit_msg,
        pod_id,
    };
    write_eval_record("runs", pod_id, &ts, &record);
}

// ── Terminal result ───────────────────────────────────────────────────────────

/// Printed to stderr as a final line ONLY when a run genuinely stops and waits
/// for a human (a single forge job whose pod returns NeedsYou). The poller keys
/// off this exact token to set status=needs_you, instead of matching the
/// substring "NEEDS YOU", which also shows up in flagged spec-item checklist
/// text and would otherwise mislabel a timed-out batch. NOT emitted per spec
/// item: spec flags a NeedsYou item and continues, so the batch does not halt.
pub const HALT_NEEDS_YOU_MARKER: &str = "HALTED_NEEDS_YOU";

/// Returned by pod_loop so callers (spec_loop) can act on the outcome.
pub enum PodTerminal {
    ReadyToPush {
        commit_msg: String,
        diff: String,
        reviewer_note: String,
        /// Branch ref (in the ORIGINAL repo, not the now-removed worktree)
        /// anchoring the pod's commit. approve-and-push fast-forwards this
        /// into the repo's checked-out branch via merge_pod_branch.
        branch: String,
    },
    NeedsYou {
        reason: String,
    },
}

// ── Pod state machine ─────────────────────────────────────────────────────────

/// Entry point: creates this pod's isolated worktree, runs the state machine
/// inside it, and tears the worktree down before returning — on ReadyToPush,
/// NeedsYou, or any early error alike, so disposable checkouts never leak.
pub fn pod_loop(
    app: AppHandle,
    claude_path: String,
    children: Arc<Mutex<HashMap<String, Child>>>,
    reasons: Arc<Mutex<HashMap<String, &'static str>>>,
    pod_id: String,
    repo_path: String,
    task: String,
    context: Option<String>,
) -> PodTerminal {
    let worktree_dir = match create_worktree(&repo_path, &pod_id) {
        Ok(d) => d,
        Err(e) => {
            let reason = format!("Failed to create isolated worktree: {e}");
            emit_pod(&app, &pod_id, "planning", "needs_you", &reason, None, None, None);
            let terminal = PodTerminal::NeedsYou { reason };
            write_run_summary(&repo_path, &pod_id, &task, &terminal);
            return terminal;
        }
    };
    eprintln!("[pod] {pod_id} worktree={worktree_dir} (repo={repo_path})");

    let terminal = pod_loop_inner(
        app,
        claude_path,
        children,
        reasons,
        pod_id.clone(),
        worktree_dir.clone(),
        repo_path.clone(),
        task.clone(),
        context,
    );

    remove_worktree(&repo_path, &worktree_dir);
    write_run_summary(&repo_path, &pod_id, &task, &terminal);
    terminal
}

/// State machine body — operates entirely inside `repo_path`, which the
/// caller (pod_loop) always passes as this pod's disposable worktree, never
/// the real repo checkout. `real_repo_path` is that real checkout's path,
/// threaded through only so failure records can cite a repo that still
/// exists after this pod's worktree is torn down — never used for file I/O.
fn pod_loop_inner(
    app: AppHandle,
    claude_path: String,
    children: Arc<Mutex<HashMap<String, Child>>>,
    reasons: Arc<Mutex<HashMap<String, &'static str>>>,
    pod_id: String,
    repo_path: String,
    real_repo_path: String,
    task: String,
    context: Option<String>,
) -> PodTerminal {
    // Clear any stale session under this pod's own builder key so a re-run of
    // the same pod_id starts fresh. Namespaced by pod_id (not the shared
    // "builder" key) so concurrent pods never share/clobber one session.
    let builder_session_key = format!("builder-{pod_id}");
    clear_agent_session_id(&builder_session_key);

    eprintln!("[pod] {pod_id} started - repo={repo_path}");

    // ── CONTEXT PACK ─────────────────────────────────────────────────────────
    // <repo_path>/CONTEXT.md, if present, is prepended ahead of any existing
    // conversation context so it flows into the Planner's plan — and from
    // there into what the Builder and Reviewer see, since both of their
    // prompts already include the plan text. Absence = current behavior
    // unchanged.
    let context = match read_context_pack(&repo_path) {
        Some(pack) => {
            eprintln!("[pod] {pod_id} injecting CONTEXT.md ({} chars)", pack.len());
            Some(match context {
                Some(ctx) => format!("{pack}\n\n{ctx}"),
                None => pack,
            })
        }
        None => context,
    };

    // ── PLAN ─────────────────────────────────────────────────────────────────
    emit_pod(&app, &pod_id, "planning", "start", "Planning the change…", None, None, None);

    // Prepend conversation context so the planner understands follow-ups.
    let planner_task = if let Some(ctx) = &context {
        format!("{ctx}\n\nCurrent request: {task}")
    } else {
        task.clone()
    };

    let plan = match spawn_agent_run(
        app.clone(),
        claude_path.clone(),
        children.clone(),
        reasons.clone(),
        "planner".to_string(),
        planner_task,
        Some(pod_id.clone()),
        false,
        Some(repo_path.clone()),
        Some(false),
        None,
    ) {
        Ok((_, rx)) => {
            let raw = rx.recv().unwrap_or_default();
            eprintln!("[pod] {pod_id} plan captured ({} chars)", raw.len());
            extract_plan(&raw)
        }
        Err(e) => {
            let reason = format!("Planner failed to start: {e}");
            emit_pod(&app, &pod_id, "planning", "needs_you", &reason, None, None, None);
            return PodTerminal::NeedsYou { reason };
        }
    };

    // ── BUILDER LOOP ──────────────────────────────────────────────────────────
    const MAX_ROUNDS: u32 = 3;
    let mut round: u32 = 0;
    let mut fix_notes = String::new();
    let mut last_commit_msg = String::new();

    loop {
        if round >= MAX_ROUNDS {
            let msg = format!(
                "After {MAX_ROUNDS} rounds the build is still not passing. Last issue:\n\n{fix_notes}"
            );
            write_failure_record(&real_repo_path, &pod_id, &task, &fix_notes, &git_diff_head(&repo_path));
            emit_pod(&app, &pod_id, "needs_you", "needs_you", &msg, None, None, None);
            eprintln!("[pod] {pod_id} capped at {MAX_ROUNDS} rounds - escalating");
            return PodTerminal::NeedsYou { reason: msg };
        }

        // BUILD ───────────────────────────────────────────────────────────────
        emit_pod(
            &app, &pod_id, "building", "step",
            if round == 0 { "Writing the code…" } else { "Fixing and rebuilding…" },
            None, None, None,
        );

        let build_task = if round == 0 {
            format!("{task}\n\nPlan:\n{plan}")
        } else {
            format!("The previous attempt had issues — please fix them.\n\n{fix_notes}")
        };

        // resume_session=true for all rounds: round 0 cold-starts (session cleared
        // above) and saves the sid; rounds 1+ resume that sid.
        let build_text = match spawn_agent_run(
            app.clone(),
            claude_path.clone(),
            children.clone(),
            reasons.clone(),
            "builder".to_string(),
            build_task,
            Some(pod_id.clone()),
            true, // resume_session — saves sid on round 0, resumes on 1+
            Some(repo_path.clone()),
            Some(true), // builder_write
            Some(builder_session_key.clone()), // namespaced so concurrent pods don't share a session
        ) {
            Ok((_, rx)) => {
                let t = rx.recv().unwrap_or_default();
                eprintln!("[pod] {pod_id} build round={round} text={} chars", t.len());
                t
            }
            Err(e) => {
                let reason = format!("Builder failed to start: {e}");
                emit_pod(&app, &pod_id, "building", "needs_you", &reason, None, None, None);
                return PodTerminal::NeedsYou { reason };
            }
        };

        // NEEDS YOU check (migration / destructive op)
        if let Some(pos) = build_text.find("NEEDS YOU:") {
            let reason = build_text[pos..].lines().next().unwrap_or("NEEDS YOU").to_string();
            emit_pod(&app, &pod_id, "building", "needs_you", &reason, None, None, None);
            eprintln!("[pod] {pod_id} builder surfaced NEEDS YOU - stopping");
            return PodTerminal::NeedsYou { reason };
        }

        last_commit_msg = extract_commit_msg(&build_text)
            .unwrap_or_else(|| "chore: automated change".to_string());

        // GATE ────────────────────────────────────────────────────────────────
        emit_pod(&app, &pod_id, "verifying", "step", "Checking it builds…", None, None, None);

        let gate = match crate::forge::run_verification_gate(repo_path.clone()) {
            Ok(g) => g,
            Err(e) => {
                fix_notes = format!("Verification gate error: {e}");
                round += 1;
                continue;
            }
        };

        eprintln!("[pod] {pod_id} gate round={round} passed={}", gate.passed);

        if !gate.passed {
            fix_notes = format!("Build gate failed ({}):\n{}", gate.command, gate.output);
            emit_pod(
                &app, &pod_id, "verifying", "step",
                &format!("Build check failed — round {} of {MAX_ROUNDS}.", round + 1),
                None, None, None,
            );
            round += 1;
            continue;
        }

        // REVIEW ──────────────────────────────────────────────────────────────
        emit_pod(&app, &pod_id, "reviewing", "step", "Reviewing the logic…", None, None, None);

        let diff = git_diff_head(&repo_path);
        let review_task = format!(
            "Review this change for correctness and quality.\n\n\
             Original request: {task}\n\nPlan:\n{plan}\n\nBuilder report:\n{build_text}\n\nGit diff HEAD:\n{diff}"
        );

        let review_text = match spawn_agent_run(
            app.clone(),
            claude_path.clone(),
            children.clone(),
            reasons.clone(),
            "reviewer".to_string(),
            review_task,
            Some(pod_id.clone()),
            false,
            Some(repo_path.clone()),
            Some(false),
            None,
        ) {
            Ok((_, rx)) => {
                let t = rx.recv().unwrap_or_default();
                eprintln!("[pod] {pod_id} review round={round} text={} chars", t.len());
                t
            }
            Err(e) => {
                let reason = format!("Reviewer failed to start: {e}");
                emit_pod(&app, &pod_id, "reviewing", "needs_you", &reason, None, None, None);
                return PodTerminal::NeedsYou { reason };
            }
        };

        match parse_review(&review_text) {
            Ok(()) => {
                // READY TO PUSH ───────────────────────────────────────────────
                // Capture the diff before committing — git diff HEAD goes empty
                // the moment the commit lands.
                let final_diff = git_diff_head(&repo_path);

                let branch = match commit_and_anchor(&repo_path, &pod_id, &last_commit_msg) {
                    Ok(b) => b,
                    Err(e) => {
                        let reason = format!("Failed to commit inside the worktree: {e}");
                        emit_pod(&app, &pod_id, "reviewing", "needs_you", &reason, None, None, None);
                        return PodTerminal::NeedsYou { reason };
                    }
                };

                eprintln!("[pod] {pod_id} READY TO PUSH - commit='{last_commit_msg}' branch={branch}");
                emit_pod_ready(
                    &app,
                    &pod_id,
                    "ready_to_push",
                    "ready_to_push",
                    "Done and safe — ready for you to publish.",
                    Some(last_commit_msg.clone()),
                    Some(final_diff.clone()),
                    Some(review_text.clone()),
                    Some(branch.clone()),
                );
                return PodTerminal::ReadyToPush {
                    commit_msg: last_commit_msg,
                    diff: final_diff,
                    reviewer_note: review_text,
                    branch,
                };
            }
            Err(notes) => {
                fix_notes = format!("Reviewer found issues:\n{notes}");
                emit_pod(
                    &app, &pod_id, "reviewing", "step",
                    &format!("Review found issues — round {} of {MAX_ROUNDS}.", round + 1),
                    None, None, None,
                );
                eprintln!("[pod] {pod_id} review FAIL round={round}: {notes:.80?}");
                round += 1;
            }
        }
    }
}

// ── Tauri command ─────────────────────────────────────────────────────────────

#[tauri::command]
pub fn run_pod(
    app: AppHandle,
    dispatch: State<'_, DispatchState>,
    agent_run: State<'_, AgentRunState>,
    repo_path: String,
    task: String,
    context: Option<String>,
    _opts: Option<PodOptions>,
) -> Result<String, String> {
    let pod_id = new_pod_id();
    let claude_path = dispatch.claude_path.lock().unwrap().clone();
    let children = agent_run.children.clone();
    let reasons = agent_run.reasons.clone();
    let pid = pod_id.clone();
    let repo_path = crate::agents::expand_tilde(&repo_path);

    std::thread::spawn(move || {
        let _ = pod_loop(app, claude_path, children, reasons, pid, repo_path, task, context);
    });

    Ok(pod_id)
}

// ── Unit tests (pure helpers — no Tauri runtime required) ─────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_plan_stops_at_marker() {
        let text = "Here is my plan.\nStep 1: do thing.\n---PLAN-READY---\nExtra text ignored.";
        assert_eq!(extract_plan(text), "Here is my plan.\nStep 1: do thing.");
    }

    #[test]
    fn extract_plan_no_marker_returns_full() {
        let text = "No marker here.";
        assert_eq!(extract_plan(text), "No marker here.");
    }

    #[test]
    fn extract_commit_msg_found() {
        let text = "Summary of work.\n---COMMIT: feat: add reverse fn---\nDone.";
        assert_eq!(extract_commit_msg(text), Some("feat: add reverse fn".to_string()));
    }

    #[test]
    fn extract_commit_msg_picks_last() {
        let text = "---COMMIT: first---\nmore work\n---COMMIT: second: the real one---";
        assert_eq!(extract_commit_msg(text), Some("second: the real one".to_string()));
    }

    #[test]
    fn extract_commit_msg_none_when_absent() {
        assert_eq!(extract_commit_msg("no marker here"), None);
    }

    #[test]
    fn parse_review_pass() {
        assert!(parse_review("Looks good.\n---REVIEW: PASS---").is_ok());
    }

    #[test]
    fn parse_review_fail_extracts_notes() {
        let text = "Issue found.\n---REVIEW: FAIL: missing error handling---";
        assert_eq!(parse_review(text), Err("missing error handling".to_string()));
    }

    #[test]
    fn parse_review_no_verdict_treated_as_pass() {
        assert!(parse_review("Reviewer said nothing useful.").is_ok());
    }
}
