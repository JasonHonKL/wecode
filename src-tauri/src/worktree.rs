//! Isolated agent worktrees (git worktree under `<project>/.worktrees/`), diffs, commit/push
//! and prompt-based changed-file prediction.
//!
//! Security invariants:
//! - Only directories strictly inside `<project>/.worktrees/` (after canonicalization) may be
//!   passed to diff/commit operations; the main worktree and anything outside are refused.
//! - Every git/gh invocation uses `Command::new` with separate arguments (never a shell) and a
//!   `-C <dir>` (or `current_dir`) instead of interpolated paths. Branch names are sanitized,
//!   rejected if they start with `-`, and validated with `git check-ref-format --branch`.
//! - No panics: all failures are returned as `Err(String)` with stderr context.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use globset::{Glob, GlobSet, GlobSetBuilder};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::rules::{
    ReviewRule, ReviewRules, ReviewValidation, RuleHit, RuleResult, RULE_AGENT, RULE_FORBID_PATH,
    RULE_NO_PATTERN, RULE_REQUIRE_PATH,
};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub relative_path: String,
    pub branch: String,
    pub head: String,
    pub is_main: bool,
    pub dirty_files: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeChangedFile {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSyncResult {
    pub committed: bool,
    pub commit_hash: Option<String>,
    pub pushed: bool,
    pub branch: String,
    pub pr_url: Option<String>,
    #[serde(default)]
    pub pr_number: Option<u32>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrReviewOutcome {
    pub event: String,
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PredictedPath {
    pub path: String,
    pub reason: String,
    pub symbols: Vec<String>,
    pub confidence: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestFile {
    pub path: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPullRequest {
    pub number: u64,
    pub title: String,
    pub head_branch: String,
    pub base_branch: String,
    pub author: String,
    pub url: String,
    pub is_draft: bool,
    pub updated_at: String,
    pub review_decision: Option<String>,
    pub merge_state_status: Option<String>,
    /// GitHub head commit SHA for the PR branch (when reported by gh).
    pub head_ref_oid: Option<String>,
    /// Matching local linked-worktree path when this PR branch is checked out.
    pub worktree_path: Option<String>,
    pub files: Vec<PullRequestFile>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPrAuthor {
    #[serde(default)]
    login: String,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPr {
    #[serde(default)]
    number: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    head_ref_name: String,
    #[serde(default)]
    base_ref_name: String,
    #[serde(default)]
    author: Option<GhPrAuthor>,
    #[serde(default)]
    url: String,
    #[serde(default)]
    is_draft: bool,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    review_decision: Option<String>,
    #[serde(default)]
    merge_state_status: Option<String>,
    #[serde(default)]
    head_ref_oid: String,
    #[serde(default)]
    files: Vec<PullRequestFile>,
}

/// Changes on a worktree branch relative to its base branch (committed + uncommitted).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffPayload {
    /// Base ref name the diff was computed against (provided ref or auto-detected ref).
    pub base: String,
    pub files: Vec<WorktreeChangedFile>,
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

/// Run `git -C <dir> <args...>` with no shell, no stdin and captured output.
fn run_git(dir: &Path, args: &[&str]) -> Result<Output, String> {
    Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("Failed to invoke git: {e}"))
}

fn stderr_summary(out: &Output) -> String {
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !err.is_empty() {
        return err;
    }
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !stdout.is_empty() {
        return stdout;
    }
    format!("exit status {}", out.status)
}

fn run_git_checked(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = run_git(dir, args)?;
    if !out.status.success() {
        return Err(format!(
            "git {} failed: {}",
            args.join(" "),
            stderr_summary(&out)
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// True when `git -C <dir> check-ref-format --branch <branch>` accepts the name. Never passes a
/// name starting with `-` (which could be parsed as an option).
fn check_ref_format_branch(dir: &Path, branch: &str) -> bool {
    if branch.is_empty() || branch.starts_with('-') || branch.chars().any(char::is_whitespace) {
        return false;
    }
    Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["check-ref-format", "--branch", branch])
        .stdin(Stdio::null())
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Owned worktree resolution
// ---------------------------------------------------------------------------

/// Canonicalize `worktree_arg` and require it to be strictly inside `<root>/.worktrees/`.
/// Refuses the main worktree, `.worktrees` itself, path traversal, missing `.worktrees`, and
/// symlink escapes (anything whose canonical path leaves the owned directory).
pub(crate) fn resolve_owned_worktree(project_root: &Path, worktree_arg: &str) -> Result<PathBuf, String> {
    let arg = worktree_arg.trim();
    if arg.is_empty() {
        return Err("Worktree path is empty".to_string());
    }
    let canonical_root =
        std::fs::canonicalize(project_root).map_err(|e| format!("Cannot resolve project root: {e}"))?;
    let worktrees_dir = canonical_root.join(".worktrees");
    let canonical_worktrees = std::fs::canonicalize(&worktrees_dir).map_err(|_| {
        "Project has no .worktrees directory (only agent worktrees under .worktrees/ can be modified)"
            .to_string()
    })?;
    if !canonical_worktrees.is_dir() || canonical_worktrees != worktrees_dir {
        return Err(
            "Refusing to use a .worktrees directory that is not the project's own .worktrees folder"
                .to_string(),
        );
    }

    let candidate = {
        let p = Path::new(arg);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            canonical_root.join(p)
        }
    };
    let canonical_wt = std::fs::canonicalize(&candidate)
        .map_err(|e| format!("Worktree directory does not exist ({arg}): {e}"))?;
    if !canonical_wt.is_dir() {
        return Err("Worktree path is not a directory".to_string());
    }
    if !canonical_wt.starts_with(&canonical_worktrees) || canonical_wt == canonical_worktrees {
        return Err("Refusing to modify a path outside project .worktrees/".to_string());
    }
    Ok(canonical_wt)
}

// ---------------------------------------------------------------------------
// Slug / branch sanitization
// ---------------------------------------------------------------------------

pub(crate) fn sanitize_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if matches!(ch, '-' | '_' | ' ' | '/' | '\\' | '.') && !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    let capped: String = trimmed.chars().take(40).collect();
    let capped = capped.trim_matches('-');
    if capped.is_empty() {
        "agent-task".to_string()
    } else {
        capped.to_string()
    }
}

pub(crate) fn sanitize_branch(dir: &Path, raw: &str, fallback_slug: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '/' | '.') {
            out.push(ch);
        } else if ch.is_whitespace() {
            out.push('-');
        }
    }

    let mut parts: Vec<String> = Vec::new();
    for part in out.split('/') {
        let mut p = part
            .trim_matches(|c| c == '-' || c == '.' || c == '_')
            .to_string();
        while p.contains("..") {
            p = p.replace("..", ".");
        }
        while p.ends_with('.') {
            p.pop();
        }
        if p.is_empty() || p == "." {
            continue;
        }
        if p.ends_with(".lock") {
            p.push('_');
        }
        parts.push(p);
    }

    let mut cleaned = parts.join("/");
    if cleaned.chars().count() > 100 {
        cleaned = cleaned
            .chars()
            .take(100)
            .collect::<String>()
            .trim_matches(|c| c == '/' || c == '-' || c == '.')
            .to_string();
    }
    let candidate = if cleaned.is_empty() {
        format!("agent/{fallback_slug}")
    } else {
        cleaned
    };
    if !candidate.starts_with('-') && check_ref_format_branch(dir, &candidate) {
        return candidate;
    }
    let fallback = format!("agent/{fallback_slug}");
    if check_ref_format_branch(dir, &fallback) {
        fallback
    } else {
        "agent/agent-task".to_string()
    }
}

// ---------------------------------------------------------------------------
// Status parsing
// ---------------------------------------------------------------------------

struct StatusEntry {
    code: String,
    path: String,
}

fn is_internal_worktree_path(path: &str) -> bool {
    let trimmed = path.trim_end_matches('/');
    trimmed == ".worktrees" || trimmed.starts_with(".worktrees/")
}

/// Parse `git status --porcelain -z` output. Each NUL-separated token starts with `XY ` and the
/// path; rename/copy entries (X or Y is `R`/`C`) are followed by a separate token holding the
/// original path, which is consumed and ignored (the new path is reported).
fn parse_porcelain_z(bytes: &[u8]) -> Vec<StatusEntry> {
    let mut entries = Vec::new();
    let mut tokens = bytes.split(|b| *b == 0);
    while let Some(tok) = tokens.next() {
        if tok.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(tok).into_owned();
        if text.len() < 4 {
            continue;
        }
        let mut chars = text.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        let rest = chars.as_str();
        let path = rest.strip_prefix(' ').unwrap_or(rest).to_string();
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            let _original_path = tokens.next();
        }
        entries.push(StatusEntry {
            code: format!("{x}{y}"),
            path,
        });
    }
    entries
}

fn status_entries(worktree: &Path) -> Result<Vec<StatusEntry>, String> {
    let out = run_git(worktree, &["status", "--porcelain", "-z"])?;
    if !out.status.success() {
        return Err(format!("git status failed: {}", stderr_summary(&out)));
    }
    Ok(parse_porcelain_z(&out.stdout)
        .into_iter()
        .filter(|e| !is_internal_worktree_path(&e.path))
        .collect())
}

fn count_dirty_files(dir: &Path) -> usize {
    status_entries(dir).map(|v| v.len()).unwrap_or(0)
}

/// Parse `git diff HEAD --numstat -z` output into `new_path -> (additions, deletions)`.
/// Rename/copy entries appear as `adds\tdels\t\0old\0new\0` in NUL mode.
fn parse_numstat_z(bytes: &[u8]) -> BTreeMap<String, (u32, u32)> {
    let mut map = BTreeMap::new();
    let mut tokens = bytes.split(|b| *b == 0);
    while let Some(tok) = tokens.next() {
        if tok.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(tok);
        let mut parts = text.splitn(3, '\t');
        let adds = parts
            .next()
            .unwrap_or("")
            .trim()
            .parse::<u32>()
            .unwrap_or(0);
        let dels = parts
            .next()
            .unwrap_or("")
            .trim()
            .parse::<u32>()
            .unwrap_or(0);
        let third = parts.next().unwrap_or("");
        if third.is_empty() {
            // Rename/copy: old path then new path.
            let _old = tokens.next();
            if let Some(new_path) = tokens.next() {
                let path = String::from_utf8_lossy(new_path).into_owned();
                map.insert(path, (adds, dels));
            }
        } else {
            map.insert(third.to_string(), (adds, dels));
        }
    }
    map
}

/// Best-effort line count for untracked files (not present in `git diff HEAD --numstat`).
fn count_lines_best_effort(path: &Path) -> u32 {
    let Ok(file) = std::fs::File::open(path) else {
        return 0;
    };
    let mut reader = BufReader::new(file);
    let mut buf = [0u8; 8192];
    let mut count: u32 = 0;
    let mut last_byte: Option<u8> = None;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let chunk = &buf[..n];
                count = count.saturating_add(chunk.iter().filter(|b| **b == b'\n').count() as u32);
                last_byte = Some(chunk[n - 1]);
            }
            Err(_) => break,
        }
    }
    if let Some(b) = last_byte {
        if b != b'\n' {
            count = count.saturating_add(1);
        }
    }
    count
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

pub fn list_worktrees(project_root: &Path) -> Result<Vec<WorktreeInfo>, String> {
    let out = run_git(project_root, &["worktree", "list", "--porcelain"])?;
    if !out.status.success() {
        return Err(format!(
            "git worktree list failed: {}",
            stderr_summary(&out)
        ));
    }

    let canonical_root =
        std::fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let text = String::from_utf8_lossy(&out.stdout);
    let mut items: Vec<WorktreeInfo> = Vec::new();
    let mut cur: Option<(PathBuf, String, String)> = None;

    let flush = |items: &mut Vec<WorktreeInfo>, cur: Option<(PathBuf, String, String)>| {
        let Some((path_buf, head, branch)) = cur else {
            return;
        };
        let canon = std::fs::canonicalize(&path_buf).unwrap_or(path_buf);
        let is_main = canon == canonical_root;
        let relative_path = canon
            .strip_prefix(&canonical_root)
            .ok()
            .map(|r| r.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ".".to_string());
        let head_short: String = head.chars().take(7).collect();
        let branch_name = if branch.is_empty() {
            "detached".to_string()
        } else {
            branch
                .strip_prefix("refs/heads/")
                .unwrap_or(&branch)
                .to_string()
        };
        items.push(WorktreeInfo {
            path: canon.to_string_lossy().to_string(),
            relative_path,
            branch: branch_name,
            head: head_short,
            is_main,
            dirty_files: count_dirty_files(&canon),
        });
    };

    for line in text.lines() {
        if line.trim().is_empty() {
            flush(&mut items, cur.take());
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            flush(&mut items, cur.take());
            cur = Some((PathBuf::from(rest.trim()), String::new(), String::new()));
        } else if let Some(rest) = line.strip_prefix("HEAD ") {
            if let Some((_, head, _)) = cur.as_mut() {
                *head = rest.trim().to_string();
            }
        } else if let Some(rest) = line.strip_prefix("branch ") {
            if let Some((_, _, branch)) = cur.as_mut() {
                *branch = rest.trim().to_string();
            }
        }
    }
    flush(&mut items, cur.take());
    Ok(items)
}

pub fn create_agent_worktree(
    project_root: &Path,
    slug_raw: &str,
    branch_raw: &str,
    base_branch: Option<&str>,
) -> Result<WorktreeInfo, String> {
    let canonical_root = std::fs::canonicalize(project_root)
        .map_err(|e| format!("Cannot resolve project root: {e}"))?;
    run_git_checked(&canonical_root, &["rev-parse", "--is-inside-work-tree"])?;

    let slug = sanitize_slug(slug_raw);
    let branch = sanitize_branch(&canonical_root, branch_raw, &slug);
    if branch.starts_with('-') {
        return Err("Invalid branch name".to_string());
    }

    let base = base_branch.map(str::trim).filter(|s| !s.is_empty());
    if let Some(base) = base {
        if base.starts_with('-')
            || base.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\0')
        {
            return Err(format!("Invalid base branch `{base}`"));
        }
    }

    let wt_parent = canonical_root.join(".worktrees");
    std::fs::create_dir_all(&wt_parent)
        .map_err(|e| format!("Failed to create .worktrees folder: {e}"))?;
    let canonical_parent =
        std::fs::canonicalize(&wt_parent).map_err(|e| format!("Failed to resolve .worktrees: {e}"))?;
    if canonical_parent != wt_parent {
        return Err("Refusing to create worktrees outside the project's .worktrees folder".to_string());
    }

    let mut target_dir = canonical_parent.join(&slug);
    let mut suffix = 2u32;
    while target_dir.exists() || std::fs::symlink_metadata(&target_dir).is_ok() {
        if suffix > 9_999 {
            return Err("Too many existing agent worktrees for this slug".to_string());
        }
        target_dir = canonical_parent.join(format!("{slug}-{suffix}"));
        suffix += 1;
    }

    let rel_path = target_dir
        .strip_prefix(&canonical_root)
        .map_err(|_| "Internal error: worktree path is not under the project root".to_string())?
        .to_string_lossy()
        .to_string();

    let mut args: Vec<String> = vec![
        "worktree".into(),
        "add".into(),
        rel_path.clone(),
        "-b".into(),
        branch.clone(),
    ];
    if let Some(base) = base {
        args.push(base.to_string());
    }
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run_git(&canonical_root, &arg_refs)?;
    if !out.status.success() {
        return Err(format!(
            "git worktree add failed: {}",
            stderr_summary(&out)
        ));
    }

    let head = run_git_checked(&target_dir, &["rev-parse", "--short", "HEAD"]).unwrap_or_default();
    Ok(WorktreeInfo {
        path: target_dir.to_string_lossy().to_string(),
        relative_path: rel_path,
        branch,
        head,
        is_main: false,
        dirty_files: 0,
    })
}

pub fn get_worktree_diff(
    project_root: &Path,
    worktree_arg: &str,
) -> Result<Vec<WorktreeChangedFile>, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;

    let mut stats: BTreeMap<String, (u32, u32)> = BTreeMap::new();
    if let Ok(num_out) = run_git(&wt, &["diff", "HEAD", "--numstat", "-z"]) {
        if num_out.status.success() {
            stats = parse_numstat_z(&num_out.stdout);
        }
    }

    let entries = status_entries(&wt)?;
    let mut files: BTreeMap<String, WorktreeChangedFile> = BTreeMap::new();
    for entry in entries {
        if entry.path.is_empty() || is_internal_worktree_path(&entry.path) {
            continue;
        }
        let code = entry.code.as_str();
        let status = if code == "??" || code.contains('C') {
            "added"
        } else if code.contains('D') {
            "deleted"
        } else if code.contains('A') {
            "added"
        } else {
            "modified"
        };
        let (mut additions, deletions) = stats.remove(&entry.path).unwrap_or((0, 0));
        if status == "added" && code == "??" && additions == 0 && deletions == 0 {
            // Untracked files are not part of `git diff HEAD`; count lines best-effort.
            additions = count_lines_best_effort(&wt.join(&entry.path));
        }
        files.insert(
            entry.path.clone(),
            WorktreeChangedFile {
                path: entry.path,
                status: status.to_string(),
                additions,
                deletions,
            },
        );
    }
    // BTreeMap iteration yields deterministic ordering by path.
    Ok(files.into_values().collect())
}

// ---------------------------------------------------------------------------
// Review diff (base branch -> worktree, committed + uncommitted changes)
// ---------------------------------------------------------------------------

/// Resolve the base ref to diff a worktree branch against: an explicit sanitized ref when
/// provided, otherwise the first of `origin/main`, `main`, `origin/master`, `master`,
/// `origin/HEAD` that resolves to a commit.
fn resolve_review_base(wt: &Path, base_branch: Option<&str>) -> Result<String, String> {
    let verifies = |candidate: &str| -> bool {
        let spec = format!("{candidate}^{{commit}}");
        match run_git(wt, &["rev-parse", "--verify", "--quiet", &spec]) {
            Ok(out) => out.status.success(),
            Err(_) => false,
        }
    };

    if let Some(raw) = base_branch {
        let base = raw.trim();
        if !base.is_empty() {
            if base.starts_with('-')
                || base.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\0')
            {
                return Err(format!("Invalid base branch: {base}"));
            }
            if !verifies(base) {
                return Err(format!("Base branch not found: {base}"));
            }
            return Ok(base.to_string());
        }
    }

    for candidate in ["origin/main", "main", "origin/master", "master", "origin/HEAD"] {
        if verifies(candidate) {
            return Ok(candidate.to_string());
        }
    }
    Err("Could not detect a base branch (tried main/master).".to_string())
}

/// Merge-base commit of `base` and `HEAD`, falling back to the `base` commit itself when
/// `merge-base` fails (e.g. unrelated histories).
fn review_merge_base(wt: &Path, base: &str) -> Result<String, String> {
    let base_commit = run_git_checked(wt, &["rev-parse", &format!("{base}^{{commit}}")])?;
    if base_commit.is_empty() {
        return Err(format!("Base branch not found: {base}"));
    }
    let out = run_git(wt, &["merge-base", base, "HEAD"])?;
    if out.status.success() {
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !text.is_empty() {
            return Ok(text);
        }
    }
    Ok(base_commit)
}

/// Resolve the base ref and merge-base commit for a worktree: explicit sanitized ref or
/// auto-detected default, then `git merge-base <base> HEAD` (falling back to the base commit).
pub fn resolve_base_and_merge_base(
    wt_canonical: &Path,
    base_branch: Option<&str>,
) -> Result<(String, String), String> {
    let base = resolve_review_base(wt_canonical, base_branch)?;
    let merge_base = review_merge_base(wt_canonical, &base)?;
    Ok((base, merge_base))
}

/// Parse `git diff --name-status -z <base>` output into `path -> status`
/// (`added` | `modified` | `deleted`). Renames/copies carry two paths (`status\0old\0new\0`);
/// the new path is used and classified R → modified, C → added.
fn parse_name_status_z(bytes: &[u8]) -> BTreeMap<String, String> {
    let mut out: BTreeMap<String, String> = BTreeMap::new();
    let mut tokens = bytes.split(|b| *b == 0);
    while let Some(status_tok) = tokens.next() {
        if status_tok.is_empty() {
            continue;
        }
        let status = String::from_utf8_lossy(status_tok);
        let code = status.chars().next().unwrap_or(' ');
        let path = if matches!(code, 'R' | 'C') {
            let _old = tokens.next();
            match tokens.next() {
                Some(new_path) => String::from_utf8_lossy(new_path).into_owned(),
                None => break,
            }
        } else {
            match tokens.next() {
                Some(path) => String::from_utf8_lossy(path).into_owned(),
                None => break,
            }
        };
        if path.is_empty() || is_internal_worktree_path(&path) {
            continue;
        }
        let mapped = match code {
            'A' | 'C' => "added",
            'D' => "deleted",
            _ => "modified",
        };
        out.insert(path, mapped.to_string());
    }
    out
}

fn parse_z_paths(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|b| *b == 0)
        .filter(|tok| !tok.is_empty())
        .map(|tok| String::from_utf8_lossy(tok).into_owned())
        .collect()
}

/// Best-effort line count for untracked text files; binary-ish (contains NUL) or unreadable
/// files return 0.
fn count_text_lines_best_effort(path: &Path) -> u32 {
    let Ok(file) = std::fs::File::open(path) else {
        return 0;
    };
    let mut reader = BufReader::new(file);
    let mut buf = [0u8; 8192];
    let mut count: u32 = 0;
    let mut last_byte: Option<u8> = None;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let chunk = &buf[..n];
                if chunk.contains(&0) {
                    return 0;
                }
                count = count.saturating_add(chunk.iter().filter(|b| **b == b'\n').count() as u32);
                last_byte = Some(chunk[n - 1]);
            }
            Err(_) => return 0,
        }
    }
    if let Some(b) = last_byte {
        if b != b'\n' {
            count = count.saturating_add(1);
        }
    }
    count
}

/// Changes in an owned worktree branch relative to its base branch: commits on the branch
/// since the merge-base plus staged/unstaged tracked changes and untracked files.
pub fn get_review_diff(
    project_root: &Path,
    worktree_arg: &str,
    base_branch: Option<&str>,
) -> Result<ReviewDiffPayload, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;
    let (base, merge_base) = resolve_base_and_merge_base(&wt, base_branch)?;

    let status_out = run_git(&wt, &["diff", "--name-status", "-z", &merge_base])?;
    if !status_out.status.success() {
        return Err(format!(
            "git diff --name-status failed: {}",
            stderr_summary(&status_out)
        ));
    }
    let statuses = parse_name_status_z(&status_out.stdout);

    let num_out = run_git(&wt, &["diff", "--numstat", "-z", &merge_base])?;
    if !num_out.status.success() {
        return Err(format!(
            "git diff --numstat failed: {}",
            stderr_summary(&num_out)
        ));
    }
    let mut stats = parse_numstat_z(&num_out.stdout);

    let mut files: BTreeMap<String, WorktreeChangedFile> = BTreeMap::new();
    for (path, status) in statuses {
        let (additions, deletions) = stats.remove(&path).unwrap_or((0, 0));
        files.insert(
            path.clone(),
            WorktreeChangedFile {
                path,
                status,
                additions,
                deletions,
            },
        );
    }

    let untracked_out = run_git(&wt, &["ls-files", "--others", "--exclude-standard", "-z"])?;
    if !untracked_out.status.success() {
        return Err(format!(
            "git ls-files failed: {}",
            stderr_summary(&untracked_out)
        ));
    }
    for path in parse_z_paths(&untracked_out.stdout) {
        if path.is_empty() || is_internal_worktree_path(&path) {
            continue;
        }
        if let Some(existing) = files.get_mut(&path) {
            if existing.status == "added"
                && existing.additions == 0
                && existing.deletions == 0
            {
                existing.additions = count_text_lines_best_effort(&wt.join(&path));
            }
            continue;
        }
        let additions = count_text_lines_best_effort(&wt.join(&path));
        files.insert(
            path.clone(),
            WorktreeChangedFile {
                path,
                status: "added".to_string(),
                additions,
                deletions: 0,
            },
        );
    }

    // BTreeMap iteration yields deterministic ordering by path.
    Ok(ReviewDiffPayload {
        base,
        files: files.into_values().collect(),
    })
}

/// Commits the worktree branch adds on top of the base branch (newest first, at most 50):
/// `git log <merge-base>..HEAD` with hash, short hash, subject, author and author date (ms).
pub fn get_review_commits(
    project_root: &Path,
    worktree_arg: &str,
    base_branch: Option<&str>,
) -> Result<Vec<ReviewCommit>, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;
    let (_base, merge_base) = resolve_base_and_merge_base(&wt, base_branch)?;
    let range = format!("{merge_base}..HEAD");
    let out = run_git(
        &wt,
        &[
            "-c",
            "core.quotepath=false",
            "log",
            "--no-color",
            "-n",
            "50",
            "--format=%H%x1f%h%x1f%an%x1f%at%x1f%s",
            &range,
        ],
    )?;
    if !out.status.success() {
        return Err(format!(
            "git log failed: {}",
            stderr_summary(&out)
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut commits: Vec<ReviewCommit> = Vec::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.splitn(5, '\u{1f}');
        let hash = parts.next().unwrap_or("").trim().to_string();
        let short_hash = parts.next().unwrap_or("").trim().to_string();
        let author = parts.next().unwrap_or("").trim().to_string();
        let at = parts.next().unwrap_or("").trim().parse::<i64>().unwrap_or(0);
        let subject = parts.next().unwrap_or("").to_string();
        if hash.is_empty() {
            continue;
        }
        commits.push(ReviewCommit {
            hash,
            short_hash,
            subject,
            author,
            date: at.saturating_mul(1000),
        });
        if commits.len() >= 50 {
            break;
        }
    }
    Ok(commits)
}

fn collect_branch_names(raw: &str, seen: &mut std::collections::HashSet<String>, out: &mut Vec<String>) {
    let mut names: Vec<String> = raw
        .lines()
        .map(str::trim)
        .filter_map(|full| {
            if full.is_empty() {
                return None;
            }
            // Use full ref names for HEAD filtering: `%(refname:short)` abbreviates
            // `refs/remotes/origin/HEAD` to just `origin`, which would leak through.
            let short = full
                .strip_prefix("refs/heads/")
                .or_else(|| full.strip_prefix("refs/remotes/"))
                .unwrap_or(full);
            if short == "HEAD" || short.ends_with("/HEAD") {
                None
            } else {
                Some(short.to_string())
            }
        })
        .collect();
    names.sort();
    for name in names {
        if seen.insert(name.clone()) {
            out.push(name);
        }
    }
}

/// Branch names available as a comparison base for this worktree: local branches
/// (`refs/heads`) sorted alphabetically first, then remote branches (`refs/remotes`) sorted
/// alphabetically; `HEAD`/`*/HEAD` entries omitted, deduplicated, capped at 150.
pub fn list_review_branches(
    project_root: &Path,
    worktree_arg: &str,
) -> Result<Vec<String>, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;
    let locals = run_git(
        &wt,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads",
        ],
    )?;
    if !locals.status.success() {
        return Err(format!(
            "git for-each-ref failed: {}",
            stderr_summary(&locals)
        ));
    }
    let remotes = run_git(
        &wt,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "refs/remotes",
        ],
    )?;
    if !remotes.status.success() {
        return Err(format!(
            "git for-each-ref failed: {}",
            stderr_summary(&remotes)
        ));
    }
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    collect_branch_names(&String::from_utf8_lossy(&locals.stdout), &mut seen, &mut out);
    collect_branch_names(&String::from_utf8_lossy(&remotes.stdout), &mut seen, &mut out);
    out.truncate(150);
    Ok(out)
}

// ---------------------------------------------------------------------------
// Review rules: deterministic checks & full validation
// ---------------------------------------------------------------------------

const MAX_ADDED_LINES: usize = 20_000;
const MAX_PATTERN_HITS: usize = 25;
const RULE_HIT_TEXT_MAX_CHARS: usize = 200;
const MAX_VALIDATION_CONTEXT_CHARS: usize = 14_000;
const DIFF_TRUNCATED_NOTE: &str = "\n…(diff truncated)";

/// One added line of the branch diff (tracked unified diff or untracked text file).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddedLine {
    pub file: String,
    pub line: u32,
    pub text: String,
}

fn now_unix_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn cap_rule_hit_text(s: &str) -> String {
    if s.chars().count() <= RULE_HIT_TEXT_MAX_CHARS {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(RULE_HIT_TEXT_MAX_CHARS - 1).collect();
        out.push('…');
        out
    }
}

fn unquote_git_path(path: &str) -> String {
    if path.len() >= 2 && path.starts_with('"') && path.ends_with('"') {
        let inner = &path[1..path.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('r') => out.push('\r'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        return out;
    }
    path.to_string()
}

fn parse_hunk_new_start(header: &str) -> Option<u32> {
    let plus = header.find(" +")?;
    let rest = &header[plus + 2..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().ok()
}

/// Parse `git diff --unified=0` output: track `+++ b/<path>`, hunk new-file start lines, and
/// collect every `+` line (excluding headers/binary files/internal `.worktrees/` paths).
fn parse_unified_zero_additions(diff: &str, added: &mut Vec<AddedLine>) {
    let mut current_file: Option<String> = None;
    let mut in_hunk = false;
    let mut new_line: u32 = 0;
    let mut binary = false;

    for raw in diff.lines() {
        if in_hunk {
            if let Some(rest) = raw.strip_prefix('+') {
                if let Some(file) = current_file.as_deref() {
                    if !is_internal_worktree_path(file) && added.len() < MAX_ADDED_LINES {
                        added.push(AddedLine {
                            file: file.to_string(),
                            line: new_line,
                            text: rest.to_string(),
                        });
                    }
                }
                new_line = new_line.saturating_add(1);
                if added.len() >= MAX_ADDED_LINES {
                    break;
                }
                continue;
            }
            if raw.starts_with('-') {
                continue;
            }
            if raw.starts_with(' ') {
                new_line = new_line.saturating_add(1);
                continue;
            }
            if raw.starts_with('\\') {
                continue;
            }
            in_hunk = false;
        }

        if raw.starts_with("diff --git ") {
            current_file = None;
            binary = false;
            continue;
        }
        if raw.starts_with("Binary files ") || raw.starts_with("GIT binary patch") {
            binary = true;
            continue;
        }
        if let Some(rest) = raw.strip_prefix("+++ ") {
            binary = false;
            let path = rest.trim();
            if path == "/dev/null" {
                current_file = None;
            } else {
                let path = path.strip_prefix("b/").unwrap_or(path);
                current_file = Some(unquote_git_path(path));
            }
            continue;
        }
        if raw.starts_with("--- ") {
            continue;
        }
        if raw.starts_with("@@ ") {
            new_line = parse_hunk_new_start(raw).unwrap_or(1);
            in_hunk = !binary;
        }
    }
}

/// Collect added lines of the worktree branch relative to `base_branch` (auto-detected when
/// `None`): tracked additions from `git diff --unified=0 <merge_base>` plus untracked text files
/// numbered from line 1. Capped at 20,000 lines.
pub fn collect_added_lines(
    worktree: &Path,
    base_branch: Option<&str>,
) -> Result<(String, Vec<AddedLine>), String> {
    let (base, merge_base) = resolve_base_and_merge_base(worktree, base_branch)?;
    let mut added: Vec<AddedLine> = Vec::new();

    let out = run_git(
        worktree,
        &[
            "-c",
            "core.quotepath=false",
            "diff",
            "--unified=0",
            "--no-color",
            &merge_base,
        ],
    )?;
    if !out.status.success() {
        return Err(format!("git diff failed: {}", stderr_summary(&out)));
    }
    let diff_text = String::from_utf8_lossy(&out.stdout);
    parse_unified_zero_additions(&diff_text, &mut added);

    if added.len() < MAX_ADDED_LINES {
        let untracked = run_git(
            worktree,
            &["ls-files", "--others", "--exclude-standard", "-z"],
        )?;
        if !untracked.status.success() {
            return Err(format!(
                "git ls-files failed: {}",
                stderr_summary(&untracked)
            ));
        }
        for path in parse_z_paths(&untracked.stdout) {
            if added.len() >= MAX_ADDED_LINES {
                break;
            }
            if path.is_empty() || is_internal_worktree_path(&path) {
                continue;
            }
            let Ok(bytes) = std::fs::read(worktree.join(&path)) else {
                continue;
            };
            if bytes.contains(&0) {
                continue; // binary-ish untracked file
            }
            let text = String::from_utf8_lossy(&bytes).replace("\r\n", "\n");
            for (idx, line) in text.lines().enumerate() {
                if added.len() >= MAX_ADDED_LINES {
                    break;
                }
                added.push(AddedLine {
                    file: path.clone(),
                    line: (idx + 1) as u32,
                    text: line.to_string(),
                });
            }
        }
    }

    Ok((base, added))
}

fn compile_glob_set(paths: Option<&[String]>) -> Option<GlobSet> {
    let paths = paths?;
    if paths.is_empty() {
        return None;
    }
    let mut builder = GlobSetBuilder::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let glob = Glob::new(trimmed).ok()?;
        builder.add(glob);
    }
    builder.build().ok()
}

fn evaluate_deterministic_rule(
    rule: &ReviewRule,
    changed_files: &[WorktreeChangedFile],
    added_lines: &[AddedLine],
) -> RuleResult {
    let result = |status: &str, message: String, hits: Vec<RuleHit>| RuleResult {
        id: rule.id.clone(),
        title: rule.title.clone(),
        kind: rule.kind.clone(),
        status: status.to_string(),
        message,
        hits,
    };

    match rule.kind.as_str() {
        RULE_NO_PATTERN => {
            let pattern = rule.pattern.as_deref().map(str::trim).unwrap_or("");
            let regex = if pattern.is_empty() {
                None
            } else {
                Regex::new(pattern).ok()
            };
            let Some(regex) = regex else {
                return result(
                    "skipped",
                    "Invalid pattern — fix the rule.".to_string(),
                    Vec::new(),
                );
            };
            let mut hits: Vec<RuleHit> = Vec::new();
            let mut total = 0usize;
            for line in added_lines {
                if regex.is_match(&line.text) {
                    total += 1;
                    if hits.len() < MAX_PATTERN_HITS {
                        hits.push(RuleHit {
                            file: line.file.clone(),
                            line: line.line,
                            text: cap_rule_hit_text(line.text.trim_end()),
                        });
                    }
                }
            }
            if total == 0 {
                result("pass", "No added lines matched.".to_string(), Vec::new())
            } else {
                let mut message = format!("{total} added line(s) matched this pattern.");
                if total > hits.len() {
                    message.push_str(&format!(" Showing the first {} hits.", hits.len()));
                }
                result("fail", message, hits)
            }
        }
        RULE_FORBID_PATH => {
            let Some(globset) = compile_glob_set(rule.paths.as_deref()) else {
                return result(
                    "skipped",
                    "Invalid path pattern — fix the rule.".to_string(),
                    Vec::new(),
                );
            };
            let hits: Vec<RuleHit> = changed_files
                .iter()
                .filter(|f| globset.is_match(&f.path))
                .map(|f| RuleHit {
                    file: f.path.clone(),
                    line: 0,
                    text: String::new(),
                })
                .collect();
            if hits.is_empty() {
                result(
                    "pass",
                    "No changed file matches the forbidden paths.".to_string(),
                    Vec::new(),
                )
            } else {
                let n = hits.len();
                result(
                    "fail",
                    format!("{n} changed file(s) match a forbidden path."),
                    hits,
                )
            }
        }
        RULE_REQUIRE_PATH => {
            let Some(globset) = compile_glob_set(rule.paths.as_deref()) else {
                return result(
                    "skipped",
                    "Invalid path pattern — fix the rule.".to_string(),
                    Vec::new(),
                );
            };
            if changed_files.iter().any(|f| globset.is_match(&f.path)) {
                result("pass", "Required path touched.".to_string(), Vec::new())
            } else {
                result(
                    "fail",
                    "No changed file matches the required paths.".to_string(),
                    Vec::new(),
                )
            }
        }
        RULE_AGENT => result(
            "skipped",
            "Checked when you run full validation with the agent.".to_string(),
            Vec::new(),
        ),
        _ => result("skipped", "Unknown rule kind.".to_string(), Vec::new()),
    }
}

/// Run the enabled deterministic rules (`no_pattern`, `forbid_path`, `require_path`) against a
/// worktree. `agent` rules are returned as skipped placeholders in their original order;
/// disabled rules are omitted.
pub fn run_deterministic_checks(
    project_root: &Path,
    worktree_arg: &str,
    base_branch: Option<&str>,
    rules: &ReviewRules,
) -> Result<ReviewValidation, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;
    let diff = get_review_diff(project_root, worktree_arg, base_branch)?;
    let head = run_git_checked(&wt, &["rev-parse", "--short", "HEAD"]).unwrap_or_default();

    let needs_added_lines = rules
        .rules
        .iter()
        .any(|r| r.enabled && r.kind == RULE_NO_PATTERN);
    let added_lines = if needs_added_lines {
        let (_, added) = collect_added_lines(&wt, Some(diff.base.as_str()))?;
        added
    } else {
        Vec::new()
    };

    let results: Vec<RuleResult> = rules
        .rules
        .iter()
        .filter(|r| r.enabled)
        .map(|rule| evaluate_deterministic_rule(rule, &diff.files, &added_lines))
        .collect();
    let passed = results.iter().all(|r| r.status != "fail");

    Ok(ReviewValidation {
        worktree_path: wt.to_string_lossy().to_string(),
        base: diff.base,
        head,
        passed,
        run_at: now_unix_ms(),
        results,
    })
}

fn diff_header_is_internal(header: &str) -> bool {
    let rest = header.strip_prefix("diff --git ").unwrap_or("");
    rest.split_whitespace().any(|token| {
        let path = token
            .strip_prefix("a/")
            .or_else(|| token.strip_prefix("b/"))
            .unwrap_or(token);
        is_internal_worktree_path(path)
    })
}

fn strip_internal_diff_sections(diff: &str) -> String {
    let mut out = String::new();
    let mut keep = true;
    for line in diff.lines() {
        if line.starts_with("diff --git ") {
            keep = !diff_header_is_internal(line);
        }
        if keep {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

fn cap_validation_context(text: String) -> String {
    if text.chars().count() <= MAX_VALIDATION_CONTEXT_CHARS {
        return text;
    }
    let keep = MAX_VALIDATION_CONTEXT_CHARS.saturating_sub(DIFF_TRUNCATED_NOTE.chars().count());
    let mut out: String = text.chars().take(keep).collect();
    out.push_str(DIFF_TRUNCATED_NOTE);
    out
}

/// Build the reviewer/agent validation context: base/branch/HEAD, changed file summary
/// (`status path (+adds -dels)`), and unified diff text vs the merge-base (internal
/// `.worktrees/` sections skipped, capped at ~14,000 chars with `…(diff truncated)`).
pub fn build_validation_diff_context(
    wt: &Path,
    base: &str,
    head: &str,
    files: &[WorktreeChangedFile],
) -> Result<String, String> {
    let merge_base = review_merge_base(wt, base)?;
    let branch = run_git_checked(wt, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_default();
    let mut ctx = String::new();
    ctx.push_str("Review validation context\n");
    ctx.push_str(&format!("Base: {base}\n"));
    ctx.push_str(&format!("Branch: {branch}\n"));
    ctx.push_str(&format!("HEAD: {head}\n"));
    ctx.push_str(&format!(
        "Changed files ({}):\n",
        files.len()
    ));
    if files.is_empty() {
        ctx.push_str("- (none)\n");
    } else {
        for f in files {
            ctx.push_str(&format!(
                "- [{}] {} (+{} -{})\n",
                f.status, f.path, f.additions, f.deletions
            ));
        }
    }

    let out = run_git(
        wt,
        &["-c", "core.quotepath=false", "diff", "--no-color", &merge_base],
    )?;
    if !out.status.success() {
        return Err(format!("git diff failed: {}", stderr_summary(&out)));
    }
    let raw_diff = String::from_utf8_lossy(&out.stdout);
    let filtered = strip_internal_diff_sections(&raw_diff);
    ctx.push_str("\n## Unified diff\n");
    if filtered.trim().is_empty() {
        ctx.push_str("(no tracked diff)\n");
    } else {
        ctx.push_str(filtered.trim_end());
        ctx.push('\n');
    }
    Ok(cap_validation_context(ctx))
}

/// Full pre-PR validation: deterministic checks followed by enabled `agent` rules judged by the
/// local agent, merged back in the original rule order. If no agent rules are enabled this is
/// identical to [`run_deterministic_checks`] and no agent is invoked.
#[allow(clippy::too_many_arguments)]
pub fn validate_review(
    project_root: &Path,
    worktree_arg: &str,
    base_branch: Option<&str>,
    rules: &ReviewRules,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    request_id: &str,
) -> Result<ReviewValidation, String> {
    let mut validation = run_deterministic_checks(project_root, worktree_arg, base_branch, rules)?;

    let agent_rules: Vec<(String, String)> = rules
        .rules
        .iter()
        .filter(|r| r.enabled && r.kind == RULE_AGENT)
        .map(|r| {
            let prompt = r
                .prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| r.title.clone());
            (r.id.clone(), prompt)
        })
        .collect();
    if agent_rules.is_empty() {
        return Ok(validation);
    }

    let wt = resolve_owned_worktree(project_root, worktree_arg)?;
    let diff = get_review_diff(project_root, worktree_arg, Some(validation.base.as_str()))?;
    let context =
        build_validation_diff_context(&wt, &validation.base, &validation.head, &diff.files)?;
    let verdicts = wecode_explain::run_agent_rule_check(
        &wt,
        &agent_rules,
        &context,
        agent_id,
        model,
        language,
        request_id,
    )
    .map_err(|e| format!("Agent rule check failed: {e}"))?;

    let verdict_by_id: BTreeMap<&str, &wecode_explain::AgentRuleVerdict> =
        verdicts.iter().map(|v| (v.id.as_str(), v)).collect();
    let deterministic_by_id: BTreeMap<&str, &RuleResult> = validation
        .results
        .iter()
        .map(|r| (r.id.as_str(), r))
        .collect();
    let mut merged: Vec<RuleResult> = Vec::new();
    for rule in rules.rules.iter().filter(|r| r.enabled) {
        if rule.kind == RULE_AGENT {
            match verdict_by_id.get(rule.id.as_str()) {
                Some(v) => merged.push(RuleResult {
                    id: rule.id.clone(),
                    title: rule.title.clone(),
                    kind: RULE_AGENT.to_string(),
                    status: v.status.clone(),
                    message: v.reason.clone(),
                    hits: Vec::new(),
                }),
                None => merged.push(RuleResult {
                    id: rule.id.clone(),
                    title: rule.title.clone(),
                    kind: RULE_AGENT.to_string(),
                    status: "warn".to_string(),
                    message: "The agent did not return a verdict for this rule.".to_string(),
                    hits: Vec::new(),
                }),
            }
        } else if let Some(existing) = deterministic_by_id.get(rule.id.as_str()) {
            merged.push((*existing).clone());
        }
    }
    validation.results = merged;
    validation.passed = validation.results.iter().all(|r| r.status != "fail");
    validation.run_at = now_unix_ms();
    Ok(validation)
}

// ---------------------------------------------------------------------------
// Review overview, change explanation context & read-only file source
// ---------------------------------------------------------------------------

/// Pure deterministic, graph-derived risk triage information for one changed symbol.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRiskAssessment {
    pub symbol_id: String,
    /// Deterministic 0..100 risk score.
    pub score: u32,
    /// `"high"` | `"medium"` | `"low"`.
    pub tier: String,
    /// Stable reason codes (localized by the UI).
    pub reasons: Vec<String>,
    pub fan_in: u32,
    pub fan_out: u32,
    /// Titles / ids of failed deterministic or agent rules that apply to this symbol.
    #[serde(default)]
    pub failed_rules: Vec<String>,
}

/// Everything the Review view needs for one worktree: git-changed files, changed symbols from
/// the graph diff, and the local neighborhood around those symbols.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewOverviewPayload {
    pub base: String,
    pub files: Vec<WorktreeChangedFile>,
    pub symbols: Vec<wecode_core::SymbolChange>,
    pub neighbors: Vec<wecode_core::NodeRef>,
    pub edges: Vec<wecode_core::EdgeInfo>,
    #[serde(default)]
    pub risk: Vec<ReviewRiskAssessment>,
}

/// One commit the reviewed branch adds on top of the base (`ReviewCommit` in wire.ts).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCommit {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author: String,
    /// Unix ms commit timestamp.
    pub date: i64,
}

/// Read-only source of a file inside an owned review worktree.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFileSource {
    pub path: String,
    pub content: String,
    pub language: String,
}

/// Derived explanation inputs for one changed symbol (`explain_change` /
/// `get_change_annotation`).
#[derive(Clone, Debug)]
pub struct ReviewChangeInfo {
    pub worktree_root: PathBuf,
    pub target_id: String,
    pub content_hash: String,
    pub context_text: String,
}

/// Derived inputs for the one-click PR / change-set overview explanation
/// (`explain_pr_overview` / `get_pr_overview_annotation`).
#[derive(Clone, Debug)]
pub struct PrOverviewInfo {
    pub target_id: String,
    pub content_hash: String,
    pub context_text: String,
    pub root: PathBuf,
}

const MAX_REVIEW_FILE_BYTES: u64 = 2 * 1024 * 1024;
const CHANGE_SOURCE_MAX_LINES: usize = 200;

fn review_index_db_path(data_dir: &Path, canonical_worktree: &Path) -> PathBuf {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    canonical_worktree.to_string_lossy().hash(&mut hasher);
    data_dir
        .join("review")
        .join(format!("{:016x}.db", hasher.finish()))
}

/// (Re)index an owned worktree into its stable review DB under `<data_dir>/review/`.
fn build_review_head_index(canonical_wt: &Path, data_dir: &Path) -> Result<PathBuf, String> {
    let head_db = review_index_db_path(data_dir, canonical_wt);
    if let Some(parent) = head_db.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create review index directory: {e}"))?;
    }
    wecode_core::index_project(canonical_wt, &head_db, &|_| {})
        .map_err(|e| format!("Failed to index worktree for review: {e}"))?;
    Ok(head_db)
}

fn sqlite_sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

static SNAPSHOT_BUILD_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static SNAPSHOT_STAGE_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn snapshot_stage_suffix() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        SNAPSHOT_STAGE_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}

fn read_pipe_to_string<R: Read + Send + 'static>(
    reader: Option<R>,
) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let Some(mut reader) = reader else {
            return String::new();
        };
        let mut buf: Vec<u8> = Vec::new();
        let _ = reader.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).trim().to_string()
    })
}

/// Materialize `merge_base` into `dest` via `git archive --format=tar <merge_base> | tar -xf -`.
fn extract_archive_into(project_root: &Path, merge_base: &str, dest: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest)
        .map_err(|e| format!("Failed to create base snapshot directory: {e}"))?;

    let mut git_cmd = Command::new("git");
    git_cmd
        .arg("-C")
        .arg(project_root)
        .args(["archive", "--format=tar", merge_base])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut git_child = git_cmd
        .spawn()
        .map_err(|e| format!("Failed to run git archive: {e}"))?;
    let git_stdout = git_child.stdout.take();
    let git_err_handle = read_pipe_to_string(git_child.stderr.take());
    let Some(git_stdout) = git_stdout else {
        let _ = git_child.kill();
        let _ = git_child.wait();
        let _ = git_err_handle.join();
        return Err("git archive produced no stdout".to_string());
    };

    let mut tar_cmd = Command::new("tar");
    tar_cmd
        .args(["-xf", "-", "-C"])
        .arg(dest)
        .stdin(Stdio::from(git_stdout))
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut tar_child = match tar_cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            let _ = git_child.kill();
            let _ = git_child.wait();
            let _ = git_err_handle.join();
            return Err(format!("Failed to run tar: {e}"));
        }
    };
    let tar_err_handle = read_pipe_to_string(tar_child.stderr.take());

    let tar_status = tar_child.wait();
    let git_status = git_child.wait();
    let tar_err = tar_err_handle.join().unwrap_or_default();
    let git_err = git_err_handle.join().unwrap_or_default();
    let tar_ok = matches!(tar_status, Ok(s) if s.success());
    let git_ok = matches!(git_status, Ok(s) if s.success());
    if git_ok && tar_ok {
        return Ok(());
    }

    let mut parts: Vec<String> = Vec::new();
    if !git_ok {
        let detail = if !git_err.is_empty() {
            git_err
        } else {
            match git_status {
                Ok(status) => format!("exit status {status}"),
                Err(e) => e.to_string(),
            }
        };
        parts.push(format!("git archive failed: {detail}"));
    }
    if !tar_ok {
        let detail = if !tar_err.is_empty() {
            tar_err
        } else {
            match tar_status {
                Ok(status) => format!("exit status {status}"),
                Err(e) => e.to_string(),
            }
        };
        parts.push(format!("tar failed: {detail}"));
    }
    Err(parts.join("; "))
}

fn copy_dir_tree(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("Failed to create directory: {e}"))?;
    let entries = std::fs::read_dir(src).map_err(|e| format!("Failed to read {}: {e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read {}: {e}", src.display()))?;
        let name = entry.file_name();
        if name.to_string_lossy() == ".git" {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        let file_type = entry
            .file_type()
            .map_err(|e| format!("Failed to stat {}: {e}", src_path.display()))?;
        if file_type.is_dir() {
            copy_dir_tree(&src_path, &dst_path)?;
        } else if file_type.is_symlink() {
            #[cfg(unix)]
            {
                let target = std::fs::read_link(&src_path)
                    .map_err(|e| format!("Failed to read link {}: {e}", src_path.display()))?;
                std::os::unix::fs::symlink(&target, &dst_path)
                    .map_err(|e| format!("Failed to copy symlink {}: {e}", src_path.display()))?;
            }
            #[cfg(not(unix))]
            {
                let _ = std::fs::copy(&src_path, &dst_path);
            }
        } else {
            std::fs::copy(&src_path, &dst_path)
                .map_err(|e| format!("Failed to copy {}: {e}", src_path.display()))?;
        }
    }
    Ok(())
}

/// Fallback materialization when archive/tar fails: temporary detached worktree under the
/// review cache dir, copied into `stage_src`, then always removed (even on error).
fn materialize_via_temp_worktree(
    project_root: &Path,
    review_dir: &Path,
    cache_key: &str,
    merge_base: &str,
    stage_src: &Path,
) -> Result<(), String> {
    let tmp_dir = review_dir.join(format!(
        "base-{cache_key}-worktree-{}",
        snapshot_stage_suffix()
    ));
    let tmp_str = tmp_dir.to_string_lossy().to_string();
    let _ = std::fs::remove_dir_all(&tmp_dir);
    let _ = run_git(project_root, &["worktree", "prune"]);

    let add = run_git(
        project_root,
        &["worktree", "add", "--detach", &tmp_str, merge_base],
    );
    let result = match add {
        Ok(out) if out.status.success() => copy_dir_tree(&tmp_dir, stage_src),
        Ok(out) => Err(format!("git worktree add failed: {}", stderr_summary(&out))),
        Err(e) => Err(e),
    };

    // Cleanup always runs, including on copy/index errors.
    let _ = run_git(project_root, &["worktree", "remove", "--force", &tmp_str]);
    if tmp_dir.exists() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
    let _ = run_git(project_root, &["worktree", "prune"]);
    result
}

fn cleanup_snapshot_staging(stage_src: &Path, stage_db: &Path) {
    let _ = std::fs::remove_dir_all(stage_src);
    let _ = std::fs::remove_file(stage_db);
    let _ = std::fs::remove_file(sqlite_sidecar(stage_db, "-wal"));
    let _ = std::fs::remove_file(sqlite_sidecar(stage_db, "-shm"));
}

/// Ensure a cached index + source tree exists for the merge-base commit:
/// `<data_dir>/review/base-<sha256(merge_base)[..16]>/` containing `src/`, `graph.db`, `marker`.
/// Reuses the cache when both exist and the marker matches; otherwise materializes the tree
/// (`git archive` + `tar`, falling back to a temporary detached worktree), indexes it into a
/// temporary DB, swaps into place, and writes the marker last.
pub fn ensure_base_snapshot_index(
    project_root: &Path,
    data_dir: &Path,
    merge_base: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let merge_base = merge_base.trim();
    if merge_base.is_empty()
        || merge_base.starts_with('-')
        || merge_base
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(format!("Invalid merge-base commit: {merge_base}"));
    }
    let canonical_root = std::fs::canonicalize(project_root)
        .map_err(|e| format!("Cannot resolve project root: {e}"))?;
    let data_dir_abs = if data_dir.is_absolute() {
        data_dir.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(data_dir))
            .unwrap_or_else(|_| data_dir.to_path_buf())
    };

    let digest = wecode_core::indexer::sha256_hex(merge_base.as_bytes());
    let cache_key = &digest[..16];
    let review_dir = data_dir_abs.join("review");
    let cache_dir = review_dir.join(format!("base-{cache_key}"));
    let src_dir = cache_dir.join("src");
    let db_path = cache_dir.join("graph.db");
    let marker_path = cache_dir.join("marker");

    let cache_hit = || -> bool {
        if db_path.is_file() && src_dir.is_dir() {
            if let Ok(marker) = std::fs::read_to_string(&marker_path) {
                if marker.trim() == merge_base {
                    return true;
                }
            }
        }
        false
    };
    if cache_hit() {
        return Ok((db_path, src_dir));
    }
    let _build_guard = SNAPSHOT_BUILD_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if cache_hit() {
        return Ok((db_path, src_dir));
    }

    std::fs::create_dir_all(&review_dir)
        .map_err(|e| format!("Failed to create review cache directory: {e}"))?;
    std::fs::create_dir_all(&cache_dir)
        .map_err(|e| format!("Failed to create base snapshot directory: {e}"))?;
    // Invalidate any stale marker while rebuilding so partial builds are never reused.
    let _ = std::fs::remove_file(&marker_path);

    let stage_id = snapshot_stage_suffix();
    let stage_src = cache_dir.join(format!("src.tmp-{stage_id}"));
    let stage_db = cache_dir.join(format!("graph.db.tmp-{stage_id}"));
    cleanup_snapshot_staging(&stage_src, &stage_db);
    std::fs::create_dir_all(&stage_src)
        .map_err(|e| format!("Failed to create base snapshot staging dir: {e}"))?;

    if let Err(archive_err) = extract_archive_into(&canonical_root, merge_base, &stage_src) {
        let _ = std::fs::remove_dir_all(&stage_src);
        std::fs::create_dir_all(&stage_src)
            .map_err(|e| format!("Failed to create base snapshot staging dir: {e}"))?;
        if let Err(worktree_err) = materialize_via_temp_worktree(
            &canonical_root,
            &review_dir,
            cache_key,
            merge_base,
            &stage_src,
        ) {
            cleanup_snapshot_staging(&stage_src, &stage_db);
            return Err(format!(
                "Failed to materialize base snapshot for {merge_base}: archive: {archive_err}; worktree fallback: {worktree_err}"
            ));
        }
    }

    if let Err(e) = wecode_core::index_project(&stage_src, &stage_db, &|_| {}) {
        cleanup_snapshot_staging(&stage_src, &stage_db);
        return Err(format!("Failed to index base snapshot {merge_base}: {e}"));
    }

    let replace_result = (|| -> Result<(), String> {
        if src_dir.exists() {
            std::fs::remove_dir_all(&src_dir)
                .map_err(|e| format!("Failed to replace base snapshot src dir: {e}"))?;
        }
        std::fs::rename(&stage_src, &src_dir)
            .map_err(|e| format!("Failed to move base snapshot src dir: {e}"))?;
        for suffix in ["", "-wal", "-shm"] {
            let target = if suffix.is_empty() {
                db_path.clone()
            } else {
                sqlite_sidecar(&db_path, suffix)
            };
            if target.exists() {
                std::fs::remove_file(&target)
                    .map_err(|e| format!("Failed to replace base snapshot db: {e}"))?;
            }
        }
        std::fs::rename(&stage_db, &db_path)
            .map_err(|e| format!("Failed to move base snapshot db: {e}"))?;
        for suffix in ["-wal", "-shm"] {
            let from = sqlite_sidecar(&stage_db, suffix);
            if from.exists() {
                let to = sqlite_sidecar(&db_path, suffix);
                std::fs::rename(&from, &to)
                    .map_err(|e| format!("Failed to move base snapshot db sidecar: {e}"))?;
            }
        }
        let marker_tmp = cache_dir.join(format!("marker.tmp-{stage_id}"));
        std::fs::write(&marker_tmp, merge_base)
            .map_err(|e| format!("Failed to write base snapshot marker: {e}"))?;
        std::fs::rename(&marker_tmp, &marker_path)
            .map_err(|e| format!("Failed to finalize base snapshot marker: {e}"))?;
        Ok(())
    })();
    if let Err(e) = replace_result {
        cleanup_snapshot_staging(&stage_src, &stage_db);
        return Err(e);
    }
    Ok((db_path, src_dir))
}

struct ReviewData {
    wt: PathBuf,
    base: String,
    merge_base: String,
    files: Vec<WorktreeChangedFile>,
    base_db: PathBuf,
    base_src: PathBuf,
    head_db: PathBuf,
    graph: wecode_core::ReviewGraphPayload,
}

/// Shared review-data pipeline: owned worktree + base/merge-base resolution, git diff files,
/// cached merge-base snapshot index, worktree head index, and the graph diff between them.
fn load_review_data(
    project_root: &Path,
    data_dir: &Path,
    worktree_arg: &str,
    base_branch: Option<&str>,
) -> Result<ReviewData, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;
    let (base, merge_base) = resolve_base_and_merge_base(&wt, base_branch)?;
    let diff = get_review_diff(project_root, worktree_arg, Some(base.as_str()))?;
    let head_db = build_review_head_index(&wt, data_dir)?;
    let (base_db, base_src) = ensure_base_snapshot_index(project_root, data_dir, &merge_base)?;
    let graph = wecode_core::diff_graphs(&base_db, &base_src, &head_db, &wt)
        .map_err(|e| format!("Graph diff failed: {e}"))?;
    Ok(ReviewData {
        wt,
        base,
        merge_base,
        files: diff.files,
        base_db,
        base_src,
        head_db,
        graph,
    })
}

const MAX_PR_OVERVIEW_CONTEXT_CHARS: usize = 16_000;
const MAX_PR_OVERVIEW_DIFF_SYMBOLS: usize = 15;
const PR_CONTEXT_TRUNCATED_NOTE: &str = "\n…(context truncated)";

fn cap_pr_overview_context(text: String) -> String {
    if text.chars().count() <= MAX_PR_OVERVIEW_CONTEXT_CHARS {
        return text;
    }
    let keep =
        MAX_PR_OVERVIEW_CONTEXT_CHARS.saturating_sub(PR_CONTEXT_TRUNCATED_NOTE.chars().count());
    let mut out: String = text.chars().take(keep).collect();
    out.push_str(PR_CONTEXT_TRUNCATED_NOTE);
    out
}

fn cap_text_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

fn symbol_kind_preferred(kind: &str) -> bool {
    matches!(kind, "function" | "method" | "class")
}

fn build_pr_overview_context(
    branch: &str,
    base: &str,
    merge_base: &str,
    head_short: &str,
    files: &[WorktreeChangedFile],
    symbols: &[wecode_core::SymbolChange],
) -> String {
    let merge_base_short: String = merge_base.chars().take(7).collect();
    let added = symbols.iter().filter(|s| s.change == "added").count();
    let modified = symbols.iter().filter(|s| s.change == "modified").count();
    let deleted = symbols.iter().filter(|s| s.change == "deleted").count();

    let mut ctx = String::new();
    ctx.push_str("Pull request / change set overview context\n");
    ctx.push_str(&format!("Branch: {branch}\n"));
    ctx.push_str(&format!("Base: {base} (merge-base {merge_base_short})\n"));
    ctx.push_str(&format!("HEAD: {head_short}\n"));
    ctx.push_str(&format!("Files changed: {}\n", files.len()));
    ctx.push_str(&format!(
        "Symbols changed: {} ({added} added, {modified} modified, {deleted} deleted)\n",
        symbols.len()
    ));
    ctx.push_str("When citing files, cite files relative to the worktree root.\n");

    ctx.push_str(&format!("\n## Changed files ({})\n", files.len()));
    if files.is_empty() {
        ctx.push_str("- (none)\n");
    } else {
        for f in files {
            ctx.push_str(&format!(
                "- [{}] {} (+{} -{})\n",
                f.status, f.path, f.additions, f.deletions
            ));
        }
    }

    ctx.push_str(&format!("\n## Changed symbols ({})\n", symbols.len()));
    if symbols.is_empty() {
        ctx.push_str("- (none)\n");
    } else {
        let mut by_file: BTreeMap<&str, Vec<&wecode_core::SymbolChange>> = BTreeMap::new();
        for symbol in symbols {
            by_file
                .entry(symbol.node.file_path.as_str())
                .or_default()
                .push(symbol);
        }
        for (file, list) in by_file {
            ctx.push_str(&format!("### {file}\n"));
            for symbol in list {
                let node = &symbol.node;
                ctx.push_str(&format!(
                    "- [{}] {} {} ({}:{}) +{} -{}\n",
                    symbol.change,
                    node.kind,
                    node.name,
                    node.file_path,
                    node.start_line,
                    symbol.additions,
                    symbol.deletions
                ));
                if let Some(sig) = node
                    .signature
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    ctx.push_str(&format!("  signature: {}\n", cap_text_chars(sig, 240)));
                }
            }
        }
    }

    ctx.push_str("\n## Condensed diffs (most significant changed symbols)\n");
    let mut ranked: Vec<&wecode_core::SymbolChange> = symbols.iter().collect();
    ranked.sort_by(|a, b| {
        let total_a = a.additions.saturating_add(a.deletions);
        let total_b = b.additions.saturating_add(b.deletions);
        total_b
            .cmp(&total_a)
            .then_with(|| {
                let pref_a = symbol_kind_preferred(&a.node.kind);
                let pref_b = symbol_kind_preferred(&b.node.kind);
                pref_b.cmp(&pref_a)
            })
            .then_with(|| a.node.file_path.cmp(&b.node.file_path))
            .then_with(|| a.node.start_line.cmp(&b.node.start_line))
            .then_with(|| a.node.name.cmp(&b.node.name))
            .then_with(|| a.node.id.cmp(&b.node.id))
    });
    ranked.truncate(MAX_PR_OVERVIEW_DIFF_SYMBOLS);
    if ranked.is_empty() {
        ctx.push_str("- (no symbol diffs)\n");
    } else {
        for symbol in ranked {
            let node = &symbol.node;
            ctx.push_str(&format!(
                "### [{}] {} {} ({}:{}) +{} -{}\n",
                symbol.change,
                node.kind,
                node.name,
                node.file_path,
                node.start_line,
                symbol.additions,
                symbol.deletions
            ));
            if symbol.diff.is_empty() {
                ctx.push_str("(no line changes)\n");
            } else {
                for line in &symbol.diff {
                    let prefix = match line.kind.as_str() {
                        "add" => "+",
                        "del" => "-",
                        _ => " ",
                    };
                    ctx.push_str(prefix);
                    ctx.push_str(&line.text);
                    ctx.push('\n');
                }
            }
        }
    }
    cap_pr_overview_context(ctx)
}

/// Build the one-click PR / change-set overview inputs: target id, deterministic hash of the
/// context, and the review context text (header, changed files, changed symbols grouped by
/// file, and condensed diffs of the most significant symbols), capped at ~16,000 chars.
pub fn pr_overview_info(
    project_root: &Path,
    data_dir: &Path,
    worktree_arg: &str,
    base_branch: Option<&str>,
) -> Result<PrOverviewInfo, String> {
    let data = load_review_data(project_root, data_dir, worktree_arg, base_branch)?;
    let head_short =
        run_git_checked(&data.wt, &["rev-parse", "--short", "HEAD"]).unwrap_or_default();
    let branch =
        run_git_checked(&data.wt, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_default();
    let context_text = build_pr_overview_context(
        &branch,
        &data.base,
        &data.merge_base,
        &head_short,
        &data.files,
        &data.graph.symbols,
    );
    let content_hash = wecode_core::indexer::sha256_hex(context_text.as_bytes());
    let target_id = format!("{}::PR", data.wt.to_string_lossy());
    Ok(PrOverviewInfo {
        target_id,
        content_hash,
        context_text,
        root: data.wt,
    })
}

/// Build the full review overview: git diff files against the base branch, graph diff symbols
/// (merge-base snapshot vs worktree index), and the local call/reference neighborhood of the
/// changed symbols. `_base_db` is retained for API compatibility and is no longer used as the
/// old side of the graph diff.
pub fn review_overview(
    project_root: &Path,
    _base_db: &Path,
    data_dir: &Path,
    worktree_arg: &str,
    base_branch: Option<&str>,
) -> Result<ReviewOverviewPayload, String> {
    let data = load_review_data(project_root, data_dir, worktree_arg, base_branch)?;
    // Fold deterministic pre-review rule failures into risk scoring (global failures
    // without file hits still raise every changed symbol's risk).
    let rules = crate::rules::load_rules(_base_db);
    let validation =
        run_deterministic_checks(project_root, worktree_arg, base_branch, &rules).ok();
    let risk = assess_review_risk_with_validation(&data.graph, &data.files, validation.as_ref());
    Ok(ReviewOverviewPayload {
        base: data.base,
        files: data.files,
        symbols: data.graph.symbols,
        neighbors: data.graph.neighbors,
        edges: data.graph.edges,
        risk,
    })
}

fn path_lower(path: &str) -> String {
    path.replace('\\', "/").to_ascii_lowercase()
}

fn is_test_path(path: &str) -> bool {
    let p = path_lower(path);
    let name = p.rsplit('/').next().unwrap_or(&p);
    p.starts_with("tests/")
        || p.contains("/tests/")
        || p.contains("/__tests__/")
        || p.starts_with("__tests__/")
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.ends_with("_test.go")
        || name.ends_with("_test.rs")
}

fn is_docs_or_i18n(path: &str, symbol: &wecode_core::SymbolChange) -> bool {
    let p = path_lower(path);
    let name = p.rsplit('/').next().unwrap_or(&p);
    name.ends_with(".md")
        || name.ends_with(".mdx")
        || name.ends_with(".json")
        || name.ends_with(".css")
        || name.ends_with(".scss")
        || p.contains("/i18n/")
        || p.contains("/locales/")
        || p.contains("/styles/")
        || (matches!(symbol.node.kind.as_str(), "property" | "field")
            && !symbol.node.is_exported
            && symbol.change == "modified"
            && symbol.additions <= 2
            && symbol.deletions <= 2)
}

fn is_security_boundary(path: &str) -> bool {
    let p = path_lower(path);
    [
        "auth",
        "security",
        "permission",
        "capabilities",
        "ipc",
        "commands.rs",
        "worktree.rs",
        "tauri.conf",
    ]
    .iter()
    .any(|needle| p.contains(needle))
}

/// Deterministically score every changed symbol from graph fan-in/fan-out, change kind,
/// exported API surface and security/boundary paths.
pub fn assess_review_risk(
    graph: &wecode_core::ReviewGraphPayload,
    files: &[WorktreeChangedFile],
) -> Vec<ReviewRiskAssessment> {
    assess_review_risk_with_validation(graph, files, None)
}

fn failed_rule_applies_to_symbol(
    result: &crate::rules::RuleResult,
    graph: &wecode_core::ReviewGraphPayload,
    symbol: &wecode_core::SymbolChange,
) -> bool {
    if result.status != "fail" {
        return false;
    }
    if result.hits.is_empty() {
        return true;
    }
    let sym_file = path_lower(&symbol.node.file_path);
    let hit_file_matches = result
        .hits
        .iter()
        .any(|h| path_lower(&h.file) == sym_file);
    if hit_file_matches {
        return true;
    }
    // A failed rule whose hits point only at files without changed symbols is a
    // change-set level failure (e.g. a required file was not added).
    let hits_any_symbol = result.hits.iter().any(|h| {
        let hf = path_lower(&h.file);
        graph
            .symbols
            .iter()
            .any(|s| path_lower(&s.node.file_path) == hf)
    });
    !hits_any_symbol
}

fn failed_rule_label(result: &crate::rules::RuleResult) -> String {
    let title = result.title.trim();
    if title.is_empty() {
        result.id.clone()
    } else {
        title.to_string()
    }
}

/// Risk scoring variant that folds failed deterministic / agent rule results into each symbol.
pub fn assess_review_risk_with_validation(
    graph: &wecode_core::ReviewGraphPayload,
    files: &[WorktreeChangedFile],
    validation: Option<&crate::rules::ReviewValidation>,
) -> Vec<ReviewRiskAssessment> {
    let failed_results: Vec<&crate::rules::RuleResult> = validation
        .map(|v| v.results.iter().filter(|r| r.status == "fail").collect())
        .unwrap_or_default();
    let all_tests = !files.is_empty() && files.iter().all(|f| is_test_path(&f.path));
    let any_test_changed = files.iter().any(|f| is_test_path(&f.path));
    let mut out: Vec<ReviewRiskAssessment> = Vec::with_capacity(graph.symbols.len());
    for symbol in &graph.symbols {
        let id = symbol.node.id.as_str();
        let fan_in = graph
            .edges
            .iter()
            .filter(|e| e.target == id && e.source != id)
            .count() as u32;
        let fan_out = graph
            .edges
            .iter()
            .filter(|e| e.source == id && e.target != id)
            .count() as u32;
        let file = &symbol.node.file_path;
        let test_only = is_test_path(file);
        let docs = is_docs_or_i18n(file, symbol);
        let boundary = is_security_boundary(file);
        let exported = symbol.node.is_exported;
        let mut reasons: Vec<String> = Vec::new();
        let mut failed_rules: Vec<String> = failed_results
            .iter()
            .filter(|r| failed_rule_applies_to_symbol(r, graph, symbol))
            .map(|r| failed_rule_label(r))
            .collect();
        failed_rules.sort();
        failed_rules.dedup();
        let mut score: u32 = 0;

        if failed_rules.is_empty() && docs {
            reasons.push("docs_or_i18n".to_string());
            out.push(ReviewRiskAssessment {
                symbol_id: symbol.node.id.clone(),
                score: 5,
                tier: "low".to_string(),
                reasons,
                fan_in,
                fan_out,
                failed_rules,
            });
            continue;
        }
        if failed_rules.is_empty() && (test_only || all_tests) {
            reasons.push("tests_only".to_string());
            out.push(ReviewRiskAssessment {
                symbol_id: symbol.node.id.clone(),
                score: 10,
                tier: "low".to_string(),
                reasons,
                fan_in,
                fan_out,
                failed_rules,
            });
            continue;
        }

        if !failed_rules.is_empty() {
            score += 60;
            reasons.push("failed_rule".to_string());
        }
        if exported && matches!(symbol.change.as_str(), "modified" | "deleted") {
            score += 40;
            reasons.push("public_api_changed".to_string());
        } else if exported && symbol.change == "added" {
            score += 25;
            reasons.push("public_api_added".to_string());
        }
        if boundary {
            score += 45;
            reasons.push("security_boundary".to_string());
        }
        if fan_in >= 5 {
            score += 35;
            reasons.push("high_fan_in".to_string());
        } else if fan_in >= 2 {
            score += 20;
            reasons.push("moderate_fan_in".to_string());
        } else if fan_in == 1 {
            score += 10;
            reasons.push("caller_impact".to_string());
        }
        if fan_out >= 5 {
            score += 10;
            reasons.push("high_fan_out".to_string());
        } else if fan_out > 0 {
            score += 5;
            reasons.push("calls_dependencies".to_string());
        }
        if (exported || fan_in > 0) && !any_test_changed {
            score += 10;
            reasons.push("missing_test_changes".to_string());
        }
        if failed_rules.is_empty() && !exported && fan_in == 0 && !boundary {
            score = score.min(10);
            reasons.push("leaf_helper".to_string());
        }
        if !failed_rules.is_empty() && !reasons.contains(&"failed_rule".to_string()) {
            reasons.push("failed_rule".to_string());
        }
        let tier = if !failed_rules.is_empty()
            || score >= 60
            || boundary
            || fan_in >= 5
            || (exported && symbol.change != "added")
        {
            "high"
        } else if score >= 25 || fan_in > 0 || fan_out > 0 || exported {
            "medium"
        } else {
            "low"
        };
        out.push(ReviewRiskAssessment {
            symbol_id: symbol.node.id.clone(),
            score: score.min(100),
            tier: tier.to_string(),
            reasons,
            fan_in,
            fan_out,
            failed_rules,
        });
    }
    out
}

fn cap_change_source(code: &str) -> String {
    let lines: Vec<&str> = code.lines().collect();
    if lines.len() <= CHANGE_SOURCE_MAX_LINES {
        return lines.join("\n");
    }
    let mut out = lines[..CHANGE_SOURCE_MAX_LINES].join("\n");
    out.push_str(&format!(
        "\n… ({} more lines omitted)",
        lines.len() - CHANGE_SOURCE_MAX_LINES
    ));
    out
}

/// Derive the reviewer context text, stable target id, and content hash for one changed symbol.
/// The old side (graph + source) comes from the cached merge-base snapshot and the new side
/// from the worktree head index, with the default auto-detected base branch.
pub fn review_change_info(
    project_root: &Path,
    base_db: &Path,
    data_dir: &Path,
    worktree_arg: &str,
    symbol_id: &str,
) -> Result<ReviewChangeInfo, String> {
    review_change_info_with_base(
        project_root,
        base_db,
        data_dir,
        worktree_arg,
        symbol_id,
        None,
    )
}

/// Like [`review_change_info`], with an explicit `base_branch` (`None` auto-detects
/// main/master); the old side/diff are computed against the merge-base of that chosen base.
pub fn review_change_info_with_base(
    project_root: &Path,
    _base_db: &Path,
    data_dir: &Path,
    worktree_arg: &str,
    symbol_id: &str,
    base_branch: Option<&str>,
) -> Result<ReviewChangeInfo, String> {
    let ReviewData {
        wt,
        files: _,
        base: _,
        merge_base: _,
        base_db: base_snapshot_db,
        base_src: base_snapshot_src,
        head_db,
        graph,
    } = load_review_data(project_root, data_dir, worktree_arg, base_branch)?;
    let symbol = graph
        .symbols
        .iter()
        .find(|s| s.node.id == symbol_id)
        .ok_or_else(|| "symbol not found in the change set".to_string())?;

    let old_code = if symbol.change == "added" {
        String::new()
    } else {
        wecode_core::get_node(&base_snapshot_db, &base_snapshot_src, symbol_id)
            .map(|d| d.code)
            .unwrap_or_default()
    };
    let new_code = if symbol.change == "deleted" {
        String::new()
    } else {
        wecode_core::get_node(&head_db, &wt, symbol_id)
            .map(|d| d.code)
            .unwrap_or_default()
    };

    let mut refs: BTreeMap<String, wecode_core::NodeRef> = BTreeMap::new();
    for n in &graph.neighbors {
        refs.insert(n.id.clone(), n.clone());
    }
    for s in &graph.symbols {
        refs.entry(s.node.id.clone())
            .or_insert_with(|| s.node.clone());
    }
    refs.insert(symbol.node.id.clone(), symbol.node.clone());

    struct Related {
        incoming: bool,
        edge_kind: String,
        other_kind: String,
        other_name: String,
        other_file: String,
        other_line: u32,
    }
    let mut related: Vec<Related> = Vec::new();
    let mut related_ids: BTreeSet<String> = BTreeSet::new();
    for edge in &graph.edges {
        let (other_id, incoming) = if edge.source == symbol_id && edge.target != symbol_id {
            (Some(&edge.target), false)
        } else if edge.target == symbol_id && edge.source != symbol_id {
            (Some(&edge.source), true)
        } else {
            (None, false)
        };
        let Some(other_id) = other_id else { continue };
        let Some(other) = refs.get(other_id) else {
            continue;
        };
        related_ids.insert(other.id.clone());
        related.push(Related {
            incoming,
            edge_kind: edge.kind.clone(),
            other_kind: other.kind.clone(),
            other_name: other.name.clone(),
            other_file: other.file_path.clone(),
            other_line: other.start_line,
        });
    }

    let mut ctx = String::new();
    ctx.push_str(&format!(
        "Changed symbol: {} ({})\n",
        symbol.node.name, symbol.node.kind
    ));
    ctx.push_str(&format!("Qualified name: {}\n", symbol.node.qualified_name));
    ctx.push_str(&format!(
        "Location: {}:{}-{}\n",
        symbol.node.file_path, symbol.node.start_line, symbol.node.end_line
    ));
    if let Some(sig) = symbol
        .node
        .signature
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        ctx.push_str(&format!("Signature: {sig}\n"));
    }
    ctx.push_str(&format!(
        "Change kind: {} (additions: {}, deletions: {})\n",
        symbol.change, symbol.additions, symbol.deletions
    ));
    ctx.push_str("\n## Direct callers / callees\n");
    if related.is_empty() {
        ctx.push_str("- (none recorded)\n");
    } else {
        for r in &related {
            ctx.push_str(&format!(
                "- {} ({}, {}:{}) — {} {}\n",
                r.other_name,
                r.other_kind,
                r.other_file,
                r.other_line,
                if r.incoming { "incoming" } else { "outgoing" },
                r.edge_kind
            ));
        }
    }
    ctx.push_str("\n## Old source (base)\n");
    if old_code.trim().is_empty() {
        ctx.push_str("(no previous source — symbol is new)\n");
    } else {
        ctx.push_str("```\n");
        ctx.push_str(&cap_change_source(&old_code));
        ctx.push_str("\n```\n");
    }
    ctx.push_str("\n## New source (worktree)\n");
    if new_code.trim().is_empty() {
        ctx.push_str("(no new source — symbol was deleted)\n");
    } else {
        ctx.push_str("```\n");
        ctx.push_str(&cap_change_source(&new_code));
        ctx.push_str("\n```\n");
    }
    ctx.push_str("\n## Condensed diff\n");
    if symbol.diff.is_empty() {
        ctx.push_str("(no line changes)\n");
    } else {
        for line in &symbol.diff {
            let prefix = match line.kind.as_str() {
                "add" => "+",
                "del" => "-",
                _ => " ",
            };
            ctx.push_str(prefix);
            ctx.push_str(&line.text);
            ctx.push('\n');
        }
    }

    let mut hash_input = String::new();
    hash_input.push_str(&symbol.change);
    hash_input.push('\n');
    hash_input.push_str(&old_code);
    hash_input.push_str("\n---\n");
    hash_input.push_str(&new_code);
    hash_input.push('\n');
    for id in &related_ids {
        hash_input.push_str(id);
        hash_input.push('\n');
    }
    let content_hash = wecode_core::indexer::sha256_hex(hash_input.as_bytes());
    let target_id = format!("{}::{}", wt.to_string_lossy(), symbol_id);

    Ok(ReviewChangeInfo {
        worktree_root: wt,
        target_id,
        content_hash,
        context_text: ctx,
    })
}

fn review_language_for_path(path: &str) -> &'static str {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    let ext = match file_name.rsplit_once('.') {
        Some((_, ext)) => ext.to_ascii_lowercase(),
        None => String::new(),
    };
    match ext.as_str() {
        "ts" => "typescript",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" => "javascript",
        "jsx" => "jsx",
        "json" => "json",
        "css" => "css",
        "html" | "htm" => "html",
        "md" | "mdx" => "markdown",
        "rs" => "rust",
        "py" => "python",
        "go" => "go",
        "cpp" | "cc" | "cxx" | "c++" => "cpp",
        "hpp" | "hh" | "hxx" | "h" => "cpp",
        "c" => "c",
        "yaml" | "yml" => "yaml",
        "toml" => "toml",
        "sh" | "bash" | "zsh" => "bash",
        _ => "unknown",
    }
}

/// Read a text file from an owned review worktree. Only paths that resolve strictly inside the
/// worktree are allowed; absolute paths, `..` segments, directories, symlink escapes, missing
/// files, and files larger than 2 MB are rejected.
pub fn read_review_file(
    project_root: &Path,
    worktree_arg: &str,
    file_path: &str,
) -> Result<ReviewFileSource, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;

    let unified = file_path.trim().replace('\\', "/");
    if unified.is_empty() || unified.contains('\0') || unified.starts_with('/') {
        return Err(format!("Invalid file path: {file_path}"));
    }
    if unified.len() >= 2 && unified.as_bytes()[1] == b':' {
        return Err(format!("Invalid file path: {file_path}"));
    }
    let mut segments: Vec<&str> = Vec::new();
    for seg in unified.split('/') {
        match seg {
            "" | "." => continue,
            ".." => return Err(format!("Invalid file path: {file_path}")),
            other => segments.push(other),
        }
    }
    if segments.is_empty() {
        return Err(format!("Invalid file path: {file_path}"));
    }
    let normalized_path = segments.join("/");

    let candidate = wt.join(&normalized_path);
    let canonical = match std::fs::canonicalize(&candidate) {
        Ok(path) => path,
        Err(_) => return Err(format!("File not found in worktree: {normalized_path}")),
    };
    if canonical == wt || !canonical.starts_with(&wt) {
        return Err(format!(
            "Refusing to read a path outside the worktree: {normalized_path}"
        ));
    }
    let meta = match std::fs::metadata(&canonical) {
        Ok(meta) => meta,
        Err(_) => return Err(format!("File not found in worktree: {normalized_path}")),
    };
    if !meta.is_file() {
        return Err(format!(
            "Not a regular file in worktree: {normalized_path}"
        ));
    }
    if meta.len() > MAX_REVIEW_FILE_BYTES {
        return Err(format!(
            "File exceeds the 2 MB size limit: {normalized_path} ({} bytes)",
            meta.len()
        ));
    }
    let bytes = match std::fs::read(&canonical) {
        Ok(bytes) => bytes,
        Err(_) => return Err(format!("File not found in worktree: {normalized_path}")),
    };
    if bytes.len() as u64 > MAX_REVIEW_FILE_BYTES {
        return Err(format!(
            "File exceeds the 2 MB size limit: {normalized_path}"
        ));
    }
    let content = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    };
    let language = review_language_for_path(&normalized_path).to_string();
    Ok(ReviewFileSource {
        path: normalized_path,
        content,
        language,
    })
}

fn truncate_note(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

fn build_sync_summary(
    committed: bool,
    pushed: bool,
    branch: &str,
    pr_url: Option<&str>,
    pr_requested: bool,
    pr_note: Option<&str>,
) -> String {
    let mut summary = match (committed, pushed, pr_url) {
        (true, true, Some(url)) => {
            format!("Committed and pushed `{branch}`; opened PR: {url}")
        }
        (false, true, Some(url)) => {
            format!("Pushed `{branch}` (no new commit); opened PR: {url}")
        }
        (true, true, None) => format!("Committed and pushed `{branch}`."),
        (false, true, None) => format!("Pushed `{branch}` (worktree was already clean)."),
        (true, false, _) => format!("Committed changes on `{branch}` in the isolated worktree."),
        (false, false, _) => format!("No uncommitted changes in worktree `{branch}`."),
    };
    if pr_requested && pr_url.is_none() {
        match pr_note {
            Some(note) if !note.is_empty() => {
                summary.push_str(&format!(" PR was not created: {note}"));
            }
            _ => summary.push_str(" PR was not created."),
        }
    }
    summary
}

const MAX_PR_LABEL_CHARS: usize = 100;
const MAX_PR_LABELS: usize = 20;
const MAX_PR_REVIEWER_CHARS: usize = 100;
const MAX_PR_REVIEWERS: usize = 15;
const MAX_PR_BASE_CHARS: usize = 200;
const MAX_PR_REVIEW_BODY_CHARS: usize = 20_000;

fn has_control_chars(s: &str) -> bool {
    s.chars().any(char::is_control)
}

/// Trim, drop empties, reject unsafe entries and dedupe labels preserving order.
fn normalize_pr_labels(labels: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in labels {
        let label = raw.trim();
        if label.is_empty() {
            continue;
        }
        if label.starts_with('-') || has_control_chars(label) {
            return Err(format!(
                "Invalid label {label:?}: labels cannot start with '-' or contain control characters."
            ));
        }
        if label.chars().count() > MAX_PR_LABEL_CHARS {
            return Err(format!(
                "Invalid label: labels must be at most {MAX_PR_LABEL_CHARS} characters."
            ));
        }
        if seen.insert(label.to_string()) {
            out.push(label.to_string());
            if out.len() > MAX_PR_LABELS {
                return Err(format!(
                    "Too many labels: at most {MAX_PR_LABELS} labels are allowed."
                ));
            }
        }
    }
    Ok(out)
}

/// Trim, drop empties, strip an optional leading `@`, validate GitHub login characters and
/// dedupe reviewers preserving order.
fn normalize_pr_reviewers(reviewers: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in reviewers {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let login = trimmed.strip_prefix('@').unwrap_or(trimmed);
        let valid_chars = !login.is_empty()
            && login
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-');
        if !valid_chars || login.starts_with('-') {
            return Err(format!(
                "Invalid reviewer {trimmed:?}: reviewers must be GitHub usernames (letters, digits, hyphens; optional leading '@') and cannot start with '-'."
            ));
        }
        if login.chars().count() > MAX_PR_REVIEWER_CHARS {
            return Err(format!(
                "Invalid reviewer: reviewer names must be at most {MAX_PR_REVIEWER_CHARS} characters."
            ));
        }
        if seen.insert(login.to_string()) {
            out.push(login.to_string());
            if out.len() > MAX_PR_REVIEWERS {
                return Err(format!(
                    "Too many reviewers: at most {MAX_PR_REVIEWERS} reviewers are allowed."
                ));
            }
        }
    }
    Ok(out)
}

/// Normalize an optional PR base branch. Empty/whitespace-only means "use the repo default".
fn normalize_pr_base(base_branch: Option<&str>) -> Result<Option<String>, String> {
    let trimmed = match base_branch.map(str::trim).filter(|s| !s.is_empty()) {
        Some(base) => base,
        None => return Ok(None),
    };
    if trimmed.starts_with('-')
        || trimmed.chars().any(char::is_whitespace)
        || has_control_chars(trimmed)
    {
        return Err(format!(
            "Invalid base branch {trimmed:?}: base branch cannot start with '-' or contain whitespace or control characters."
        ));
    }
    if trimmed.chars().count() > MAX_PR_BASE_CHARS {
        return Err(format!(
            "Invalid base branch: base branch must be at most {MAX_PR_BASE_CHARS} characters."
        ));
    }
    // `gh pr create --base` expects the GitHub branch name, not a local remote-tracking ref.
    let mut base = trimmed;
    for prefix in ["refs/remotes/", "refs/heads/"] {
        if let Some(rest) = base.strip_prefix(prefix) {
            base = rest;
        }
    }
    for remote in ["origin/", "upstream/"] {
        if let Some(rest) = base.strip_prefix(remote) {
            base = rest;
            break;
        }
    }
    if base.is_empty() {
        return Err("Invalid base branch: base branch name is empty.".to_string());
    }
    Ok(Some(base.to_string()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PrCreateOptions {
    base: Option<String>,
    labels: Vec<String>,
    reviewers: Vec<String>,
}

fn normalize_pr_create_options(
    base_branch: Option<&str>,
    labels: &[String],
    reviewers: &[String],
) -> Result<PrCreateOptions, String> {
    let base = normalize_pr_base(base_branch)?;
    let labels = normalize_pr_labels(labels)?;
    let reviewers = normalize_pr_reviewers(reviewers)?;
    Ok(PrCreateOptions {
        base,
        labels,
        reviewers,
    })
}

/// Build `gh pr create` arguments safely (each value is a separate argv entry, never a shell).
fn build_pr_create_args(
    title: &str,
    body: &str,
    head: &str,
    base_branch: Option<&str>,
    draft: bool,
    labels: &[String],
    reviewers: &[String],
) -> Result<Vec<String>, String> {
    let opts = normalize_pr_create_options(base_branch, labels, reviewers)?;
    let mut args = vec![
        "pr".to_string(),
        "create".to_string(),
        "--title".to_string(),
        title.to_string(),
        "--body".to_string(),
        body.to_string(),
        "--head".to_string(),
        head.to_string(),
    ];
    if let Some(base) = opts.base {
        args.push("--base".to_string());
        args.push(base);
    }
    if draft {
        args.push("--draft".to_string());
    }
    for label in opts.labels {
        args.push("--label".to_string());
        args.push(label);
    }
    for reviewer in opts.reviewers {
        args.push("--reviewer".to_string());
        args.push(reviewer);
    }
    Ok(args)
}

/// Parse the pull request number from a GitHub PR URL path (`/pull/<n>`).
fn parse_pr_number_from_url(url: &str) -> Option<u32> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_suffix = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    let without_slash = without_suffix.trim_end_matches('/');
    let idx = without_slash.rfind("/pull/")?;
    let rest = &without_slash[idx + "/pull/".len()..];
    let number = rest.split('/').next()?;
    if number.is_empty() || !number.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let parsed = number.parse::<u32>().ok()?;
    if parsed == 0 {
        None
    } else {
        Some(parsed)
    }
}

pub fn commit_and_push_worktree(
    project_root: &Path,
    worktree_arg: &str,
    message: &str,
    push: bool,
    create_pr: bool,
    pr_title: Option<&str>,
    pr_body: Option<&str>,
    base_branch: Option<&str>,
    draft: bool,
    labels: &[String],
    reviewers: &[String],
) -> Result<WorktreeSyncResult, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;

    // Validate PR options before mutating git state (only relevant when a PR will be attempted).
    let pr_options = if create_pr && push {
        let opts = normalize_pr_create_options(base_branch, labels, reviewers)?;
        if let Some(base) = opts.base.as_deref() {
            if !check_ref_format_branch(&wt, base) {
                return Err(format!("Invalid base branch `{base}`"));
            }
        }
        Some(opts)
    } else {
        None
    };

    let branch = run_git_checked(&wt, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    let branch = branch.trim().to_string();
    if branch.is_empty() || branch == "HEAD" || branch.starts_with('-') {
        return Err(
            "Cannot commit/push: worktree is detached or on an unsafe branch name".to_string(),
        );
    }
    if !check_ref_format_branch(&wt, &branch) {
        return Err(format!("Invalid branch name `{branch}`"));
    }

    let dirty = status_entries(&wt)?.len();
    let mut committed = false;
    if dirty > 0 {
        run_git_checked(&wt, &["add", "-A"])?;
        let trimmed = message.trim();
        let commit_message = if trimmed.is_empty() {
            "chore: agent changes"
        } else {
            trimmed
        };
        run_git_checked(&wt, &["commit", "-m", commit_message])?;
        committed = true;
    }

    let commit_hash = run_git_checked(&wt, &["rev-parse", "--short", "HEAD"]).ok();

    let mut pushed = false;
    if push {
        let out = run_git(&wt, &["push", "-u", "origin", &branch])?;
        if !out.status.success() {
            return Err(format!("git push failed: {}", stderr_summary(&out)));
        }
        pushed = true;
    }

    let mut pr_url: Option<String> = None;
    let mut pr_number: Option<u32> = None;
    let mut pr_note: Option<String> = None;
    // PR creation is only attempted after a successful push.
    if create_pr && pushed {
        let title = pr_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| branch.clone());
        let body = pr_body
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Created from WeCode isolated agent worktree.");
        if let Some(opts) = pr_options.as_ref() {
            match build_pr_create_args(
                &title,
                body,
                &branch,
                opts.base.as_deref(),
                draft,
                &opts.labels,
                &opts.reviewers,
            ) {
                Ok(args) => {
                    let result = Command::new("gh")
                        .current_dir(&wt)
                        .args(&args)
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .env("GH_PROMPT_DISABLED", "1")
                        .env("GH_NO_UPDATE_NOTIFIER", "1")
                        .output();
                    match result {
                        Ok(out) if out.status.success() => {
                            let stdout = String::from_utf8_lossy(&out.stdout);
                            let url = stdout
                                .lines()
                                .rev()
                                .map(str::trim)
                                .find(|l| !l.is_empty())
                                .unwrap_or("");
                            if url.is_empty() {
                                pr_note = Some("gh pr create returned no URL".to_string());
                            } else {
                                pr_url = Some(url.to_string());
                                pr_number = parse_pr_number_from_url(url);
                            }
                        }
                        Ok(out) => {
                            let detail = stderr_summary(&out);
                            pr_note = Some(format!(
                                "gh pr create failed: {}",
                                truncate_note(&detail, 300)
                            ));
                        }
                        Err(e) => {
                            pr_note = Some(format!("gh CLI is not available: {e}"));
                        }
                    }
                }
                Err(e) => {
                    pr_note = Some(e);
                }
            }
        }
    }

    let summary = build_sync_summary(
        committed,
        pushed,
        &branch,
        pr_url.as_deref(),
        create_pr && pushed,
        pr_note.as_deref(),
    );

    Ok(WorktreeSyncResult {
        committed,
        commit_hash,
        pushed,
        branch,
        pr_url,
        pr_number,
        summary,
    })
}

// ---------------------------------------------------------------------------
// Pull request review submission (`gh pr review`)
// ---------------------------------------------------------------------------

/// Map a review event to its canonical wire name and `gh pr review` flag.
fn pr_review_event(event: &str) -> Result<(&'static str, &'static str), String> {
    match event {
        "approve" => Ok(("approve", "--approve")),
        "request_changes" => Ok(("request_changes", "--request-changes")),
        "comment" => Ok(("comment", "--comment")),
        other => Err(format!(
            "Invalid review event {other:?} (expected approve, request_changes, or comment)."
        )),
    }
}

fn format_pr_review_summary(event: &str) -> &'static str {
    match event {
        "approve" => "Approved the pull request",
        "request_changes" => "Requested changes",
        "comment" => "Comment submitted",
        _ => "Review submitted",
    }
}

/// Normalize and validate a review body. Approve reviews may omit the body; comment and
/// request_changes reviews require a non-empty comment.
fn validate_pr_review_body(event: &str, body: Option<&str>) -> Result<String, String> {
    let canonical = pr_review_event(event)?.0;
    let body = body.map(str::trim).unwrap_or("");
    if body.contains('\0') {
        return Err("Review body cannot contain NUL characters.".to_string());
    }
    let len = body.chars().count();
    if len > MAX_PR_REVIEW_BODY_CHARS {
        return Err(format!(
            "Review body is too long ({len} characters; maximum {MAX_PR_REVIEW_BODY_CHARS})."
        ));
    }
    if canonical != "approve" && body.is_empty() {
        return Err(format!("Add a comment for `{canonical}` reviews."));
    }
    Ok(body.to_string())
}

fn build_pr_review_args(event: &str, body: &str) -> Result<Vec<String>, String> {
    let (_, flag) = pr_review_event(event)?;
    let mut args = vec![
        "pr".to_string(),
        "review".to_string(),
        flag.to_string(),
    ];
    if !body.is_empty() {
        args.push("--body".to_string());
        args.push(body.to_string());
    }
    Ok(args)
}

/// Submit a review (approve / request_changes / comment) on the GitHub PR for the worktree's
/// current branch via `gh pr review`.
pub fn submit_pr_review(
    project_root: &Path,
    worktree_arg: &str,
    event: &str,
    body: Option<&str>,
) -> Result<PrReviewOutcome, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;
    let (canonical_event, _) = pr_review_event(event)?;
    let body = validate_pr_review_body(canonical_event, body)?;
    let args = build_pr_review_args(canonical_event, &body)?;

    let out = Command::new("gh")
        .current_dir(&wt)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "GitHub CLI (`gh`) is not installed or not on PATH.".to_string()
            } else {
                format!("Failed to invoke gh: {e}")
            }
        })?;
    if !out.status.success() {
        let detail = truncate_note(&stderr_summary(&out), 400);
        return Err(format!("gh pr review failed: {detail}"));
    }
    Ok(PrReviewOutcome {
        event: canonical_event.to_string(),
        summary: format_pr_review_summary(canonical_event).to_string(),
    })
}

fn normalize_optional(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn build_open_prs(prs: Vec<GhPr>, worktrees: &[WorktreeInfo]) -> Vec<OpenPullRequest> {
    let mut worktree_by_branch: BTreeMap<String, String> = BTreeMap::new();
    for wt in worktrees {
        if !wt.is_main {
            worktree_by_branch
                .entry(wt.branch.clone())
                .or_insert_with(|| wt.path.clone());
        }
    }

    prs.into_iter()
        .map(|pr| {
            let author = match pr.author {
                Some(author) if !author.login.trim().is_empty() => author.login.trim().to_string(),
                Some(author) => author.name.unwrap_or_default().trim().to_string(),
                None => String::new(),
            };
            let worktree_path = worktree_by_branch.get(&pr.head_ref_name).cloned();
            OpenPullRequest {
                number: pr.number,
                title: pr.title,
                head_branch: pr.head_ref_name,
                base_branch: pr.base_ref_name,
                author,
                url: pr.url,
                is_draft: pr.is_draft,
                updated_at: pr.updated_at,
                review_decision: normalize_optional(pr.review_decision),
                merge_state_status: normalize_optional(pr.merge_state_status),
                head_ref_oid: normalize_optional(Some(pr.head_ref_oid)),
                worktree_path,
                files: pr.files,
            }
        })
        .collect()
}

/// Lists open GitHub pull requests for the project repository via the local `gh` CLI.
/// Results are enriched with any matching local `.worktrees/` checkout branch.
pub fn list_open_pull_requests(project_root: &Path) -> Result<Vec<OpenPullRequest>, String> {
    let canonical_root = std::fs::canonicalize(project_root)
        .map_err(|e| format!("Cannot resolve project root: {e}"))?;
    const FIELDS: &str =
        "number,title,headRefName,baseRefName,author,url,isDraft,updatedAt,reviewDecision,mergeStateStatus,headRefOid,files";
    let out = Command::new("gh")
        .current_dir(&canonical_root)
        .args([
            "pr", "list", "--state", "open", "--limit", "30", "--json", FIELDS,
        ])
        .stdin(Stdio::null())
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "GitHub CLI (`gh`) is not installed or not on PATH.".to_string()
            } else {
                format!("Failed to invoke gh: {e}")
            }
        })?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("gh exited with status {}", out.status)
        };
        return Err(format!("gh pr list failed: {detail}"));
    }
    let prs: Vec<GhPr> = serde_json::from_slice(&out.stdout)
        .map_err(|e| format!("Could not parse gh pr list output: {e}"))?;
    let worktrees = list_worktrees(&canonical_root).unwrap_or_default();
    Ok(build_open_prs(prs, &worktrees))
}

// ---------------------------------------------------------------------------
// Prompt path prediction
// ---------------------------------------------------------------------------

fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{20000}'..='\u{2A6DF}'
            | '\u{2A700}'..='\u{2EBEF}'
            | '\u{30000}'..='\u{3134F}'
    )
}

/// Extract up to 8 search tokens from a prompt: ASCII identifiers/words (lowercased, stop words
/// removed), plus CJK bigrams when ASCII tokens are scarce so pure-Chinese prompts still match
/// Chinese identifiers/docs via substring search.
fn prompt_tokens(prompt: &str) -> Vec<String> {
    const STOP_WORDS: &[&str] = &[
        "the", "and", "for", "with", "that", "this", "from", "into", "when", "make", "add",
        "update", "fix", "modify", "change", "create", "new", "file", "function", "code",
        "please", "help", "should", "need", "want", "also", "ensure", "agent", "work",
    ];
    const MAX_TOKENS: usize = 8;
    let stop: HashSet<&str> = STOP_WORDS.iter().copied().collect();
    let mut tokens: Vec<String> = Vec::new();

    for raw in prompt.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '/')) {
        let t = raw.trim_matches('/');
        if t.len() < 3 {
            continue;
        }
        let lower = t.to_ascii_lowercase();
        if stop.contains(lower.as_str()) || tokens.contains(&lower) {
            continue;
        }
        tokens.push(lower);
        if tokens.len() >= MAX_TOKENS {
            break;
        }
    }

    if tokens.len() < MAX_TOKENS {
        let chars: Vec<char> = prompt.chars().collect();
        let mut i = 0usize;
        while i < chars.len() && tokens.len() < MAX_TOKENS {
            if is_cjk(chars[i]) {
                let start = i;
                while i < chars.len() && is_cjk(chars[i]) {
                    i += 1;
                }
                for pair in chars[start..i].windows(2) {
                    let bigram: String = pair.iter().collect();
                    if !tokens.contains(&bigram) {
                        tokens.push(bigram);
                        if tokens.len() >= MAX_TOKENS {
                            break;
                        }
                    }
                }
            } else {
                i += 1;
            }
        }
    }

    tokens
}

pub fn predict_prompt_paths(
    db_path: &Path,
    prompt: &str,
    limit: usize,
) -> Result<Vec<PredictedPath>, String> {
    if !wecode_core::has_index(db_path) {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 20);
    let tokens = prompt_tokens(prompt);
    if tokens.is_empty() {
        return Ok(Vec::new());
    }

    struct Acc {
        score: f64,
        first_token: String,
        symbols: Vec<String>,
    }
    let mut by_file: BTreeMap<String, Acc> = BTreeMap::new();
    for tok in &tokens {
        let Ok(hits) = wecode_core::search_nodes(db_path, tok, 10) else {
            continue;
        };
        for hit in hits {
            let entry = by_file
                .entry(hit.node.file_path.clone())
                .or_insert_with(|| Acc {
                    score: 0.0,
                    first_token: tok.clone(),
                    symbols: Vec::new(),
                });
            entry.score += hit.score;
            if hit.node.kind != "file"
                && !entry.symbols.contains(&hit.node.name)
                && entry.symbols.len() < 4
            {
                entry.symbols.push(hit.node.name.clone());
            }
        }
    }

    let mut ranked: Vec<(String, Acc)> = by_file.into_iter().collect();
    ranked.sort_by(|a, b| {
        b.1.score
            .partial_cmp(&a.1.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });

    Ok(ranked
        .into_iter()
        .take(limit)
        .map(|(path, acc)| PredictedPath {
            path,
            reason: format!("Matches `{}` in indexed code graph", acc.first_token),
            symbols: acc.symbols,
            confidence: if acc.score >= 3.5 {
                "high".to_string()
            } else {
                "medium".to_string()
            },
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) -> String {
        git_env(dir, &[], args)
    }

    fn git_env(dir: &Path, envs: &[(&str, &str)], args: &[&str]) -> String {
        let mut cmd = Command::new("git");
        cmd.arg("-C").arg(dir).args(args);
        for (k, v) in envs {
            cmd.env(k, v);
        }
        let out = cmd.output().expect("git should be runnable");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    struct TestRepo {
        _tmp: tempfile::TempDir,
        root: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().join("repo");
            std::fs::create_dir_all(root.join("src")).unwrap();
            git(&root, &["init", "-q"]);
            git(&root, &["config", "user.email", "agent-test@example.com"]);
            git(&root, &["config", "user.name", "Agent Test"]);
            git(&root, &["config", "commit.gpgsign", "false"]);
            std::fs::write(
                root.join("src/main.ts"),
                "export function main(): number {\n  return 1;\n}\n",
            )
            .unwrap();
            std::fs::write(
                root.join("src/remove.ts"),
                "export function removeMe(): number {\n  return 2;\n}\n",
            )
            .unwrap();
            std::fs::write(
                root.join("src/delete-me.ts"),
                "export function deleteMe(): number {\n  return 3;\n}\n",
            )
            .unwrap();
            git(&root, &["add", "-A"]);
            git(&root, &["commit", "-q", "-m", "init"]);
            TestRepo { _tmp: tmp, root }
        }
    }

    #[test]
    fn slug_and_branch_sanitization_is_safe() {
        assert_eq!(sanitize_slug("Feat: Add Foo!!"), "feat-add-foo");
        assert_eq!(sanitize_slug("src/foo_bar.baz"), "src-foo-bar-baz");
        assert_eq!(sanitize_slug("../../etc/passwd"), "etc-passwd");
        assert_eq!(sanitize_slug(".."), "agent-task");
        assert_eq!(sanitize_slug("中文提示"), "agent-task");
        assert_eq!(sanitize_slug("中文提示 修复 bug"), "bug");
        assert_eq!(sanitize_slug(""), "agent-task");
        assert_eq!(sanitize_slug("   \t\n "), "agent-task");
        assert!(sanitize_slug(&"a".repeat(100)).len() <= 40);
        assert_eq!(sanitize_slug(&"a".repeat(100)).len(), 40);
        for raw in ["", "..", "../..", "a/b\\c..d", "中文", "-lead", "--"] {
            let s = sanitize_slug(raw);
            assert!(!s.is_empty(), "empty slug for {raw:?}");
            assert!(!s.contains('/') && !s.contains('\\') && !s.contains('.') && !s.contains(".."));
            assert!(!s.starts_with('-') && !s.ends_with('-'));
        }

        let dir = Path::new(".");
        assert_eq!(sanitize_branch(dir, "feature/agent-add", "slug"), "feature/agent-add");
        assert_eq!(sanitize_branch(dir, "  My Branch!! ", "slug"), "My-Branch");
        assert_eq!(sanitize_branch(dir, "../../evil", "slug"), "evil");
        assert_eq!(sanitize_branch(dir, "-rf", "slug"), "rf");
        assert_eq!(sanitize_branch(dir, "---", "slug"), "agent/slug");
        assert_eq!(sanitize_branch(dir, "", "agent-task"), "agent/agent-task");
        assert_eq!(sanitize_branch(dir, "中文", "agent-task"), "agent/agent-task");
        assert_eq!(sanitize_branch(dir, "release/v1.2", "slug"), "release/v1.2");
        for raw in [
            "-evil", "--force", "..", "../../etc", "a..b", "foo.lock", "refs.lock",
            "foo@{bar", "@", "中文/分支", "feature//double", "/leading/trailing/",
        ] {
            let b = sanitize_branch(dir, raw, "agent-task");
            assert!(!b.is_empty(), "empty branch for {raw:?}");
            assert!(!b.starts_with('-'), "{raw:?} -> {b:?} must not look like a flag");
            assert!(!b.contains(".."), "{raw:?} -> {b:?} must not contain ..");
            assert!(check_ref_format_branch(dir, &b), "{raw:?} -> {b:?} fails git check-ref-format");
        }
        assert!(!check_ref_format_branch(dir, "-evil"));
        assert!(!check_ref_format_branch(dir, "bad name"));
        assert!(!check_ref_format_branch(dir, "a..b"));
    }

    #[test]
    fn resolve_owned_worktree_requires_strictly_owned_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        std::fs::create_dir_all(root.join("src")).unwrap();
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();

        // No .worktrees directory yet -> refuse everything.
        assert!(resolve_owned_worktree(&root, root.to_str().unwrap()).is_err());
        assert!(resolve_owned_worktree(&root, ".").is_err());

        std::fs::create_dir_all(root.join(".worktrees/agent-1")).unwrap();
        let owned = std::fs::canonicalize(root.join(".worktrees/agent-1")).unwrap();
        assert_eq!(
            resolve_owned_worktree(&root, ".worktrees/agent-1").unwrap(),
            owned
        );
        assert_eq!(
            resolve_owned_worktree(&root, &root.join(".worktrees/agent-1").to_string_lossy()).unwrap(),
            owned
        );

        // Main worktree and .worktrees itself are refused.
        assert!(resolve_owned_worktree(&root, root.to_str().unwrap()).is_err());
        assert!(resolve_owned_worktree(&root, ".").is_err());
        assert!(resolve_owned_worktree(&root, "").is_err());
        assert!(resolve_owned_worktree(&root, ".worktrees").is_err());
        assert!(resolve_owned_worktree(&root, ".worktrees/").is_err());

        // Outside paths, traversal, and lookalike sibling prefixes are refused.
        assert!(resolve_owned_worktree(&root, outside.to_str().unwrap()).is_err());
        assert!(resolve_owned_worktree(&root, ".worktrees/../src").is_err());
        assert!(resolve_owned_worktree(&root, ".worktrees/../../outside").is_err());
        std::fs::create_dir_all(root.join("src/nested")).unwrap();
        assert!(resolve_owned_worktree(&root, ".worktrees/../src/nested").is_err());
        std::fs::create_dir_all(root.join(".worktrees-evil/x")).unwrap();
        assert!(resolve_owned_worktree(&root, ".worktrees-evil/x").is_err());

        // Symlink inside .worktrees pointing outside (or to the main root) is refused.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join(".worktrees/escape")).unwrap();
            assert!(resolve_owned_worktree(&root, ".worktrees/escape").is_err());
            std::os::unix::fs::symlink(&root, root.join(".worktrees/to-main")).unwrap();
            assert!(resolve_owned_worktree(&root, ".worktrees/to-main").is_err());
        }

        // If .worktrees itself is a symlink escaping the project, everything is refused.
        let root2 = tmp.path().join("proj2");
        std::fs::create_dir_all(&root2).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root2.join(".worktrees")).unwrap();
            assert!(resolve_owned_worktree(&root2, ".worktrees").is_err());
            assert!(resolve_owned_worktree(&root2, outside.to_str().unwrap()).is_err());
        }
    }

    #[test]
    fn parses_gh_pr_list_and_matches_worktrees() {
        let raw = r#"[
            {
                "number": 42,
                "title": "feat: agent worktrees",
                "headRefName": "agent/worktrees",
                "baseRefName": "main",
                "author": {"login": "octocat", "name": "The Octocat"},
                "url": "https://github.com/acme/app/pull/42",
                "isDraft": false,
                "updatedAt": "2026-12-19T08:00:00Z",
                "reviewDecision": "",
                "mergeStateStatus": "CLEAN",
                "headRefOid": "1111111abcdef1234567890abcdef1234567890ab",
                "files": [{"path": "src/lib.rs", "additions": 12, "deletions": 3}]
            },
            {
                "number": 43,
                "title": "draft: docs",
                "headRefName": "docs/readme",
                "baseRefName": "main",
                "author": {"login": "", "name": "Docs Bot"},
                "url": "https://github.com/acme/app/pull/43",
                "isDraft": true,
                "updatedAt": "2026-12-19T09:00:00Z",
                "reviewDecision": "APPROVED",
                "mergeStateStatus": "BLOCKED",
                "headRefOid": "2222222abcdef1234567890abcdef1234567890ab",
                "files": []
            }
        ]"#;
        let prs: Vec<GhPr> = serde_json::from_str(raw).expect("parse gh fixture");
        let worktrees = vec![
            WorktreeInfo {
                path: "/repo".into(),
                relative_path: ".".into(),
                branch: "main".into(),
                head: "abc1234".into(),
                is_main: true,
                dirty_files: 0,
            },
            WorktreeInfo {
                path: "/repo/.worktrees/agent-worktrees".into(),
                relative_path: ".worktrees/agent-worktrees".into(),
                branch: "agent/worktrees".into(),
                head: "def5678".into(),
                is_main: false,
                dirty_files: 2,
            },
        ];
        let mapped = build_open_prs(prs, &worktrees);
        assert_eq!(mapped.len(), 2);
        assert_eq!(mapped[0].number, 42);
        assert_eq!(mapped[0].author, "octocat");
        assert_eq!(mapped[0].head_branch, "agent/worktrees");
        assert_eq!(mapped[0].review_decision, None);
        assert_eq!(mapped[0].merge_state_status.as_deref(), Some("CLEAN"));
        assert_eq!(
            mapped[0].head_ref_oid.as_deref(),
            Some("1111111abcdef1234567890abcdef1234567890ab")
        );
        assert_eq!(
            mapped[0].worktree_path.as_deref(),
            Some("/repo/.worktrees/agent-worktrees")
        );
        assert_eq!(mapped[0].files.len(), 1);
        assert_eq!(mapped[0].files[0].additions, 12);
        assert_eq!(mapped[1].author, "Docs Bot");
        assert_eq!(mapped[1].review_decision.as_deref(), Some("APPROVED"));
        assert!(mapped[1].is_draft);
        assert_eq!(mapped[1].worktree_path, None);
    }

    #[test]
    fn worktree_creation_diff_commit_and_rejections() {
        let repo = TestRepo::new();
        let root = &repo.root;

        let wt = create_agent_worktree(root, "Feat: Agent Task", "feature/agent-task", None).unwrap();
        assert_eq!(wt.branch, "feature/agent-task");
        assert_eq!(wt.relative_path, ".worktrees/feat-agent-task");
        assert!(!wt.is_main);
        assert_eq!(wt.dirty_files, 0);
        assert!(!wt.head.is_empty(), "head should be recorded");
        let wt_path = PathBuf::from(&wt.path);
        assert!(wt_path.is_dir());
        let canon_worktrees = std::fs::canonicalize(root.join(".worktrees")).unwrap();
        assert!(std::fs::canonicalize(&wt_path).unwrap().starts_with(&canon_worktrees));
        assert_eq!(git(&wt_path, &["rev-parse", "--abbrev-ref", "HEAD"]), "feature/agent-task");
        assert!(get_worktree_diff(root, &wt.path).unwrap().is_empty());

        // Same slug again gets a suffixed directory; Chinese slug falls back to agent-task.
        let wt2 = create_agent_worktree(root, "Feat: Agent Task", "feature/agent-task-2", None).unwrap();
        assert_eq!(wt2.relative_path, ".worktrees/feat-agent-task-2");
        let wt_cn = create_agent_worktree(root, "中文任务", "", None).unwrap();
        assert_eq!(wt_cn.relative_path, ".worktrees/agent-task");
        assert_eq!(wt_cn.branch, "agent/agent-task");

        // Creating with an existing branch fails cleanly and does not leak a worktree dir.
        let err = create_agent_worktree(root, "dup-branch", "feature/agent-task", None).unwrap_err();
        assert!(!err.is_empty(), "branch collision should surface git stderr");

        // list_worktrees includes main + agent worktrees; main dirty count ignores .worktrees/.
        let listed = list_worktrees(root).unwrap();
        let main = listed.iter().find(|w| w.is_main).expect("main worktree listed");
        assert_eq!(main.relative_path, ".");
        assert_eq!(main.dirty_files, 0, "internal .worktrees/ entries are not dirty files");
        assert!(listed
            .iter()
            .any(|w| w.relative_path == ".worktrees/feat-agent-task" && w.branch == "feature/agent-task"));
        assert!(listed.iter().any(|w| w.relative_path == ".worktrees/feat-agent-task-2"));
        assert!(listed.iter().any(|w| w.relative_path == ".worktrees/agent-task" && w.branch == "agent/agent-task"));

        // Changes inside the owned worktree: modify, untracked add, delete, staged rename.
        std::fs::write(
            wt_path.join("src/main.ts"),
            "export function main(): number {\n  return 42;\n}\n",
        )
        .unwrap();
        std::fs::write(
            wt_path.join("src/added.ts"),
            "export const added = 1;\nexport const two = 2;\n",
        )
        .unwrap();
        std::fs::remove_file(wt_path.join("src/delete-me.ts")).unwrap();
        git(&wt_path, &["mv", "src/remove.ts", "src/moved.ts"]);
        // Internal .worktrees paths inside the worktree are skipped.
        std::fs::create_dir_all(wt_path.join(".worktrees")).unwrap();
        std::fs::write(wt_path.join(".worktrees/scratch.txt"), "noise\n").unwrap();

        let diff = get_worktree_diff(root, &wt.path).unwrap();
        let paths: Vec<&str> = diff.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            vec!["src/added.ts", "src/delete-me.ts", "src/main.ts", "src/moved.ts"],
            "sorted by path, .worktrees skipped, rename reported under new path: {diff:?}"
        );
        let added = diff.iter().find(|f| f.path == "src/added.ts").unwrap();
        assert_eq!(added.status, "added");
        assert_eq!(added.additions, 2, "untracked file lines counted best-effort");
        assert_eq!(added.deletions, 0);
        let modified = diff.iter().find(|f| f.path == "src/main.ts").unwrap();
        assert_eq!(modified.status, "modified");
        assert_eq!((modified.additions, modified.deletions), (1, 1));
        let deleted = diff.iter().find(|f| f.path == "src/delete-me.ts").unwrap();
        assert_eq!(deleted.status, "deleted");
        assert_eq!((deleted.additions, deleted.deletions), (0, 3));
        let moved = diff.iter().find(|f| f.path == "src/moved.ts").unwrap();
        assert_eq!(moved.status, "modified");
        assert!(diff.iter().all(|f| f.path != "src/remove.ts"));

        // Relative worktree path works too.
        assert_eq!(
            get_worktree_diff(root, &wt.relative_path).unwrap(),
            diff
        );

        // Main worktree / outside paths are refused for diff + commit.
        assert!(get_worktree_diff(root, root.to_str().unwrap()).is_err());
        assert!(get_worktree_diff(root, ".").is_err());
        let outside = repo._tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        assert!(get_worktree_diff(root, outside.to_str().unwrap()).is_err());
        assert!(commit_and_push_worktree(root, root.to_str().unwrap(), "x", false, false, None, None, None, false, &[], &[]).is_err());
        assert!(commit_and_push_worktree(root, outside.to_str().unwrap(), "x", false, false, None, None, None, false, &[], &[]).is_err());

        // Commit (no push, no PR) commits everything inside the worktree only.
        let sync = commit_and_push_worktree(root, &wt.path, "feat: agent changes", false, false, None, None, None, false, &[], &[]).unwrap();
        assert!(sync.committed);
        assert!(sync.commit_hash.as_deref().map(|h| !h.is_empty()).unwrap_or(false));
        assert!(!sync.pushed);
        assert_eq!(sync.branch, "feature/agent-task");
        assert_eq!(sync.pr_url, None);
        assert!(sync.summary.contains("feature/agent-task"), "{}", sync.summary);
        assert_eq!(git(&wt_path, &["log", "-1", "--pretty=%s"]), "feat: agent changes");
        assert!(get_worktree_diff(root, &wt.path).unwrap().is_empty());
        assert_eq!(git(&wt_path, &["status", "--porcelain"]), "");
        // Main worktree untouched.
        assert_eq!(git(root, &["log", "-1", "--pretty=%s"]), "init");
        assert!(status_entries(root).unwrap().is_empty());

        // Clean worktree: no new commit; create_pr without push is a no-op (gh never invoked).
        let again = commit_and_push_worktree(root, &wt.path, "", false, true, Some("Title"), Some("Body"), None, false, &[], &[]).unwrap();
        assert!(!again.committed);
        assert!(!again.pushed);
        assert_eq!(again.pr_url, None);
        assert_eq!(again.commit_hash.as_deref(), sync.commit_hash.as_deref());
        assert!(again.summary.contains("No uncommitted changes"), "{}", again.summary);
        assert!(!again.summary.contains("PR"), "PR must not be requested without push: {}", again.summary);

        // Empty commit message falls back to a safe default.
        std::fs::write(
            wt_path.join("src/main.ts"),
            "export function main(): number {\n  return 7;\n}\n",
        )
        .unwrap();
        let defaulted = commit_and_push_worktree(root, &wt.path, "   ", false, false, None, None, None, false, &[], &[]).unwrap();
        assert!(defaulted.committed);
        assert_ne!(defaulted.commit_hash, sync.commit_hash);
        assert_eq!(git(&wt_path, &["log", "-1", "--pretty=%s"]), "chore: agent changes");
        assert!(get_worktree_diff(root, &wt.path).unwrap().is_empty());

        // Reject an invalid base branch (flag-like) without invoking git.
        assert!(create_agent_worktree(root, "base-test", "feature/base-test", Some("--help")).is_err());
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn arg_slices(args: &[String]) -> Vec<&str> {
        args.iter().map(String::as_str).collect()
    }

    #[test]
    fn build_pr_create_args_orders_and_normalizes_options() {
        let none: Vec<String> = Vec::new();
        let args = build_pr_create_args("My title", "My body", "feature/x", None, false, &none, &none).unwrap();
        assert_eq!(
            arg_slices(&args),
            vec![
                "pr", "create", "--title", "My title", "--body", "My body", "--head", "feature/x",
            ]
        );

        // Blank base is ignored.
        let args = build_pr_create_args("T", "B", "feature/x", Some("   "), false, &none, &none).unwrap();
        assert_eq!(
            arg_slices(&args),
            vec!["pr", "create", "--title", "T", "--body", "B", "--head", "feature/x"]
        );

        // Base, draft, labels (deduped/order preserved) and reviewers (optional @ stripped, deduped).
        let labels = strings(&[" bug ", "ui", "bug", "", "  ", "docs"]);
        let reviewers = strings(&["@alice", "bob", "alice", " @bob ", ""]);
        let args = build_pr_create_args(
            "My title",
            "Body with\nnewlines",
            "feature/x",
            Some("  main  "),
            true,
            &labels,
            &reviewers,
        )
        .unwrap();
        assert_eq!(
            arg_slices(&args),
            vec![
                "pr", "create",
                "--title", "My title",
                "--body", "Body with\nnewlines",
                "--head", "feature/x",
                "--base", "main",
                "--draft",
                "--label", "bug",
                "--label", "ui",
                "--label", "docs",
                "--reviewer", "alice",
                "--reviewer", "bob",
            ]
        );

        // Values that look like flags stay in their own argv slots (never merged/interpreted).
        let args = build_pr_create_args("--title", "--body", "feature/x", None, false, &none, &none).unwrap();
        assert_eq!(arg_slices(&args)[3], "--title");
        assert_eq!(arg_slices(&args)[5], "--body");
    }

    #[test]
    fn normalize_pr_base_strips_ref_and_remote_prefixes() {
        assert_eq!(normalize_pr_base(Some("main")).unwrap(), Some("main".to_string()));
        assert_eq!(normalize_pr_base(Some("  origin/main  ")).unwrap(), Some("main".to_string()));
        assert_eq!(normalize_pr_base(Some("upstream/release/2.0")).unwrap(), Some("release/2.0".to_string()));
        assert_eq!(normalize_pr_base(Some("refs/heads/main")).unwrap(), Some("main".to_string()));
        assert_eq!(
            normalize_pr_base(Some("refs/remotes/origin/main")).unwrap(),
            Some("main".to_string())
        );
        assert_eq!(normalize_pr_base(None).unwrap(), None);
        assert_eq!(normalize_pr_base(Some("   ")).unwrap(), None);
        assert!(normalize_pr_base(Some("origin/")).is_err());
        assert!(normalize_pr_base(Some("-main")).is_err());
    }

    #[test]
    fn pr_option_validation_rejects_unsafe_values() {
        assert!(build_pr_create_args("T", "B", "h", None, false, &[], &[]).is_ok());

        // Labels: leading dash, control chars, overlong and too many distinct entries.
        for bad in ["-evil", "line\nbreak", "nul\0byte", "tab\tlabel", "del\u{7f}"] {
            let err = build_pr_create_args("T", "B", "h", None, false, &[bad.to_string()], &[]).unwrap_err();
            assert!(err.contains("Invalid label"), "{bad:?} -> {err}");
        }
        let too_long = vec!["x".repeat(MAX_PR_LABEL_CHARS + 1)];
        assert!(build_pr_create_args("T", "B", "h", None, false, &too_long, &[])
            .unwrap_err()
            .contains("Invalid label"));
        // Exactly 100 chars is accepted.
        assert!(build_pr_create_args("T", "B", "h", None, false, &["x".repeat(MAX_PR_LABEL_CHARS)], &[]).is_ok());
        // 20 labels accepted; 21 distinct rejected.
        let twenty: Vec<String> = (0..MAX_PR_LABELS).map(|i| format!("label-{i}")).collect();
        assert!(build_pr_create_args("T", "B", "h", None, false, &twenty, &[]).is_ok());
        let twenty_one: Vec<String> = (0..=MAX_PR_LABELS).map(|i| format!("label-{i}")).collect();
        let err = build_pr_create_args("T", "B", "h", None, false, &twenty_one, &[]).unwrap_err();
        assert!(err.contains("Too many labels"), "{err}");
        // Duplicates do not count toward the cap and preserve first-seen order.
        let dup: Vec<String> = (0..25).map(|_| "same".to_string()).collect();
        assert_eq!(normalize_pr_labels(&dup).unwrap(), vec!["same".to_string()]);
        assert_eq!(
            normalize_pr_labels(&strings(&[" b ", "a", "b"])).unwrap(),
            strings(&["b", "a"])
        );

        // Reviewers: GitHub login characters only (optional leading @), no leading dash.
        for bad in ["-evil", "bad_user", "bad user", "bad\nuser", "bad\0", "@", "@@alice", "alice/bob"] {
            let err = build_pr_create_args("T", "B", "h", None, false, &[], &[bad.to_string()]).unwrap_err();
            assert!(err.contains("Invalid reviewer"), "{bad:?} -> {err}");
        }
        let too_long_r = vec!["a".repeat(MAX_PR_REVIEWER_CHARS + 1)];
        let err = build_pr_create_args("T", "B", "h", None, false, &[], &too_long_r).unwrap_err();
        assert!(err.contains("Invalid reviewer"), "{err}");
        assert!(build_pr_create_args("T", "B", "h", None, false, &[], &["Alice-1".to_string()]).is_ok());
        assert!(build_pr_create_args("T", "B", "h", None, false, &[], &["-bob".to_string()]).is_err());
        let fifteen: Vec<String> = (0..MAX_PR_REVIEWERS).map(|i| format!("user{i}")).collect();
        assert!(build_pr_create_args("T", "B", "h", None, false, &[], &fifteen).is_ok());
        let sixteen: Vec<String> = (0..=MAX_PR_REVIEWERS).map(|i| format!("user{i}")).collect();
        let err = build_pr_create_args("T", "B", "h", None, false, &[], &sixteen).unwrap_err();
        assert!(err.contains("Too many reviewers"), "{err}");
        // @ prefix normalization happens before dedupe.
        assert_eq!(
            normalize_pr_reviewers(&strings(&["@alice", "alice", " bob "])).unwrap(),
            strings(&["alice", "bob"])
        );

        // Base branch: leading dash, whitespace/control chars and overly long names rejected.
        for bad in ["-main", "bad name", "bad\nbase", "bad\tbase", "nul\0base"] {
            let err = build_pr_create_args("T", "B", "h", Some(bad), false, &[], &[]).unwrap_err();
            assert!(err.contains("Invalid base branch"), "{bad:?} -> {err}");
        }
        let long_base = "b".repeat(MAX_PR_BASE_CHARS + 1);
        let err = build_pr_create_args("T", "B", "h", Some(&long_base), false, &[], &[]).unwrap_err();
        assert!(err.contains("Invalid base branch"), "{err}");
        for good in ["main", "release/v1.2", "feature_x-1", "origin/main"] {
            assert!(
                build_pr_create_args("T", "B", "h", Some(good), false, &[], &[]).is_ok(),
                "{good}"
            );
        }
    }

    #[test]
    fn parses_pr_number_from_github_url() {
        assert_eq!(
            parse_pr_number_from_url("https://github.com/acme/app/pull/42"),
            Some(42)
        );
        assert_eq!(
            parse_pr_number_from_url("  https://github.com/acme/app/pull/123/  "),
            Some(123)
        );
        assert_eq!(
            parse_pr_number_from_url("https://github.com/acme/app/pull/7/files"),
            Some(7)
        );
        assert_eq!(
            parse_pr_number_from_url("https://github.com/acme/app/pull/7?foo=1#bar"),
            Some(7)
        );
        assert_eq!(
            parse_pr_number_from_url("https://github.com/acme/app/pull/4294967295"),
            Some(u32::MAX)
        );
        for bad in [
            "",
            "   ",
            "not a url",
            "https://github.com/acme/app",
            "https://github.com/acme/app/pull/",
            "https://github.com/acme/app/pull/abc",
            "https://github.com/acme/app/pull/0",
            "https://github.com/acme/app/pull/-5",
            "https://github.com/acme/app/pull/1.5",
            "https://github.com/acme/app/pull/999999999999999999999",
            "https://github.com/acme/app/issues/42",
        ] {
            assert_eq!(parse_pr_number_from_url(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn sync_result_and_review_outcome_serialize_camel_case() {
        let sync = WorktreeSyncResult {
            committed: true,
            commit_hash: Some("abc1234".into()),
            pushed: true,
            branch: "agent/x".into(),
            pr_url: Some("https://github.com/acme/app/pull/42".into()),
            pr_number: Some(42),
            summary: "done".into(),
        };
        let v = serde_json::to_value(&sync).unwrap();
        assert_eq!(v["prNumber"], 42);
        assert_eq!(v["prUrl"], "https://github.com/acme/app/pull/42");
        assert_eq!(v["commitHash"], "abc1234");
        assert!(v.get("pr_number").is_none());

        // Older payloads without prNumber still deserialize; None serializes as null.
        let old: WorktreeSyncResult = serde_json::from_str(
            r#"{"committed":false,"commitHash":null,"pushed":false,"branch":"b","prUrl":null,"summary":"s"}"#,
        )
        .unwrap();
        assert_eq!(old.pr_number, None);
        let v_none = serde_json::to_value(&old).unwrap();
        assert!(v_none.as_object().unwrap().contains_key("prNumber"));
        assert!(v_none["prNumber"].is_null());

        let outcome = PrReviewOutcome {
            event: "approve".into(),
            summary: "Approved the pull request".into(),
        };
        assert_eq!(
            serde_json::to_value(&outcome).unwrap(),
            serde_json::json!({"event": "approve", "summary": "Approved the pull request"})
        );
        let back: PrReviewOutcome =
            serde_json::from_value(serde_json::json!({"event": "comment", "summary": "s"})).unwrap();
        assert_eq!(back.event, "comment");
    }

    #[test]
    fn pr_review_helpers_map_events_and_validate_bodies() {
        assert_eq!(pr_review_event("approve").unwrap(), ("approve", "--approve"));
        assert_eq!(
            pr_review_event("request_changes").unwrap(),
            ("request_changes", "--request-changes")
        );
        assert_eq!(pr_review_event("comment").unwrap(), ("comment", "--comment"));
        for bad in ["", "Approve", "APPROVE", "request changes", "dismiss", "approve\n"] {
            let err = pr_review_event(bad).unwrap_err();
            assert!(err.contains("Invalid review event"), "{bad:?} -> {err}");
        }

        assert_eq!(
            arg_slices(&build_pr_review_args("approve", "").unwrap()),
            vec!["pr", "review", "--approve"]
        );
        assert_eq!(
            arg_slices(&build_pr_review_args("request_changes", "please fix").unwrap()),
            vec!["pr", "review", "--request-changes", "--body", "please fix"]
        );
        assert_eq!(
            arg_slices(&build_pr_review_args("comment", "looks good").unwrap()),
            vec!["pr", "review", "--comment", "--body", "looks good"]
        );
        // Body starting with '-' is passed as a separate argument value.
        assert_eq!(
            arg_slices(&build_pr_review_args("comment", "-not a flag").unwrap()),
            vec!["pr", "review", "--comment", "--body", "-not a flag"]
        );
        assert_eq!(
            arg_slices(&build_pr_review_args("approve", "ship it").unwrap()),
            vec!["pr", "review", "--approve", "--body", "ship it"]
        );
        assert!(build_pr_review_args("nope", "x").is_err());

        assert_eq!(format_pr_review_summary("approve"), "Approved the pull request");
        assert_eq!(format_pr_review_summary("request_changes"), "Requested changes");
        assert_eq!(format_pr_review_summary("comment"), "Comment submitted");

        // Approve allows empty/whitespace body; body is trimmed when present.
        assert_eq!(validate_pr_review_body("approve", None).unwrap(), "");
        assert_eq!(validate_pr_review_body("approve", Some("   ")).unwrap(), "");
        assert_eq!(validate_pr_review_body("approve", Some("  nice  ")).unwrap(), "nice");
        // Comment / request_changes require a non-empty body.
        for event in ["comment", "request_changes"] {
            for body in [None, Some(""), Some("   \n\t ")] {
                let err = validate_pr_review_body(event, body).unwrap_err();
                assert!(err.starts_with("Add a comment for"), "{event} {body:?} -> {err}");
            }
            assert_eq!(validate_pr_review_body(event, Some("  hello  ")).unwrap(), "hello");
        }
        // Overlong body rejected (20_000 chars allowed), NUL rejected.
        let max_body = "a".repeat(MAX_PR_REVIEW_BODY_CHARS);
        assert!(validate_pr_review_body("comment", Some(&max_body)).is_ok());
        let too_long = "a".repeat(MAX_PR_REVIEW_BODY_CHARS + 1);
        let err = validate_pr_review_body("approve", Some(&too_long)).unwrap_err();
        assert!(err.contains("too long"), "{err}");
        let err = validate_pr_review_body("comment", Some("bad\0body")).unwrap_err();
        assert!(err.contains("NUL"), "{err}");
    }

    #[test]
    fn submit_pr_review_validates_worktree_event_and_body_before_gh() {
        let repo = TestRepo::new();
        let root = &repo.root;
        let wt = create_agent_worktree(root, "review test", "feature/review-test", None).unwrap();
        let outside = repo._tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();

        // Main worktree and outside paths are refused.
        assert!(submit_pr_review(root, root.to_str().unwrap(), "approve", None).is_err());
        assert!(submit_pr_review(root, outside.to_str().unwrap(), "approve", None).is_err());

        // Invalid events are rejected before invoking gh.
        let err = submit_pr_review(root, &wt.path, "dismiss", None).unwrap_err();
        assert!(err.contains("Invalid review event"), "{err}");
        for bad in ["", "APPROVE", "request changes"] {
            assert!(
                submit_pr_review(root, &wt.path, bad, Some("body")).is_err(),
                "{bad:?}"
            );
        }

        // Comment / request_changes require a non-empty body.
        for event in ["comment", "request_changes"] {
            for body in [None, Some(""), Some("   ")] {
                let err = submit_pr_review(root, &wt.path, event, body).unwrap_err();
                assert!(err.starts_with("Add a comment"), "{event} {body:?} -> {err}");
            }
        }

        // Overlong bodies are rejected before invoking gh, even for approve.
        let too_long = "a".repeat(MAX_PR_REVIEW_BODY_CHARS + 1);
        let err = submit_pr_review(root, &wt.path, "approve", Some(&too_long)).unwrap_err();
        assert!(err.contains("too long"), "{err}");

        // Approve with an empty body passes validation up to the gh spawn.
        assert_eq!(validate_pr_review_body("approve", None).unwrap(), "");
        assert_eq!(pr_review_event("approve").unwrap(), ("approve", "--approve"));
    }

    #[test]
    fn commit_and_push_validates_pr_options_before_git_mutation() {
        let repo = TestRepo::new();
        let root = &repo.root;
        let wt = create_agent_worktree(root, "pr validation", "feature/pr-validation", None).unwrap();
        let wt_path = PathBuf::from(&wt.path);
        std::fs::write(
            wt_path.join("src/main.ts"),
            "export function main(): number {\n  return 99;\n}\n",
        )
        .unwrap();
        let before_head = git(&wt_path, &["rev-parse", "HEAD"]);

        // Invalid label / reviewer / base are rejected before any commit, push or gh call.
        let err = commit_and_push_worktree(
            root,
            &wt.path,
            "msg",
            true,
            true,
            None,
            None,
            None,
            false,
            &["-bad".to_string()],
            &[],
        )
        .unwrap_err();
        assert!(err.contains("Invalid label"), "{err}");
        let err = commit_and_push_worktree(
            root,
            &wt.path,
            "msg",
            true,
            true,
            None,
            None,
            None,
            false,
            &[],
            &["bad_user".to_string()],
        )
        .unwrap_err();
        assert!(err.contains("Invalid reviewer"), "{err}");
        let err = commit_and_push_worktree(
            root,
            &wt.path,
            "msg",
            true,
            true,
            None,
            None,
            Some("-main"),
            false,
            &[],
            &[],
        )
        .unwrap_err();
        assert!(err.contains("Invalid base branch"), "{err}");
        // No commit happened and the worktree is still dirty.
        assert_eq!(git(&wt_path, &["rev-parse", "HEAD"]), before_head);
        assert_eq!(git(&wt_path, &["status", "--porcelain"]), "M src/main.ts");

        // create_pr=false ignores invalid PR options and still commits locally (no push/gh).
        let sync = commit_and_push_worktree(
            root,
            &wt.path,
            "msg",
            false,
            false,
            None,
            None,
            Some("-bad"),
            true,
            &["-bad".to_string()],
            &["bad_user".to_string()],
        )
        .unwrap();
        assert!(sync.committed);
        assert!(!sync.pushed);
        assert_eq!(sync.pr_url, None);
        assert_eq!(sync.pr_number, None);

        // create_pr=true with push=false is a no-op for PR creation, so options are not validated.
        std::fs::write(
            wt_path.join("src/main.ts"),
            "export function main(): number {\n  return 100;\n}\n",
        )
        .unwrap();
        let sync = commit_and_push_worktree(
            root,
            &wt.path,
            "msg2",
            false,
            true,
            None,
            None,
            Some("-bad"),
            false,
            &["-bad".to_string()],
            &[],
        )
        .unwrap();
        assert!(sync.committed);
        assert!(!sync.pushed);
        assert_eq!(sync.pr_url, None);
        assert_eq!(sync.pr_number, None);
    }

    #[test]
    fn predict_prompt_paths_ranks_indexed_symbols_and_clamps_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(
            root.join("src/cart.ts"),
            "export function calculateTotal(items: number[]): number {\n  return items.reduce((a, b) => a + b, 0);\n}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/user.ts"),
            "export function loadUser(id: string): string {\n  return id;\n}\n",
        )
        .unwrap();
        let db = tmp.path().join("graph.db");

        // Unindexed DB -> empty result, no error.
        assert!(predict_prompt_paths(&db, "calculateTotal", 5).unwrap().is_empty());

        let summary = wecode_core::index_project(&root, &db, &|_| {}).unwrap();
        assert!(summary.files_indexed >= 2, "{summary:?}");
        assert!(wecode_core::has_index(&db));

        let predicted =
            predict_prompt_paths(&db, "Please update calculateTotal to apply discounts", 5).unwrap();
        assert!(!predicted.is_empty(), "expected predictions");
        assert_eq!(predicted[0].path, "src/cart.ts", "predictions: {predicted:?}");
        assert!(
            predicted[0].symbols.iter().any(|s| s == "calculateTotal"),
            "symbols: {:?}",
            predicted[0].symbols
        );
        assert!(predicted.iter().all(|p| p.path.starts_with("src/")));
        assert!(["high", "medium"].contains(&predicted[0].confidence.as_str()));
        assert!(!predicted[0].reason.is_empty());

        // Limit is clamped to 1..=20.
        assert_eq!(predict_prompt_paths(&db, "update calculateTotal and loadUser", 0).unwrap().len(), 1);
        assert_eq!(predict_prompt_paths(&db, "update calculateTotal and loadUser", 1).unwrap().len(), 1);
        assert!(predict_prompt_paths(&db, "update calculateTotal and loadUser", 1000).unwrap().len() <= 20);

        // Empty / stop-word-only prompts yield no predictions.
        assert!(predict_prompt_paths(&db, "   ", 5).unwrap().is_empty());
        assert!(predict_prompt_paths(&db, "please update the file", 5).unwrap().is_empty());

        // Pure Chinese prompts produce CJK bigram tokens and don't error.
        let tokens = prompt_tokens("请更新购物车计算总价的函数");
        assert!(tokens.iter().any(|t| t == "购物"), "tokens: {tokens:?}");
        assert!(tokens.iter().any(|t| t == "计算"), "tokens: {tokens:?}");
        assert!(tokens.len() <= 8);
        let _ = predict_prompt_paths(&db, "请更新购物车计算总价的函数", 5).unwrap();
    }

    /// Temp repo for review-diff tests: `src/a.ts`, `src/c.ts`, and nested `src/nested/deep.ts`
    /// committed on `default_branch`.
    fn init_review_repo(default_branch: &str) -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        std::fs::create_dir_all(root.join("src/nested")).unwrap();
        git(&root, &["init", "-q", "-b", default_branch]);
        git(&root, &["config", "user.email", "agent-test@example.com"]);
        git(&root, &["config", "user.name", "Agent Test"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        std::fs::write(
            root.join("src/a.ts"),
            "export const a = 1;\nexport const b = 2;\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/c.ts"),
            "export const c = 1;\nexport const keep = true;\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/nested/deep.ts"),
            "export const deep = true;\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "init"]);
        (tmp, root)
    }

    #[test]
    fn review_diff_covers_committed_and_uncommitted_changes() {
        let (_tmp, root) = init_review_repo("main");
        let wt = create_agent_worktree(&root, "x", "agent/x", None).unwrap();
        assert_eq!(wt.branch, "agent/x");
        let wt_path = PathBuf::from(&wt.path);
        let rel = wt.relative_path.clone();

        // Advance main after branching: the review must diff against the merge-base, not
        // main's new tip (otherwise `src/on-main-only.ts` would look deleted in the worktree).
        std::fs::write(
            root.join("src/on-main-only.ts"),
            "export const mainOnly = 1;\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "main moves on"]);

        // Committed branch changes inside the worktree: modify a.ts and add b.ts.
        std::fs::write(
            wt_path.join("src/a.ts"),
            "export const a = 1;\nexport const b = 2;\nexport const a3 = 3;\nexport const a4 = 4;\n",
        )
        .unwrap();
        std::fs::write(
            wt_path.join("src/b.ts"),
            "export function b() {\n  return 2;\n}\n",
        )
        .unwrap();
        git(&wt_path, &["add", "-A"]);
        git(&wt_path, &["commit", "-q", "-m", "agent: modify a and add b"]);

        // Uncommitted tracked modification (vs base), untracked files (text + binary-ish), and
        // an internal .worktrees path inside the worktree that must be skipped.
        std::fs::write(
            wt_path.join("src/c.ts"),
            "export const c = 1;\nexport const changed = 2;\nexport const extra = 3;\n",
        )
        .unwrap();
        std::fs::write(
            wt_path.join("src/d.ts"),
            "export const d = 4;\nexport const d2 = 5;\n",
        )
        .unwrap();
        std::fs::write(wt_path.join("src/blob.bin"), [0u8, 1u8, 2u8, 0u8, 10u8]).unwrap();
        std::fs::create_dir_all(wt_path.join(".worktrees")).unwrap();
        std::fs::write(wt_path.join(".worktrees/scratch.txt"), "noise\n").unwrap();

        // Auto-detected base: no origin remote, so "main" is picked.
        let payload = get_review_diff(&root, &rel, None).unwrap();
        assert_eq!(payload.base, "main");
        let paths: Vec<&str> = payload.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            vec!["src/a.ts", "src/b.ts", "src/blob.bin", "src/c.ts", "src/d.ts"],
            "sorted, no .worktrees entries, main-only file absent: {payload:?}"
        );
        assert!(paths.iter().all(|p| !p.starts_with(".worktrees")));

        let find = |p: &str| payload.files.iter().find(|f| f.path == p).unwrap();
        let a = find("src/a.ts");
        assert_eq!(a.status, "modified");
        assert_eq!((a.additions, a.deletions), (2, 0));
        let b = find("src/b.ts");
        assert_eq!(b.status, "added");
        assert_eq!((b.additions, b.deletions), (3, 0));
        let c = find("src/c.ts");
        assert_eq!(c.status, "modified");
        assert_eq!((c.additions, c.deletions), (2, 1));
        let d = find("src/d.ts");
        assert_eq!(d.status, "added");
        assert_eq!((d.additions, d.deletions), (2, 0));
        let blob = find("src/blob.bin");
        assert_eq!(blob.status, "added");
        assert_eq!((blob.additions, blob.deletions), (0, 0), "binary-ish file counts as 0");

        // Explicit base works (whitespace trimmed) and yields the same result.
        let explicit = get_review_diff(&root, &rel, Some("  main  ")).unwrap();
        assert_eq!(explicit.base, "main");
        assert_eq!(explicit.files, payload.files);
        // Absolute worktree path is accepted too.
        let absolute = get_review_diff(&root, &wt.path, Some("main")).unwrap();
        assert_eq!(absolute, explicit);

        // Invalid / unsafe base refs produce clear errors.
        let err = get_review_diff(&root, &rel, Some("nope")).unwrap_err();
        assert!(err.contains("Base branch not found: nope"), "{err}");
        assert!(get_review_diff(&root, &rel, Some("-main")).is_err());
        assert!(get_review_diff(&root, &rel, Some("bad base")).is_err());

        // Main worktree / outside paths are refused.
        assert!(get_review_diff(&root, &root.to_string_lossy(), None).is_err());
        assert!(get_review_diff(&root, ".", None).is_err());
    }

    #[test]
    fn review_diff_base_autodetect_fallback_and_missing_ref() {
        // Only master exists -> auto-detect picks master.
        let (_tmp, root) = init_review_repo("master");
        let wt = create_agent_worktree(&root, "x", "agent/x", None).unwrap();
        std::fs::write(
            PathBuf::from(&wt.path).join("src/a.ts"),
            "export const a = 99;\n",
        )
        .unwrap();
        let payload = get_review_diff(&root, &wt.relative_path, None).unwrap();
        assert_eq!(payload.base, "master");
        assert_eq!(payload.files.len(), 1);
        assert_eq!(payload.files[0].path, "src/a.ts");
        assert_eq!(payload.files[0].status, "modified");
        assert_eq!((payload.files[0].additions, payload.files[0].deletions), (1, 2));

        // Neither main nor master exists -> clear error.
        let (_tmp2, root2) = init_review_repo("develop");
        let wt2 = create_agent_worktree(&root2, "x", "agent/x", None).unwrap();
        let err = get_review_diff(&root2, &wt2.relative_path, None).unwrap_err();
        assert!(err.contains("Could not detect a base branch"), "{err}");
    }

    #[test]
    fn review_overview_and_change_info_cover_graph_diff() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        std::fs::create_dir_all(root.join("src")).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["config", "user.email", "agent-test@example.com"]);
        git(&root, &["config", "user.name", "Agent Test"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        let base_math = "export function compute(x: number): number {\n  return x + 1;\n}\n\nexport function caller(x: number): number {\n  return compute(x);\n}\n";
        std::fs::write(root.join("src/math.ts"), base_math).unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "init"]);

        let base_db = tmp.path().join("base.db");
        let base_summary = wecode_core::index_project(&root, &base_db, &|_| {}).unwrap();
        assert!(base_summary.errors.is_empty(), "{:?}", base_summary.errors);

        let wt = create_agent_worktree(&root, "x", "agent/x", None).unwrap();
        let wt_path = PathBuf::from(&wt.path);
        let head_math = "export function compute(x: number): number {\n  return x + 2;\n}\n\nexport function caller(x: number): number {\n  return compute(x);\n}\n";
        std::fs::write(wt_path.join("src/math.ts"), head_math).unwrap();
        std::fs::write(
            wt_path.join("src/extra.ts"),
            "import { compute } from \"./math\";\n\nexport function added(x: number): number {\n  return compute(x);\n}\n",
        )
        .unwrap();

        let data_dir = tmp.path().join("data");
        let overview = review_overview(&root, &base_db, &data_dir, &wt.relative_path, None).unwrap();
        assert_eq!(overview.base, "main");
        let file_paths: Vec<&str> = overview.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(file_paths, vec!["src/extra.ts", "src/math.ts"], "files: {:?}", overview.files);
        assert_eq!(overview.files[0].status, "added");
        assert_eq!(overview.files[1].status, "modified");

        assert_eq!(overview.symbols.len(), 2, "symbols: {:?}", overview.symbols);
        let compute = overview
            .symbols
            .iter()
            .find(|s| s.node.name == "compute")
            .expect("compute changed");
        assert_eq!(compute.change, "modified");
        assert_eq!((compute.additions, compute.deletions), (1, 1));
        let added = overview
            .symbols
            .iter()
            .find(|s| s.node.name == "added")
            .expect("added changed");
        assert_eq!(added.change, "added");
        assert_eq!(added.additions, 3);
        assert!(overview
            .symbols
            .iter()
            .all(|s| s.node.name != "caller" && s.node.kind != "file"));

        // Head review index DB lives under <data_dir>/review/.
        let review_dir = data_dir.join("review");
        assert!(std::fs::read_dir(&review_dir).unwrap().next().is_some());

        // Neighborhood + edges around changed symbols.
        let changed: HashSet<&str> = overview.symbols.iter().map(|s| s.node.id.as_str()).collect();
        assert!(overview.neighbors.iter().all(|n| !changed.contains(n.id.as_str())));
        let neighbor_caller = overview
            .neighbors
            .iter()
            .find(|n| n.name == "caller")
            .expect("caller should be a neighbor");
        assert_eq!(neighbor_caller.kind, "function");
        assert_eq!(neighbor_caller.file_path, "src/math.ts");
        let has_edge = |src_id: &str, tgt_id: &str, kind: &str| {
            overview
                .edges
                .iter()
                .any(|e| e.source == src_id && e.target == tgt_id && e.kind == kind)
        };
        assert!(has_edge(&neighbor_caller.id, &compute.node.id, "calls"));
        assert!(has_edge(&added.node.id, &compute.node.id, "calls"));

        // Review context + stable hash for the modified symbol.
        let info = review_change_info(
            &root,
            &base_db,
            &data_dir,
            &wt.relative_path,
            &compute.node.id,
        )
        .unwrap();
        let canonical_wt = std::fs::canonicalize(&wt_path).unwrap();
        assert_eq!(info.worktree_root, canonical_wt);
        assert_eq!(
            info.target_id,
            format!("{}::{}", canonical_wt.to_string_lossy(), compute.node.id)
        );
        assert_eq!(info.content_hash.len(), 64);
        assert!(info.content_hash.chars().all(|c| c.is_ascii_hexdigit()));
        for needle in [
            "Changed symbol: compute (function)",
            "Qualified name: compute",
            "Location: src/math.ts:1-3",
            "Change kind: modified (additions: 1, deletions: 1)",
            "## Direct callers / callees",
            "caller (function, src/math.ts:5)",
            "incoming calls",
            "## Old source (base)",
            "return x + 1;",
            "## New source (worktree)",
            "return x + 2;",
            "## Condensed diff",
            "-  return x + 1;",
            "+  return x + 2;",
        ] {
            assert!(
                info.context_text.contains(needle),
                "context missing {needle:?}:\n{}",
                info.context_text
            );
        }
        let info_again = review_change_info(
            &root,
            &base_db,
            &data_dir,
            &wt.relative_path,
            &compute.node.id,
        )
        .unwrap();
        assert_eq!(info.content_hash, info_again.content_hash);
        assert_eq!(info.context_text, info_again.context_text);

        let added_info = review_change_info(
            &root,
            &base_db,
            &data_dir,
            &wt.relative_path,
            &added.node.id,
        )
        .unwrap();
        assert_ne!(added_info.content_hash, info.content_hash);
        assert!(added_info.context_text.contains("(no previous source — symbol is new)"));
        assert!(added_info
            .context_text
            .contains("+export function added(x: number): number {"));

        // Unknown symbol / unsafe worktree arg errors.
        let err = review_change_info(&root, &base_db, &data_dir, &wt.relative_path, "nope")
            .unwrap_err();
        assert_eq!(err, "symbol not found in the change set");
        assert!(review_overview(&root, &base_db, &data_dir, ".", None).is_err());
        assert!(review_change_info(
            &root,
            &base_db,
            &data_dir,
            &root.to_string_lossy(),
            &compute.node.id
        )
        .is_err());
    }

    #[test]
    fn review_overview_uses_merge_base_snapshot_when_main_advances() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        std::fs::create_dir_all(root.join("src")).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["config", "user.email", "agent-test@example.com"]);
        git(&root, &["config", "user.name", "Agent Test"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        std::fs::write(
            root.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 1;\n}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/b.ts"),
            "export function beta(x: number): number {\n  return x * 2;\n}\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "init"]);

        let wt = create_agent_worktree(&root, "x", "agent/x", None).unwrap();
        let wt_path = PathBuf::from(&wt.path);
        // Branch changes: modify a.ts, add new.ts, commit.
        std::fs::write(
            wt_path.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 5;\n}\n",
        )
        .unwrap();
        std::fs::write(
            wt_path.join("src/new.ts"),
            "export function gamma(x: number): number {\n  return x * 3;\n}\n",
        )
        .unwrap();
        git(&wt_path, &["add", "-A"]);
        git(&wt_path, &["commit", "-q", "-m", "agent: change alpha and add gamma"]);

        // Advance main AFTER branching: add main-only.ts and modify b.ts.
        std::fs::write(
            root.join("src/main-only.ts"),
            "export function mainOnly(): number {\n  return 99;\n}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/b.ts"),
            "export function beta(x: number): number {\n  return x * 7;\n}\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "main advances"]);

        // Old-style base DB = current main working tree index (must NOT be used as old side).
        let main_db = tmp.path().join("main.db");
        let main_summary = wecode_core::index_project(&root, &main_db, &|_| {}).unwrap();
        assert!(main_summary.errors.is_empty(), "{:?}", main_summary.errors);

        let wt_canonical = std::fs::canonicalize(&wt_path).unwrap();
        let (resolved_base, merge_base) = resolve_base_and_merge_base(&wt_canonical, None).unwrap();
        assert_eq!(resolved_base, "main");
        assert_eq!(merge_base, git(&wt_path, &["merge-base", "main", "HEAD"]));
        assert_ne!(
            merge_base,
            git(&root, &["rev-parse", "HEAD"]),
            "main has advanced past the merge-base"
        );

        let data_dir = tmp.path().join("data");
        let overview =
            review_overview(&root, &main_db, &data_dir, &wt.relative_path, None).unwrap();
        assert_eq!(overview.base, "main");

        // Files match get_review_diff (only branch changes vs merge-base).
        let diff = get_review_diff(&root, &wt.relative_path, None).unwrap();
        assert_eq!(overview.files, diff.files);
        let file_paths: Vec<&str> = overview.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(file_paths, vec!["src/a.ts", "src/new.ts"]);
        assert_eq!(overview.files[0].status, "modified");
        assert_eq!(overview.files[1].status, "added");

        // Symbols only reflect the worktree's changes vs merge-base.
        let names: Vec<&str> = overview.symbols.iter().map(|s| s.node.name.as_str()).collect();
        assert!(names.contains(&"alpha"), "symbols: {overview:?}");
        assert!(names.contains(&"gamma"), "symbols: {overview:?}");
        assert!(
            !names.contains(&"mainOnly"),
            "main-only symbol must not be reported: {names:?}"
        );
        assert!(
            !names.contains(&"beta"),
            "unchanged-at-branch base symbol must not appear: {names:?}"
        );
        assert_eq!(overview.symbols.len(), 2, "symbols: {:?}", overview.symbols);
        let alpha = overview
            .symbols
            .iter()
            .find(|s| s.node.name == "alpha")
            .unwrap();
        assert_eq!(alpha.change, "modified");
        assert_eq!((alpha.additions, alpha.deletions), (1, 1));
        let gamma = overview
            .symbols
            .iter()
            .find(|s| s.node.name == "gamma")
            .unwrap();
        assert_eq!(gamma.change, "added");
        assert_eq!(gamma.additions, 3);
        assert!(overview
            .symbols
            .iter()
            .all(|s| s.node.file_path != "src/main-only.ts" && s.node.file_path != "src/b.ts"));
        // Neighborhood must not leak main-only/beta symbols either.
        assert!(overview
            .neighbors
            .iter()
            .all(|n| n.name != "mainOnly" && n.name != "beta"));

        // Base snapshot cache written under <data>/review/base-<sha256(merge_base)[..16]>.
        let digest = wecode_core::indexer::sha256_hex(merge_base.as_bytes());
        let cache_dir = data_dir
            .join("review")
            .join(format!("base-{}", &digest[..16]));
        assert_eq!(
            std::fs::read_to_string(cache_dir.join("marker"))
                .unwrap()
                .trim(),
            merge_base
        );
        assert!(cache_dir.join("graph.db").is_file());
        assert!(cache_dir.join("src/src/a.ts").is_file());
        assert!(
            !cache_dir.join("src/src/main-only.ts").exists(),
            "snapshot must be the merge-base tree, not current main"
        );
        assert!(std::fs::read_to_string(cache_dir.join("src/src/a.ts"))
            .unwrap()
            .contains("x + 1"));
        assert!(std::fs::read_to_string(cache_dir.join("src/src/b.ts"))
            .unwrap()
            .contains("x * 2"));

        // Second call reuses the cached snapshot (sentinel survives) and matches.
        let sentinel = cache_dir.join("src/.sentinel");
        std::fs::write(&sentinel, "keep").unwrap();
        let again =
            review_overview(&root, &main_db, &data_dir, &wt.relative_path, None).unwrap();
        assert_eq!(again, overview);
        assert!(
            sentinel.is_file(),
            "cached base snapshot should be reused without re-extraction"
        );

        // Change info: old source must come from merge-base snapshot, new source from worktree.
        let info =
            review_change_info(&root, &main_db, &data_dir, &wt.relative_path, &alpha.node.id)
                .unwrap();
        assert!(info.context_text.contains("## Old source (base)"), "{}", info.context_text);
        assert!(info.context_text.contains("  return x + 1;"), "{}", info.context_text);
        assert!(
            info.context_text.contains("## New source (worktree)"),
            "{}",
            info.context_text
        );
        assert!(info.context_text.contains("  return x + 5;"), "{}", info.context_text);
        assert!(
            !info.context_text.contains("x * 7"),
            "current main code must not leak into old side: {}",
            info.context_text
        );
        assert!(info.context_text.contains("-  return x + 1;"), "{}", info.context_text);
        assert!(info.context_text.contains("+  return x + 5;"), "{}", info.context_text);
        assert_eq!(info.content_hash.len(), 64);

        // main-only symbol (exists in current main, not in merge-base) is not in the change set.
        let main_only_id = wecode_core::search_nodes(&main_db, "mainOnly", 5)
            .unwrap()
            .into_iter()
            .find(|h| h.node.name == "mainOnly")
            .expect("mainOnly indexed in main_db")
            .node
            .id;
        let err =
            review_change_info(&root, &main_db, &data_dir, &wt.relative_path, &main_only_id)
                .unwrap_err();
        assert_eq!(err, "symbol not found in the change set");
        assert!(sentinel.is_file(), "change info should reuse the snapshot cache too");
    }

    #[test]
    fn pr_overview_info_contains_change_summary_and_is_deterministic() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        std::fs::create_dir_all(root.join("src")).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["config", "user.email", "agent-test@example.com"]);
        git(&root, &["config", "user.name", "Agent Test"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        std::fs::write(
            root.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 1;\n}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/b.ts"),
            "export function beta(x: number): number {\n  return x * 2;\n}\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "init"]);

        let wt = create_agent_worktree(&root, "x", "agent/x", None).unwrap();
        let wt_path = PathBuf::from(&wt.path);
        std::fs::write(
            wt_path.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 5;\n}\n",
        )
        .unwrap();
        std::fs::write(
            wt_path.join("src/new.ts"),
            "export function gamma(x: number): number {\n  return x * 3;\n}\n",
        )
        .unwrap();
        git(&wt_path, &["add", "-A"]);
        git(&wt_path, &["commit", "-q", "-m", "agent: change alpha and add gamma"]);

        // Main advances after branching: PR context must still use the merge-base snapshot.
        std::fs::write(
            root.join("src/main-only.ts"),
            "export function mainOnly(): number {\n  return 99;\n}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/b.ts"),
            "export function beta(x: number): number {\n  return x * 7;\n}\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "main advances"]);

        let data_dir = tmp.path().join("data");
        let info = pr_overview_info(&root, &data_dir, &wt.relative_path, None).unwrap();
        let canonical_wt = std::fs::canonicalize(&wt_path).unwrap();
        assert_eq!(info.root, canonical_wt);
        assert_eq!(
            info.target_id,
            format!("{}::PR", canonical_wt.to_string_lossy())
        );
        assert_eq!(
            info.content_hash,
            wecode_core::indexer::sha256_hex(info.context_text.as_bytes())
        );
        assert_eq!(info.content_hash.len(), 64);

        for needle in [
            "Pull request / change set overview context",
            "Branch: agent/x",
            "Base: main (merge-base ",
            "HEAD: ",
            "Files changed: 2",
            "Symbols changed: 2 (1 added, 1 modified, 0 deleted)",
            "cite files relative to the worktree root",
            "## Changed files (2)",
            "- [modified] src/a.ts (+1 -1)",
            "- [added] src/new.ts (+3 -0)",
            "## Changed symbols (2)",
            "### src/a.ts",
            "- [modified] function alpha (src/a.ts:1) +1 -1",
            "signature: function alpha(x: number): number",
            "### src/new.ts",
            "- [added] function gamma (src/new.ts:1) +3 -0",
            "signature: function gamma(x: number): number",
            "## Condensed diffs (most significant changed symbols)",
            "-  return x + 1;",
            "+  return x + 5;",
            "+export function gamma(x: number): number {",
        ] {
            assert!(
                info.context_text.contains(needle),
                "pr context missing {needle:?}:\n{}",
                info.context_text
            );
        }
        assert!(!info.context_text.contains("mainOnly"));
        assert!(!info.context_text.contains("src/b.ts"));

        // Deterministic across calls (and reuses cached snapshot/head index).
        let again = pr_overview_info(&root, &data_dir, &wt.relative_path, None).unwrap();
        assert_eq!(again.content_hash, info.content_hash);
        assert_eq!(again.context_text, info.context_text);

        // Context cap truncates with a clear note.
        let capped = cap_pr_overview_context("x".repeat(20_000));
        assert!(capped.ends_with("…(context truncated)"));
        assert!(capped.chars().count() <= MAX_PR_OVERVIEW_CONTEXT_CHARS);

        // Main worktree arg is rejected.
        assert!(pr_overview_info(&root, &data_dir, ".", None).is_err());
    }

    #[test]
    fn review_file_language_mapping_matches_highlight_ids() {
        for (path, expected) in [
            ("a.ts", "typescript"),
            ("dir/A.TSX", "tsx"),
            ("a.js", "javascript"),
            ("a.mjs", "javascript"),
            ("a.cjs", "javascript"),
            ("a.jsx", "jsx"),
            ("a.json", "json"),
            ("a.css", "css"),
            ("a.html", "html"),
            ("a.htm", "html"),
            ("a.md", "markdown"),
            ("a.mdx", "markdown"),
            ("a.rs", "rust"),
            ("a.py", "python"),
            ("a.go", "go"),
            ("a.cpp", "cpp"),
            ("dir/a.CC", "cpp"),
            ("a.cxx", "cpp"),
            ("a.hpp", "cpp"),
            ("a.hh", "cpp"),
            ("a.h", "cpp"),
            ("a.c", "c"),
            ("a.yaml", "yaml"),
            ("a.yml", "yaml"),
            ("a.toml", "toml"),
            ("a.sh", "bash"),
            ("a.bash", "bash"),
            ("a.zsh", "bash"),
            ("a.xyz", "unknown"),
            ("Makefile", "unknown"),
        ] {
            assert_eq!(review_language_for_path(path), expected, "path {path}");
        }
    }

    #[test]
    fn read_review_file_reads_text_and_rejects_unsafe_paths() {
        let (tmp, root) = init_review_repo("main");
        let wt = create_agent_worktree(&root, "x", "agent/x", None).unwrap();
        let wt_path = PathBuf::from(&wt.path);
        std::fs::write(
            wt_path.join("src/added.ts"),
            "export const added = 1;\r\nexport const two = 2;\r\n",
        )
        .unwrap();
        std::fs::create_dir_all(wt_path.join("docs")).unwrap();
        std::fs::write(wt_path.join("docs/notes.md"), "# Notes\n").unwrap();

        // Normalized path / raw CRLF content / language.
        let src = read_review_file(&root, &wt.relative_path, "./src/added.ts").unwrap();
        assert_eq!(src.path, "src/added.ts");
        assert_eq!(src.content, "export const added = 1;\r\nexport const two = 2;\r\n");
        assert_eq!(src.language, "typescript");

        // Nested path with backslashes and absolute worktree path both work.
        let nested = read_review_file(&root, &wt.path, "src\\nested\\deep.ts").unwrap();
        assert_eq!(nested.path, "src/nested/deep.ts");
        assert!(nested.content.contains("export const deep = true;"));
        assert_eq!(nested.language, "typescript");
        let md = read_review_file(&root, &wt.relative_path, "docs//notes.md").unwrap();
        assert_eq!(md.path, "docs/notes.md");
        assert_eq!(md.content, "# Notes\n");
        assert_eq!(md.language, "markdown");

        // Invalid UTF-8 is decoded lossily instead of failing.
        std::fs::write(wt_path.join("src/raw.txt"), [0xffu8, b'o', b'k', b'\n']).unwrap();
        let raw = read_review_file(&root, &wt.relative_path, "src/raw.txt").unwrap();
        assert_eq!(raw.language, "unknown");
        assert!(raw.content.contains("ok"));
        assert!(raw.content.contains('\u{FFFD}'));

        // Invalid / escaping paths.
        assert!(read_review_file(&root, &wt.relative_path, "").is_err());
        assert!(read_review_file(&root, &wt.relative_path, "   ").is_err());
        let err = read_review_file(&root, &wt.relative_path, "../outside.txt").unwrap_err();
        assert!(err.contains("Invalid file path"), "{err}");
        assert!(read_review_file(&root, &wt.relative_path, "src/../../outside.txt").is_err());
        let abs_inside = wt_path.join("src/added.ts");
        let err = read_review_file(&root, &wt.relative_path, &abs_inside.to_string_lossy()).unwrap_err();
        assert!(err.contains("Invalid file path"), "{err}");
        let outside = tmp.path().join("outside.txt");
        std::fs::write(&outside, "secret\n").unwrap();
        assert!(read_review_file(&root, &wt.relative_path, &outside.to_string_lossy()).is_err());

        // Missing file, directory, root of worktree.
        let err = read_review_file(&root, &wt.relative_path, "src/missing.ts").unwrap_err();
        assert_eq!(err, "File not found in worktree: src/missing.ts");
        let err = read_review_file(&root, &wt.relative_path, "src").unwrap_err();
        assert!(err.contains("Not a regular file"), "{err}");
        assert!(read_review_file(&root, &wt.relative_path, ".").is_err());

        // Symlink escapes are rejected.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, wt_path.join("src/link.txt")).unwrap();
            let err = read_review_file(&root, &wt.relative_path, "src/link.txt").unwrap_err();
            assert!(err.contains("outside the worktree"), "{err}");
            std::os::unix::fs::symlink(root.join("src/a.ts"), wt_path.join("src/main-link.ts"))
                .unwrap();
            assert!(read_review_file(&root, &wt.relative_path, "src/main-link.ts").is_err());
        }

        // > 2 MB refused.
        let big = vec![b'a'; (MAX_REVIEW_FILE_BYTES as usize) + 1];
        std::fs::write(wt_path.join("src/big.ts"), &big).unwrap();
        let err = read_review_file(&root, &wt.relative_path, "src/big.ts").unwrap_err();
        assert!(err.contains("2 MB"), "{err}");

        // Main worktree / outside worktree paths are refused.
        assert!(read_review_file(&root, &root.to_string_lossy(), "src/a.ts").is_err());
        assert!(read_review_file(&root, ".", "src/a.ts").is_err());
        let other_dir = tmp.path().join("outside-dir");
        std::fs::create_dir_all(&other_dir).unwrap();
        std::fs::write(other_dir.join("x.txt"), "x").unwrap();
        assert!(read_review_file(&root, &other_dir.to_string_lossy(), "x.txt").is_err());
    }

    fn result_by_id<'a>(results: &'a [RuleResult], id: &str) -> &'a RuleResult {
        results
            .iter()
            .find(|r| r.id == id)
            .unwrap_or_else(|| panic!("missing rule result {id}: {results:?}"))
    }

    #[test]
    fn deterministic_checks_default_and_custom_rules() {
        use crate::rules::{default_rules, ReviewRule, ReviewRules};

        let (_tmp, root) = init_review_repo("main");
        let wt = create_agent_worktree(&root, "x", "agent/x", None).unwrap();
        let wt_path = PathBuf::from(&wt.path);

        // Tracked modification: append `console.log` as line 3 of src/c.ts.
        let c_base = std::fs::read_to_string(wt_path.join("src/c.ts")).unwrap();
        std::fs::write(
            wt_path.join("src/c.ts"),
            format!("{c_base}console.log(\"x\");\n"),
        )
        .unwrap();
        // Untracked file with conflict markers + debug statements.
        std::fs::write(
            wt_path.join("src/bad.ts"),
            "export function bad() {\n<<<<<<< HEAD\n  console.log(\"x\");\n=======\n  debugger;\n>>>>>>> branch\n}\n",
        )
        .unwrap();

        // --- default rules fail with hits containing file + line + text ---
        let validation =
            run_deterministic_checks(&root, &wt.relative_path, None, &default_rules()).unwrap();
        assert_eq!(
            validation.worktree_path,
            std::fs::canonicalize(&wt_path).unwrap().to_string_lossy()
        );
        assert_eq!(validation.base, "main");
        assert!(!validation.head.is_empty());
        assert!(!validation.passed);
        assert!(validation.run_at > 1_600_000_000_000);
        assert_eq!(validation.results.len(), 3);

        let markers = result_by_id(&validation.results, "builtin-conflict-markers");
        assert_eq!(markers.status, "fail");
        assert_eq!(markers.kind, "no_pattern");
        assert_eq!(markers.hits.len(), 3, "{:?}", markers.hits);
        assert!(markers
            .hits
            .iter()
            .any(|h| h.file == "src/bad.ts" && h.line == 2 && h.text == "<<<<<<< HEAD"));
        assert!(markers
            .hits
            .iter()
            .any(|h| h.file == "src/bad.ts" && h.line == 4 && h.text == "======="));
        assert!(markers
            .hits
            .iter()
            .any(|h| h.file == "src/bad.ts" && h.line == 6 && h.text == ">>>>>>> branch"));
        assert_eq!(markers.message, "3 added line(s) matched this pattern.");

        let debug = result_by_id(&validation.results, "builtin-debug-leftovers");
        assert_eq!(debug.status, "fail");
        assert_eq!(debug.hits.len(), 3, "{:?}", debug.hits);
        // Tracked unified diff hit with new-file line number.
        assert!(debug
            .hits
            .iter()
            .any(|h| h.file == "src/c.ts" && h.line == 3 && h.text == "console.log(\"x\");"));
        // Untracked file hits numbered from 1.
        assert!(debug
            .hits
            .iter()
            .any(|h| h.file == "src/bad.ts" && h.line == 3 && h.text == "  console.log(\"x\");"));
        assert!(debug
            .hits
            .iter()
            .any(|h| h.file == "src/bad.ts" && h.line == 5 && h.text == "  debugger;"));
        assert!(
            debug.message.starts_with("3 added line(s) matched this pattern."),
            "{}",
            debug.message
        );

        let secrets = result_by_id(&validation.results, "builtin-secrets");
        assert_eq!(secrets.status, "pass");
        assert_eq!(secrets.message, "No added lines matched.");
        assert!(secrets.hits.is_empty());

        // --- custom rules: regex match, disabled omitted, path rules, agent placeholder, invalid regex ---
        std::fs::write(
            wt_path.join("src/todo.ts"),
            "// TODO fix this\nexport const todo = 1;\n",
        )
        .unwrap();
        let custom_rules = ReviewRules {
            rules: vec![
                ReviewRule {
                    id: "no-todo".into(),
                    title: "No TODO".into(),
                    kind: "no_pattern".into(),
                    enabled: true,
                    pattern: Some("TODO".into()),
                    paths: None,
                    prompt: None,
                    builtin: None,
                },
                ReviewRule {
                    id: "disabled".into(),
                    title: "Disabled".into(),
                    kind: "no_pattern".into(),
                    enabled: false,
                    pattern: Some("export".into()),
                    paths: None,
                    prompt: None,
                    builtin: None,
                },
                ReviewRule {
                    id: "forbid-bad".into(),
                    title: "Forbid bad".into(),
                    kind: "forbid_path".into(),
                    enabled: true,
                    pattern: None,
                    paths: Some(vec!["src/bad.ts".into()]),
                    prompt: None,
                    builtin: None,
                },
                ReviewRule {
                    id: "require-docs".into(),
                    title: "Require docs".into(),
                    kind: "require_path".into(),
                    enabled: true,
                    pattern: None,
                    paths: Some(vec!["docs/**".into()]),
                    prompt: None,
                    builtin: None,
                },
                ReviewRule {
                    id: "agent-note".into(),
                    title: "Agent note".into(),
                    kind: "agent".into(),
                    enabled: true,
                    pattern: None,
                    paths: None,
                    prompt: Some("Check quality".into()),
                    builtin: None,
                },
                ReviewRule {
                    id: "bad-regex".into(),
                    title: "Bad regex".into(),
                    kind: "no_pattern".into(),
                    enabled: true,
                    pattern: Some("(".into()),
                    paths: None,
                    prompt: None,
                    builtin: None,
                },
            ],
        };
        let custom =
            run_deterministic_checks(&root, &wt.relative_path, Some("main"), &custom_rules).unwrap();
        assert!(!custom.passed);
        let ids: Vec<&str> = custom.results.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["no-todo", "forbid-bad", "require-docs", "agent-note", "bad-regex"]
        );
        assert!(!ids.contains(&"disabled"), "disabled rules are omitted");
        let todo = result_by_id(&custom.results, "no-todo");
        assert_eq!(todo.status, "fail");
        assert_eq!(
            todo.hits,
            vec![RuleHit {
                file: "src/todo.ts".into(),
                line: 1,
                text: "// TODO fix this".into()
            }]
        );
        assert_eq!(todo.message, "1 added line(s) matched this pattern.");
        let forbid = result_by_id(&custom.results, "forbid-bad");
        assert_eq!(forbid.status, "fail");
        assert_eq!(
            forbid.hits,
            vec![RuleHit {
                file: "src/bad.ts".into(),
                line: 0,
                text: String::new()
            }]
        );
        assert_eq!(forbid.message, "1 changed file(s) match a forbidden path.");
        let require = result_by_id(&custom.results, "require-docs");
        assert_eq!(require.status, "fail");
        assert_eq!(require.message, "No changed file matches the required paths.");
        assert!(require.hits.is_empty());
        let agent = result_by_id(&custom.results, "agent-note");
        assert_eq!(agent.status, "skipped");
        assert_eq!(
            agent.message,
            "Checked when you run full validation with the agent."
        );
        let bad = result_by_id(&custom.results, "bad-regex");
        assert_eq!(bad.status, "skipped");
        assert_eq!(bad.message, "Invalid pattern — fix the rule.");

        // --- forbid_path passes when untouched; require_path passes once touched ---
        let path_rules = ReviewRules {
            rules: vec![
                ReviewRule {
                    id: "forbid-dist".into(),
                    title: "Forbid dist".into(),
                    kind: "forbid_path".into(),
                    enabled: true,
                    pattern: None,
                    paths: Some(vec!["dist/**".into()]),
                    prompt: None,
                    builtin: None,
                },
                ReviewRule {
                    id: "require-docs".into(),
                    title: "Require docs".into(),
                    kind: "require_path".into(),
                    enabled: true,
                    pattern: None,
                    paths: Some(vec!["docs/**".into()]),
                    prompt: None,
                    builtin: None,
                },
            ],
        };
        let before =
            run_deterministic_checks(&root, &wt.relative_path, None, &path_rules).unwrap();
        let forbid_before = result_by_id(&before.results, "forbid-dist");
        assert_eq!(forbid_before.status, "pass");
        assert_eq!(
            forbid_before.message,
            "No changed file matches the forbidden paths."
        );
        assert_eq!(result_by_id(&before.results, "require-docs").status, "fail");
        assert!(!before.passed);

        std::fs::create_dir_all(wt_path.join("docs")).unwrap();
        std::fs::write(wt_path.join("docs/guide.md"), "# Guide\n").unwrap();
        let after = run_deterministic_checks(&root, &wt.relative_path, None, &path_rules).unwrap();
        assert_eq!(result_by_id(&after.results, "forbid-dist").status, "pass");
        let req_after = result_by_id(&after.results, "require-docs");
        assert_eq!(req_after.status, "pass");
        assert_eq!(req_after.message, "Required path touched.");
        assert!(after.passed);

        // --- clean diff passes all default rules ---
        let (_tmp2, root2) = init_review_repo("main");
        let wt2 = create_agent_worktree(&root2, "x", "agent/x", None).unwrap();
        std::fs::write(
            PathBuf::from(&wt2.path).join("src/clean.ts"),
            "export const clean = 1;\n",
        )
        .unwrap();
        let clean =
            run_deterministic_checks(&root2, &wt2.relative_path, None, &default_rules()).unwrap();
        assert!(clean.passed);
        assert_eq!(clean.results.len(), 3);
        assert!(
            clean.results.iter().all(|r| r.status == "pass"),
            "{:?}",
            clean.results
        );
    }

    fn install_fake_claude(dir: &Path, text: &str, runs: &Path, stdin: &Path) {
        let events = [
            serde_json::json!({"type": "system", "subtype": "init", "session_id": "sess-rules", "tools": []}),
            serde_json::json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}}),
            serde_json::json!({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}),
            serde_json::json!({"type": "result", "subtype": "success", "is_error": false, "result": text, "session_id": "sess-rules"}),
        ];
        let events_path = dir.join("events.jsonl");
        let mut content = String::new();
        for ev in &events {
            content.push_str(&serde_json::to_string(ev).unwrap());
            content.push('\n');
        }
        std::fs::write(&events_path, content).unwrap();
        let script_path = dir.join("fake_claude.sh");
        std::fs::write(
            &script_path,
            format!(
                "#!/bin/sh\necho run >> '{runs}'\ncat > '{stdin}'\ncat '{events}'\n",
                runs = runs.display(),
                stdin = stdin.display(),
                events = events_path.display()
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&script_path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&script_path, perms).unwrap();
        }
        wecode_explain::agents::set_command_override(Some(vec![
            script_path.to_string_lossy().into_owned()
        ]));
    }

    #[test]
    fn full_validation_merges_agent_verdicts_in_rule_order() {
        use crate::rules::{ReviewRule, ReviewRules};

        struct ResetOverride;
        impl Drop for ResetOverride {
            fn drop(&mut self) {
                wecode_explain::agents::set_command_override(None);
            }
        }
        let _reset = ResetOverride;

        let (tmp, root) = init_review_repo("main");
        let wt = create_agent_worktree(&root, "x", "agent/x", None).unwrap();
        let wt_path = PathBuf::from(&wt.path);
        std::fs::write(
            wt_path.join("src/a.ts"),
            "export const a = 1;\nexport const b = 2;\nconsole.log(\"x\");\n",
        )
        .unwrap();

        let agent_rule = ReviewRule {
            id: "agent-quality".into(),
            title: "Focus".into(),
            kind: "agent".into(),
            enabled: true,
            pattern: None,
            paths: None,
            prompt: Some("Check the change is focused.".into()),
            builtin: None,
        };
        let debug_rule = ReviewRule {
            id: "builtin-debug-leftovers".into(),
            title: "No leftover debug statements".into(),
            kind: "no_pattern".into(),
            enabled: true,
            pattern: Some(r"console\.log\(|\bdebugger\b|\bdbg!\(".into()),
            paths: None,
            prompt: None,
            builtin: None,
        };
        let disabled_agent_rule = ReviewRule {
            id: "agent-disabled".into(),
            title: "Disabled".into(),
            kind: "agent".into(),
            enabled: false,
            pattern: None,
            paths: None,
            prompt: Some("Should not run".into()),
            builtin: None,
        };
        let forbid_rule = ReviewRule {
            id: "forbid-dist".into(),
            title: "Forbid dist".into(),
            kind: "forbid_path".into(),
            enabled: true,
            pattern: None,
            paths: Some(vec!["dist/**".into()]),
            prompt: None,
            builtin: None,
        };
        let rules = ReviewRules {
            rules: vec![
                agent_rule.clone(),
                debug_rule.clone(),
                disabled_agent_rule,
                forbid_rule.clone(),
            ],
        };

        let agent_dir = tempfile::tempdir().unwrap();
        let runs = agent_dir.path().join("runs.log");
        let stdin = agent_dir.path().join("stdin.log");
        install_fake_claude(
            agent_dir.path(),
            r#"{"results":[{"id":"agent-quality","status":"pass","reason":"Looks focused."}]}"#,
            &runs,
            &stdin,
        );

        let validation = validate_review(
            &root,
            &wt.relative_path,
            None,
            &rules,
            "claude",
            None,
            None,
            "req-validate-1",
        )
        .unwrap();
        let ids: Vec<&str> = validation.results.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["agent-quality", "builtin-debug-leftovers", "forbid-dist"],
            "enabled rules in original order, disabled omitted"
        );
        let quality = result_by_id(&validation.results, "agent-quality");
        assert_eq!(quality.kind, "agent");
        assert_eq!(quality.status, "pass");
        assert_eq!(quality.message, "Looks focused.");
        assert!(quality.hits.is_empty());
        let debug = result_by_id(&validation.results, "builtin-debug-leftovers");
        assert_eq!(debug.status, "fail");
        assert!(debug
            .hits
            .iter()
            .any(|h| h.file == "src/a.ts" && h.line == 3));
        assert_eq!(result_by_id(&validation.results, "forbid-dist").status, "pass");
        assert!(!validation.passed);

        let runs_count = std::fs::read_to_string(&runs).unwrap().lines().count();
        assert_eq!(runs_count, 1);
        let prompt = std::fs::read_to_string(&stdin).unwrap();
        for needle in [
            "- [agent-quality] Check the change is focused.",
            "Base: main",
            "Branch: agent/x",
            "Changed files",
            "src/a.ts",
            "## Unified diff",
            "+console.log(\"x\");",
            "no markdown fences",
        ] {
            assert!(
                prompt.contains(needle),
                "validation context missing {needle:?}:\n{prompt}"
            );
        }
        assert!(!prompt.contains("agent-disabled"));

        // No enabled agent rules -> deterministic-only result, agent not invoked.
        let deterministic_only = ReviewRules {
            rules: vec![debug_rule.clone(), forbid_rule.clone()],
        };
        let det = validate_review(
            &root,
            &wt.relative_path,
            None,
            &deterministic_only,
            "claude",
            None,
            None,
            "req-validate-2",
        )
        .unwrap();
        assert_eq!(det.results.len(), 2);
        assert_eq!(det.results[0].id, "builtin-debug-leftovers");
        assert_eq!(det.results[1].id, "forbid-dist");
        assert_eq!(
            std::fs::read_to_string(&runs).unwrap().lines().count(),
            1,
            "deterministic-only validation must not invoke the agent"
        );

        // Agent pass + deterministic pass -> overall passed.
        let pass_rules = ReviewRules {
            rules: vec![agent_rule, forbid_rule],
        };
        let pass_val = validate_review(
            &root,
            &wt.relative_path,
            None,
            &pass_rules,
            "claude",
            None,
            None,
            "req-validate-3",
        )
        .unwrap();
        assert!(pass_val.passed, "{:?}", pass_val.results);
        assert_eq!(pass_val.results.len(), 2);
        assert_eq!(pass_val.results[0].id, "agent-quality");
        assert_eq!(pass_val.results[0].status, "pass");
        assert_eq!(
            std::fs::read_to_string(&runs).unwrap().lines().count(),
            2
        );

        // Agent failure -> clear Err.
        let fail_script = agent_dir.path().join("fake_fail.sh");
        std::fs::write(
            &fail_script,
            "#!/bin/sh\ncat >/dev/null\necho 'agent exploded' >&2\nexit 2\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&fail_script).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&fail_script, perms).unwrap();
        }
        wecode_explain::agents::set_command_override(Some(vec![
            fail_script.to_string_lossy().into_owned()
        ]));
        let err = validate_review(
            &root,
            &wt.relative_path,
            None,
            &pass_rules,
            "claude",
            None,
            None,
            "req-validate-fail",
        )
        .unwrap_err();
        assert!(err.contains("Agent rule check failed"), "{err}");
        assert!(err.contains("agent exploded"), "{err}");

        drop(tmp);
    }

    #[test]
    fn review_commits_and_branches_report_branch_span_and_ordering() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        std::fs::create_dir_all(root.join("src")).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["config", "user.email", "base@example.com"]);
        git(&root, &["config", "user.name", "Base Author"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        std::fs::write(
            root.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 1;\n}\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "init"]);

        let wt = create_agent_worktree(&root, "x", "feature/agent-x", None).unwrap();
        let wt_path = PathBuf::from(&wt.path);
        // Two branch commits with distinct authors, dates, and subjects.
        git(&wt_path, &["config", "user.name", "Alice"]);
        git(&wt_path, &["config", "user.email", "alice@example.com"]);
        std::fs::write(
            wt_path.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 2;\n}\n",
        )
        .unwrap();
        git(&wt_path, &["add", "-A"]);
        git_env(
            &wt_path,
            &[
                ("GIT_AUTHOR_DATE", "1700000000 +0000"),
                ("GIT_COMMITTER_DATE", "1700000000 +0000"),
            ],
            &["commit", "-q", "-m", "first change"],
        );
        git(&wt_path, &["config", "user.name", "Bob"]);
        git(&wt_path, &["config", "user.email", "bob@example.com"]);
        std::fs::write(
            wt_path.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 3;\n}\n",
        )
        .unwrap();
        git(&wt_path, &["add", "-A"]);
        git_env(
            &wt_path,
            &[
                ("GIT_AUTHOR_DATE", "1700003600 +0000"),
                ("GIT_COMMITTER_DATE", "1700003600 +0000"),
            ],
            &["commit", "-q", "-m", "second change: finish alpha"],
        );

        let commits = get_review_commits(&root, &wt.relative_path, None).unwrap();
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].subject, "second change: finish alpha");
        assert_eq!(commits[0].author, "Bob");
        assert_eq!(commits[0].date, 1_700_003_600_000);
        assert_eq!(commits[1].subject, "first change");
        assert_eq!(commits[1].author, "Alice");
        assert_eq!(commits[1].date, 1_700_000_000_000);
        for c in &commits {
            assert_eq!(c.hash.len(), 40);
            assert!(c.hash.starts_with(&c.short_hash));
            assert!(!c.short_hash.is_empty());
        }
        let json = serde_json::to_value(&commits[0]).unwrap();
        assert_eq!(json["subject"], "second change: finish alpha");
        assert_eq!(json["author"], "Bob");
        assert_eq!(json["date"], 1_700_003_600_000i64);
        assert!(json["shortHash"].is_string() && json["hash"].is_string());

        // Advance main after branching: still only the branch's own commits since merge-base.
        std::fs::write(
            root.join("src/main-only.ts"),
            "export const mainOnly = 1;\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "main advances"]);

        let after_main = get_review_commits(&root, &wt.relative_path, None).unwrap();
        assert_eq!(
            after_main.iter().map(|c| c.hash.clone()).collect::<Vec<_>>(),
            commits.iter().map(|c| c.hash.clone()).collect::<Vec<_>>(),
            "main's new commit must not appear in branch commits"
        );
        let explicit_main =
            get_review_commits(&root, &wt.relative_path, Some("main")).unwrap();
        assert_eq!(explicit_main, commits);
        // Comparing against the branch itself has no commits after the merge-base.
        assert!(
            get_review_commits(&root, &wt.relative_path, Some("feature/agent-x"))
                .unwrap()
                .is_empty()
        );
        let err = get_review_commits(&root, &wt.relative_path, Some("nope")).unwrap_err();
        assert!(err.contains("Base branch not found: nope"), "{err}");
        assert!(get_review_commits(&root, &root.to_string_lossy(), None).is_err());
        assert!(get_review_commits(&root, ".", None).is_err());

        // Branch listing: locals sorted alphabetically, then remotes; HEAD entries filtered.
        let main_sha = git(&root, &["rev-parse", "HEAD"]);
        for branch in ["refs/heads/alpha", "refs/heads/zeta"] {
            git(&wt_path, &["update-ref", branch, &main_sha]);
        }
        for remote in [
            "refs/remotes/origin/main",
            "refs/remotes/origin/HEAD",
            "refs/remotes/upstream/dev",
        ] {
            git(&wt_path, &["update-ref", remote, &main_sha]);
        }
        let branches = list_review_branches(&root, &wt.relative_path).unwrap();
        assert_eq!(
            branches,
            vec![
                "alpha",
                "feature/agent-x",
                "main",
                "zeta",
                "origin/main",
                "upstream/dev"
            ]
        );
        assert!(branches.iter().all(|b| b != "HEAD" && !b.ends_with("/HEAD")));
        assert!(list_review_branches(&root, &root.to_string_lossy()).is_err());
        assert!(list_review_branches(&root, ".").is_err());
    }

    #[test]
    fn review_change_info_respects_chosen_base_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        std::fs::create_dir_all(root.join("src")).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["config", "user.email", "agent-test@example.com"]);
        git(&root, &["config", "user.name", "Agent Test"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        std::fs::write(
            root.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 1;\n}\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "init"]);

        // Alternate base branch diverging from the initial commit.
        git(&root, &["checkout", "-q", "-b", "alt"]);
        std::fs::write(
            root.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 2;\n}\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "alt change"]);

        // Main advances too, then the worktree branches from main.
        git(&root, &["checkout", "-q", "main"]);
        std::fs::write(
            root.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 3;\n}\n",
        )
        .unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "main change"]);

        let wt = create_agent_worktree(&root, "x", "agent/x", None).unwrap();
        let wt_path = PathBuf::from(&wt.path);
        std::fs::write(
            wt_path.join("src/a.ts"),
            "export function alpha(x: number): number {\n  return x + 5;\n}\n",
        )
        .unwrap();
        git(&wt_path, &["add", "-A"]);
        git(&wt_path, &["commit", "-q", "-m", "feature change"]);

        let data_dir = tmp.path().join("data");
        let dummy_db = tmp.path().join("project.db");
        let overview = review_overview(
            &root,
            &dummy_db,
            &data_dir,
            &wt.relative_path,
            Some("main"),
        )
        .unwrap();
        let alpha = overview
            .symbols
            .iter()
            .find(|s| s.node.name == "alpha")
            .expect("alpha changed");
        assert_eq!(alpha.change, "modified");

        let info_main = review_change_info_with_base(
            &root,
            &dummy_db,
            &data_dir,
            &wt.relative_path,
            &alpha.node.id,
            Some("main"),
        )
        .unwrap();
        for needle in [
            "## Old source (base)",
            "  return x + 3;",
            "## New source (worktree)",
            "  return x + 5;",
            "-  return x + 3;",
            "+  return x + 5;",
        ] {
            assert!(info_main.context_text.contains(needle), "main base missing {needle:?}:\n{}", info_main.context_text);
        }
        assert!(!info_main.context_text.contains("x + 1"));
        assert!(!info_main.context_text.contains("x + 2"));

        let info_alt = review_change_info_with_base(
            &root,
            &dummy_db,
            &data_dir,
            &wt.relative_path,
            &alpha.node.id,
            Some("alt"),
        )
        .unwrap();
        for needle in [
            "## Old source (base)",
            "  return x + 1;",
            "## New source (worktree)",
            "  return x + 5;",
            "-  return x + 1;",
            "+  return x + 5;",
        ] {
            assert!(info_alt.context_text.contains(needle), "alt base missing {needle:?}:\n{}", info_alt.context_text);
        }
        assert!(!info_alt.context_text.contains("x + 2"));
        assert!(!info_alt.context_text.contains("x + 3"));
        assert_ne!(info_alt.content_hash, info_main.content_hash);
        assert_eq!(info_alt.target_id, info_main.target_id);

        // Default (None) auto-detects main and matches explicit "main".
        let info_default = review_change_info(
            &root,
            &dummy_db,
            &data_dir,
            &wt.relative_path,
            &alpha.node.id,
        )
        .unwrap();
        assert_eq!(info_default.content_hash, info_main.content_hash);
        assert_eq!(info_default.context_text, info_main.context_text);

        // Invalid base is an error.
        assert!(review_change_info_with_base(
            &root,
            &dummy_db,
            &data_dir,
            &wt.relative_path,
            &alpha.node.id,
            Some("nope")
        )
        .is_err());
    }

    #[test]
    fn risk_assessment_ranks_boundaries_public_api_and_tests() {
        use wecode_core::{EdgeInfo, NodeRef, ReviewGraphPayload, SymbolChange};
        let node = |id: &str, name: &str, file: &str, kind: &str, exported: bool| NodeRef {
            id: id.to_string(),
            kind: kind.to_string(),
            name: name.to_string(),
            qualified_name: name.to_string(),
            file_path: file.to_string(),
            start_line: 1,
            end_line: 5,
            signature: None,
            is_exported: exported,
        };
        let symbol = |node: NodeRef, change: &str| SymbolChange {
            node,
            change: change.to_string(),
            additions: 2,
            deletions: 1,
            diff: Vec::new(),
        };
        let edge = |source: &str, target: &str| EdgeInfo {
            source: source.to_string(),
            target: target.to_string(),
            kind: "calls".to_string(),
            line: Some(1),
            column: Some(1),
            confidence: 0.9,
            provenance: "tree-sitter".to_string(),
        };
        let graph = ReviewGraphPayload {
            symbols: vec![
                symbol(node("api", "updateAccount", "src/api/billing.ts", "function", true), "modified"),
                symbol(node("internal", "formatRow", "src/internal/rows.ts", "function", false), "modified"),
                symbol(node("test", "handlesRows", "tests/rows.test.ts", "function", false), "modified"),
                symbol(node("doc", "readme", "src/i18n/en.ts", "constant", true), "modified"),
            ],
            neighbors: Vec::new(),
            edges: vec![
                edge("c1", "api"),
                edge("c2", "api"),
                edge("c3", "api"),
                edge("c4", "api"),
                edge("c5", "api"),
                edge("internal", "leaf"),
            ],
        };
        let files = vec![
            WorktreeChangedFile { path: "src/api/billing.ts".into(), status: "modified".into(), additions: 2, deletions: 1 },
            WorktreeChangedFile { path: "src/internal/rows.ts".into(), status: "modified".into(), additions: 2, deletions: 1 },
            WorktreeChangedFile { path: "tests/rows.test.ts".into(), status: "modified".into(), additions: 2, deletions: 1 },
            WorktreeChangedFile { path: "src/i18n/en.ts".into(), status: "modified".into(), additions: 2, deletions: 1 },
        ];
        let risk = assess_review_risk(&graph, &files);
        let by_id = |id: &str| risk.iter().find(|r| r.symbol_id == id).unwrap();
        let api = by_id("api");
        assert_eq!(api.tier, "high");
        assert_eq!(api.fan_in, 5);
        assert!(api.reasons.contains(&"public_api_changed".to_string()));
        assert!(api.reasons.contains(&"high_fan_in".to_string()));

        let internal = by_id("internal");
        assert_eq!(internal.tier, "medium");
        assert_eq!(internal.fan_in, 0);
        assert_eq!(internal.fan_out, 1);

        let tests = by_id("test");
        assert_eq!(tests.tier, "low");
        assert_eq!(tests.reasons, vec!["tests_only".to_string()]);
        let docs = by_id("doc");
        assert_eq!(docs.tier, "low");
        assert_eq!(docs.reasons, vec!["docs_or_i18n".to_string()]);
    }

    #[test]
    fn failed_rules_escalate_risk_to_high_and_are_recorded() {
        use crate::rules::{ReviewValidation, RuleHit, RuleResult};
        use wecode_core::{NodeRef, ReviewGraphPayload, SymbolChange};
        let node = NodeRef {
            id: "sym-leaf".into(),
            kind: "function".into(),
            name: "helper".into(),
            qualified_name: "helper".into(),
            file_path: "src/lib/helper.ts".into(),
            start_line: 10,
            end_line: 20,
            signature: None,
            is_exported: false,
        };
        let graph = ReviewGraphPayload {
            symbols: vec![SymbolChange {
                node,
                change: "modified".into(),
                additions: 1,
                deletions: 1,
                diff: vec![],
            }],
            neighbors: vec![],
            edges: vec![],
        };
        let files = vec![WorktreeChangedFile {
            path: "src/lib/helper.ts".into(),
            status: "modified".into(),
            additions: 1,
            deletions: 1,
        }];
        // Baseline leaf helper is low risk.
        let baseline = assess_review_risk(&graph, &files);
        assert_eq!(baseline[0].tier, "low");
        assert!(baseline[0].failed_rules.is_empty());

        let validation = ReviewValidation {
            worktree_path: "/tmp/wt".into(),
            base: "main".into(),
            head: "abc1234".into(),
            passed: false,
            run_at: 1,
            results: vec![
                RuleResult {
                    id: "no-debug".into(),
                    title: "No leftover debug statements".into(),
                    kind: "no_pattern".into(),
                    status: "fail".into(),
                    message: "found debugger".into(),
                    hits: vec![RuleHit {
                        file: "src/lib/helper.ts".into(),
                        line: 12,
                        text: "debugger".into(),
                    }],
                },
                RuleResult {
                    id: "agent-sec".into(),
                    title: "Security review".into(),
                    kind: "agent".into(),
                    status: "fail".into(),
                    message: "agent flagged auth bypass".into(),
                    hits: vec![],
                },
                RuleResult {
                    id: "ok".into(),
                    title: "Passing rule".into(),
                    kind: "no_pattern".into(),
                    status: "pass".into(),
                    message: String::new(),
                    hits: vec![],
                },
            ],
        };
        let scored = assess_review_risk_with_validation(&graph, &files, Some(&validation));
        let item = &scored[0];
        assert_eq!(item.tier, "high");
        assert!(item.reasons.contains(&"failed_rule".to_string()));
        assert_eq!(
            item.failed_rules,
            vec![
                "No leftover debug statements".to_string(),
                "Security review".to_string()
            ]
        );
        assert!(item.score >= 60);

        // Global failure (no hits) also applies to every changed symbol.
        let mut global = validation.clone();
        global.results = vec![RuleResult {
            id: "require-readme".into(),
            title: "Require README".into(),
            kind: "require_path".into(),
            status: "fail".into(),
            message: "missing".into(),
            hits: vec![],
        }];
        let scored_global = assess_review_risk_with_validation(&graph, &files, Some(&global));
        assert_eq!(scored_global[0].tier, "high");
        assert_eq!(scored_global[0].failed_rules, vec!["Require README".to_string()]);
    }
}
