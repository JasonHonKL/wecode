//! Isolated agent worktrees (git worktree under `<project>/.worktrees/`), diffs, commit/push
//! and prompt-based changed-file prediction.
//!
//! Security invariants:
//! - Only directories strictly inside `<project>/.worktrees/` (after canonicalization) may be
//!   passed to diff/commit operations; the main worktree and anything outside are refused.
//! - Every git invocation uses `Command::new` with separate arguments (never a shell), disables
//!   interactive credential prompts, and never interpolates user-controlled paths into commands.
//! - Branch names are sanitized, rejected if they start with `-`, and validated with
//!   `git check-ref-format --branch`.
//! - All failures are returned as `Err(String)` with useful stderr context; no panics.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub relative_path: String,
    pub branch: String,
    pub head: String,
    pub is_main: bool,
    pub dirty_files: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeChangedFile {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSyncResult {
    pub committed: bool,
    pub commit_hash: Option<String>,
    pub pushed: bool,
    pub branch: String,
    pub pr_url: Option<String>,
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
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
    files: Vec<PullRequestFile>,
}

// ---------------------------------------------------------------------------
// Git process helpers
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

fn output_error(out: &Output) -> String {
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !stderr.is_empty() {
        return stderr;
    }
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !stdout.is_empty() {
        return stdout;
    }
    format!("git exited with status {}", out.status)
}

/// Run git and return trimmed stdout, converting a non-zero exit into an error.
fn git_text(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = run_git(dir, args)?;
    if !out.status.success() {
        return Err(format!(
            "git {} failed: {}",
            args.join(" "),
            output_error(&out)
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Run a git command and return raw stdout bytes (needed for NUL-delimited porcelain output).
fn git_bytes(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = run_git(dir, args)?;
    if !out.status.success() {
        return Err(format!(
            "git {} failed: {}",
            args.join(" "),
            output_error(&out)
        ));
    }
    Ok(out.stdout)
}

fn is_valid_branch(dir: &Path, branch: &str) -> bool {
    if branch.is_empty() || branch.starts_with('-') || branch.chars().any(char::is_whitespace) {
        return false;
    }
    run_git(dir, &["check-ref-format", "--branch", branch])
        .map(|out| out.status.success())
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Sanitizers
// ---------------------------------------------------------------------------

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if matches!(ch, '-' | '_' | ' ' | '/') && !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    let clipped: String = trimmed.chars().take(40).collect();
    let clipped = clipped.trim_matches('-');
    if clipped.is_empty() {
        "agent-task".to_string()
    } else {
        clipped.to_string()
    }
}

fn sanitize_branch(raw: &str, fallback_slug: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '/') {
            out.push(ch);
        } else if ch == ' ' {
            out.push('-');
        }
    }
    let mut cleaned = out.trim_matches('/').trim_matches('-').to_string();
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "");
    }
    if cleaned.is_empty() {
        format!("agent/{fallback_slug}")
    } else {
        cleaned
    }
}

// ---------------------------------------------------------------------------
// Worktree path safety
// ---------------------------------------------------------------------------

fn resolve_owned_worktree(project_root: &Path, worktree_arg: &str) -> Result<PathBuf, String> {
    let canonical_root = std::fs::canonicalize(project_root)
        .map_err(|e| format!("Cannot resolve project root: {e}"))?;
    let candidate = if Path::new(worktree_arg).is_absolute() {
        PathBuf::from(worktree_arg)
    } else {
        canonical_root.join(worktree_arg)
    };
    let canonical_wt = std::fs::canonicalize(&candidate)
        .map_err(|e| format!("Worktree directory does not exist ({worktree_arg}): {e}"))?;
    let allowed_dir = canonical_root.join(".worktrees");
    if !canonical_wt.starts_with(&allowed_dir) || canonical_wt == allowed_dir {
        return Err("Refusing to modify a path outside project .worktrees/".to_string());
    }
    Ok(canonical_wt)
}

// ---------------------------------------------------------------------------
// Porcelain parsers
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
struct RawWorktree {
    path: String,
    head: String,
    branch: String,
}

fn parse_worktree_porcelain(text: &str) -> Vec<RawWorktree> {
    let mut records = Vec::new();
    let mut current: Option<RawWorktree> = None;

    let flush = |records: &mut Vec<RawWorktree>, cur: &mut Option<RawWorktree>| {
        if let Some(item) = cur.take() {
            if !item.path.is_empty() {
                records.push(item);
            }
        }
    };

    for line in text.lines() {
        if line.trim().is_empty() {
            flush(&mut records, &mut current);
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            flush(&mut records, &mut current);
            current = Some(RawWorktree {
                path: rest.trim().to_string(),
                head: String::new(),
                branch: String::new(),
            });
        } else if let Some(rest) = line.strip_prefix("HEAD ") {
            if let Some(cur) = current.as_mut() {
                cur.head = rest.trim().to_string();
            }
        } else if let Some(rest) = line.strip_prefix("branch ") {
            if let Some(cur) = current.as_mut() {
                cur.branch = rest.trim().to_string();
            }
        }
    }
    flush(&mut records, &mut current);
    records
}

fn count_dirty_files(dir: &Path) -> usize {
    let Ok(bytes) = git_bytes(dir, &["status", "--porcelain=v1", "-z"]) else {
        return 0;
    };
    if bytes.is_empty() {
        return 0;
    }
    // Every record is NUL-terminated; rename/copy entries have one extra path token.
    let mut count = 0usize;
    let mut tokens = bytes.split(|b| *b == 0).filter(|t| !t.is_empty());
    while let Some(tok) = tokens.next() {
        count += 1;
        if tok.len() >= 2 && (tok[0] == b'R' || tok[1] == b'R' || tok[0] == b'C' || tok[1] == b'C')
        {
            // Skip the original path of a rename/copy entry.
            let _ = tokens.next();
        }
    }
    count
}

/// Parse `git status --porcelain=v1 -z` into `(new_path, status)` pairs.
fn parse_status_z(bytes: &[u8]) -> Vec<(String, &'static str, bool)> {
    let mut out = Vec::new();
    let mut tokens = bytes.split(|b| *b == 0).filter(|t| !t.is_empty());
    while let Some(tok) = tokens.next() {
        if tok.len() < 3 {
            continue;
        }
        let code = [tok[0], tok[1]];
        let path = String::from_utf8_lossy(&tok[3..]).to_string();
        let renamed_or_copied =
            code[0] == b'R' || code[1] == b'R' || code[0] == b'C' || code[1] == b'C';
        if renamed_or_copied {
            // Consume the original path; the caller-facing path is the destination.
            let _ = tokens.next();
        }
        let status = if code[0] == b'?' || code[1] == b'?' || code.contains(&b'A') {
            "added"
        } else if code.contains(&b'D') {
            "deleted"
        } else {
            "modified"
        };
        out.push((path, status, code[0] == b'?'));
    }
    out
}

/// Parse `git diff --numstat -z` into path -> (additions, deletions).
fn parse_numstat_z(bytes: &[u8]) -> BTreeMap<String, (u32, u32)> {
    let mut stats = BTreeMap::new();
    let mut tokens = bytes.split(|b| *b == 0);
    while let Some(tok) = tokens.next() {
        if tok.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(tok);
        let mut parts = text.splitn(3, '\t');
        let adds = parts
            .next()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0);
        let dels = parts
            .next()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0);
        let path_field = parts.next().unwrap_or("");
        let path = if path_field.is_empty() {
            // Rename/copy entry: `adds\tdels\t\0<old>\0<new>\0`.
            let _old = tokens.next();
            let new = tokens.next().unwrap_or_default();
            String::from_utf8_lossy(new).to_string()
        } else {
            path_field.to_string()
        };
        if !path.is_empty() {
            stats.insert(path, (adds, dels));
        }
    }
    stats
}

fn count_lines_best_effort(path: &Path) -> u32 {
    std::fs::read(path)
        .map(|bytes| bytes.iter().filter(|b| **b == b'\n').count() as u32)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

pub fn list_worktrees(project_root: &Path) -> Result<Vec<WorktreeInfo>, String> {
    let raw = git_bytes(project_root, &["worktree", "list", "--porcelain"])?;
    let text = String::from_utf8_lossy(&raw);
    let canonical_root =
        std::fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());

    Ok(parse_worktree_porcelain(&text)
        .into_iter()
        .map(|entry| {
            let canon =
                std::fs::canonicalize(&entry.path).unwrap_or_else(|_| PathBuf::from(&entry.path));
            let is_main = canon == canonical_root;
            let relative_path = canon
                .strip_prefix(&canonical_root)
                .ok()
                .map(|rel| rel.to_string_lossy().replace('\\', "/"))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| ".".to_string());
            let branch = entry
                .branch
                .strip_prefix("refs/heads/")
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if entry.branch.is_empty() {
                        "detached".to_string()
                    } else {
                        entry.branch.clone()
                    }
                });
            let head: String = entry.head.chars().take(7).collect();
            WorktreeInfo {
                path: canon.to_string_lossy().to_string(),
                relative_path,
                branch,
                head,
                is_main,
                dirty_files: count_dirty_files(&canon),
            }
        })
        .collect())
}

pub fn create_agent_worktree(
    project_root: &Path,
    slug_raw: &str,
    branch_raw: &str,
    base_branch: Option<&str>,
) -> Result<WorktreeInfo, String> {
    let canonical_root = std::fs::canonicalize(project_root)
        .map_err(|e| format!("Cannot resolve project root: {e}"))?;
    let slug = sanitize_slug(slug_raw);
    let branch = sanitize_branch(branch_raw, &slug);
    if !is_valid_branch(&canonical_root, &branch) {
        return Err(format!("Invalid git branch name: {branch}"));
    }

    let base = base_branch.map(str::trim).filter(|s| !s.is_empty());
    if let Some(base) = base {
        if base.starts_with('-') || !is_valid_branch(&canonical_root, base) {
            return Err(format!("Invalid base branch name: {base}"));
        }
        git_text(
            &canonical_root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{base}^{{commit}}"),
            ],
        )
        .map_err(|_| format!("Base branch does not exist: {base}"))?;
    }

    let wt_parent = canonical_root.join(".worktrees");
    std::fs::create_dir_all(&wt_parent)
        .map_err(|e| format!("Failed to create .worktrees folder: {e}"))?;

    let mut target_dir = wt_parent.join(&slug);
    let mut suffix = 2u32;
    while target_dir.exists() {
        target_dir = wt_parent.join(format!("{slug}-{suffix}"));
        suffix += 1;
    }

    let relative_path = target_dir
        .strip_prefix(&canonical_root)
        .unwrap_or(&target_dir)
        .to_string_lossy()
        .replace('\\', "/");

    let mut args: Vec<&str> = vec!["worktree", "add", "-b", &branch, &relative_path];
    if let Some(base) = base {
        args.push(base);
    }
    git_text(&canonical_root, &args).map_err(|e| format!("git worktree add failed: {e}"))?;

    let canonical_wt = std::fs::canonicalize(&target_dir).unwrap_or(target_dir);
    let head = git_text(&canonical_wt, &["rev-parse", "--short", "HEAD"]).unwrap_or_default();

    Ok(WorktreeInfo {
        path: canonical_wt.to_string_lossy().to_string(),
        relative_path,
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

    let status_bytes = git_bytes(&wt, &["status", "--porcelain=v1", "-z"])?;
    let entries = parse_status_z(&status_bytes);
    if entries.is_empty() {
        return Ok(Vec::new());
    }

    let stats_bytes = git_bytes(&wt, &["diff", "HEAD", "--numstat", "-z"]).unwrap_or_default();
    let mut stats = parse_numstat_z(&stats_bytes);

    let mut files = Vec::with_capacity(entries.len());
    for (path, status, untracked) in entries {
        let (additions, deletions) = match stats.remove(&path) {
            Some(pair) => pair,
            None if untracked => (count_lines_best_effort(&wt.join(&path)), 0),
            None => (0, 0),
        };
        files.push(WorktreeChangedFile {
            path,
            status: status.to_string(),
            additions,
            deletions,
        });
    }
    Ok(files)
}

/// Convert a git remote URL for a GitHub repository into its web base URL.
fn github_repo_url(remote: &str) -> Option<String> {
    let trimmed = remote.trim();
    let path = if let Some(rest) = trimmed.strip_prefix("git@github.com:") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("https://github.com/") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("ssh://git@github.com/") {
        rest
    } else {
        return None;
    };
    let repo = path.trim_end_matches('/').trim_end_matches(".git");
    if repo.is_empty() {
        None
    } else {
        Some(format!("https://github.com/{repo}"))
    }
}

fn github_compare_url(worktree_dir: &Path, branch: &str) -> Option<String> {
    let remote = git_text(worktree_dir, &["remote", "get-url", "origin"]).ok()?;
    let base = github_repo_url(&remote)?;
    Some(format!("{base}/pull/new/{branch}"))
}

pub fn commit_and_push_worktree(
    project_root: &Path,
    worktree_arg: &str,
    message: &str,
    push: bool,
    create_pr: bool,
    pr_title: Option<&str>,
    pr_body: Option<&str>,
) -> Result<WorktreeSyncResult, String> {
    let wt = resolve_owned_worktree(project_root, worktree_arg)?;

    let branch = git_text(&wt, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    if branch.is_empty() || branch == "HEAD" {
        return Err("Cannot commit or push a detached HEAD worktree".to_string());
    }

    let dirty = count_dirty_files(&wt);
    let mut committed = false;
    if dirty > 0 {
        git_text(&wt, &["add", "-A"]).map_err(|e| format!("git add failed: {e}"))?;
        let commit_msg = if message.trim().is_empty() {
            format!("feat: changes on {branch}")
        } else {
            message.trim().to_string()
        };
        git_text(&wt, &["commit", "-m", &commit_msg])
            .map_err(|e| format!("git commit failed: {e}"))?;
        committed = true;
    }

    let commit_hash = git_text(&wt, &["rev-parse", "--short", "HEAD"])
        .ok()
        .filter(|s| !s.is_empty());

    let mut pushed = false;
    if push {
        git_text(&wt, &["push", "-u", "origin", &branch])
            .map_err(|e| format!("git push failed: {e}"))?;
        pushed = true;
    }

    let mut pr_url = None;
    if create_pr {
        let title = pr_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&branch);
        let body = pr_body.unwrap_or("Created from WeCode isolated agent worktree.");
        if let Ok(out) = Command::new("gh")
            .current_dir(&wt)
            .args([
                "pr", "create", "--title", title, "--body", body, "--head", &branch,
            ])
            .output()
        {
            if out.status.success() {
                let url = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !url.is_empty() {
                    pr_url = Some(url);
                }
            }
        }
        if pr_url.is_none() {
            pr_url = github_compare_url(&wt, &branch);
        }
    }

    let summary = match (committed, pushed, &pr_url) {
        (true, true, Some(_)) => format!("Committed, pushed `{branch}`, and prepared PR."),
        (true, true, None) => format!("Committed and pushed `{branch}` from isolated worktree."),
        (false, true, _) => format!("Pushed `{branch}` (worktree already clean)."),
        (true, false, _) => format!("Committed changes on `{branch}` in worktree."),
        (false, false, _) => format!("Worktree `{branch}` has no uncommitted changes."),
    };

    Ok(WorktreeSyncResult {
        committed,
        commit_hash,
        pushed,
        branch,
        pr_url,
        summary,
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
        "number,title,headRefName,baseRefName,author,url,isDraft,updatedAt,reviewDecision,mergeStateStatus,files";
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

const STOP_WORDS: &[&str] = &[
    "the", "and", "for", "with", "that", "this", "from", "into", "when", "make", "add", "update",
    "fix", "modify", "change", "create", "new", "file", "function", "code", "please", "help",
    "should", "need", "want", "also", "ensure", "agent", "work",
];

fn prompt_tokens(prompt: &str) -> Vec<String> {
    let stop: HashSet<&str> = STOP_WORDS.iter().copied().collect();
    let mut tokens: Vec<String> = Vec::new();
    for raw in prompt.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '/') {
        let t = raw.trim();
        if t.len() < 3 {
            continue;
        }
        let lower = t.to_ascii_lowercase();
        if stop.contains(lower.as_str()) || tokens.contains(&lower) {
            continue;
        }
        tokens.push(lower);
        if tokens.len() == 8 {
            break;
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

    let mut by_file: BTreeMap<String, (f64, Vec<String>, String)> = BTreeMap::new();
    for tok in prompt_tokens(prompt) {
        let Ok(hits) = wecode_core::search_nodes(db_path, &tok, 10) else {
            continue;
        };
        for hit in hits {
            let entry = by_file
                .entry(hit.node.file_path.clone())
                .or_insert_with(|| {
                    (
                        0.0,
                        Vec::new(),
                        format!("Matches `{tok}` in indexed code graph"),
                    )
                });
            entry.0 += hit.score as f64;
            if hit.node.kind != "file" && !entry.1.contains(&hit.node.name) && entry.1.len() < 4 {
                entry.1.push(hit.node.name.clone());
            }
        }
    }

    let mut ranked: Vec<(String, f64, Vec<String>, String)> = by_file
        .into_iter()
        .map(|(path, (score, symbols, reason))| (path, score, symbols, reason))
        .collect();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    Ok(ranked
        .into_iter()
        .take(limit.max(1))
        .map(|(path, score, symbols, reason)| PredictedPath {
            path,
            reason,
            symbols,
            confidence: if score >= 3.5 { "high" } else { "medium" }.to_string(),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn init_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        run(root, &["init", "-q"]);
        run(root, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        run(root, &["config", "user.email", "test@example.com"]);
        run(root, &["config", "user.name", "Test User"]);
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(
            root.join("src/lib.rs"),
            "pub fn one() {}\npub fn two() {}\n",
        )
        .unwrap();
        run(root, &["add", "-A"]);
        run(root, &["commit", "-qm", "initial"]);
        dir
    }

    #[test]
    fn sanitizes_slugs_and_branches() {
        assert_eq!(sanitize_slug("  Fix / Graph Cache!! "), "fix-graph-cache");
        assert_eq!(sanitize_slug("___"), "agent-task");
        assert_eq!(sanitize_slug(&"a".repeat(60)).len(), 40);
        assert_eq!(sanitize_branch("feature/foo bar", "x"), "feature/foo-bar");
        assert_eq!(sanitize_branch("..", "x"), "agent/x");
        assert_eq!(sanitize_branch("a..b/c", "x"), "ab/c");
        assert_eq!(sanitize_branch("-", "x"), "agent/x");
    }

    #[test]
    fn parses_worktree_porcelain() {
        let text = "worktree /repo\nHEAD abcdef1234567890\nbranch refs/heads/main\n\n\
                    worktree /repo/.worktrees/foo\nHEAD 1234567890abcdef\nbranch refs/heads/agent/foo\n";
        let parsed = parse_worktree_porcelain(text);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].path, "/repo");
        assert_eq!(parsed[0].branch, "refs/heads/main");
        assert_eq!(parsed[1].path, "/repo/.worktrees/foo");
        assert_eq!(parsed[1].head, "1234567890abcdef");
    }

    #[test]
    fn parses_status_and_numstat_z() {
        let status = b"RM renamed.txt\0one.txt\0?? new.txt\0 M edited.txt\0 D gone.txt\0";
        let entries = parse_status_z(status);
        assert_eq!(
            entries,
            vec![
                ("renamed.txt".to_string(), "modified", false),
                ("new.txt".to_string(), "added", true),
                ("edited.txt".to_string(), "modified", false),
                ("gone.txt".to_string(), "deleted", false),
            ]
        );
        let numstat = b"2\t1\t\0one.txt\0renamed.txt\0-\t-\timage.png\0";
        let stats = parse_numstat_z(numstat);
        assert_eq!(stats.get("renamed.txt"), Some(&(2, 1)));
        assert_eq!(stats.get("image.png"), Some(&(0, 0)));
    }

    #[test]
    fn extracts_github_repo_urls() {
        assert_eq!(
            github_repo_url("git@github.com:JasonHonKL/wecode.git").as_deref(),
            Some("https://github.com/JasonHonKL/wecode")
        );
        assert_eq!(
            github_repo_url("https://github.com/acme/app/").as_deref(),
            Some("https://github.com/acme/app")
        );
        assert_eq!(github_repo_url("git@gitlab.com:acme/app.git"), None);
    }

    #[test]
    fn extracts_prompt_tokens() {
        assert_eq!(
            prompt_tokens("Please fix the Graph cache; graph cache parser!"),
            vec!["graph", "cache", "parser"]
        );
        assert!(prompt_tokens("a an to").is_empty());
    }

    #[test]
    fn rejects_paths_outside_worktrees() {
        let repo = init_repo();
        let root = std::fs::canonicalize(repo.path()).unwrap();
        assert!(resolve_owned_worktree(&root, ".").is_err());
        assert!(resolve_owned_worktree(&root, "src").is_err());
        assert!(resolve_owned_worktree(&root, "/tmp").is_err());
        assert!(get_worktree_diff(&root, root.to_str().unwrap()).is_err());
    }

    #[test]
    fn worktree_lifecycle_create_diff_commit() {
        let repo = init_repo();
        let root = std::fs::canonicalize(repo.path()).unwrap();

        let created = create_agent_worktree(&root, "Graph Cache", "agent/graph-cache", None)
            .expect("create worktree");
        assert_eq!(created.relative_path, ".worktrees/graph-cache");
        assert_eq!(created.branch, "agent/graph-cache");
        assert!(!created.is_main);
        assert!(Path::new(&created.path).is_dir());

        // A second request for the same slug picks a unique directory.
        let duplicate =
            create_agent_worktree(&root, "Graph Cache", "agent/graph-cache-2", Some("main"))
                .expect("second worktree");
        assert_eq!(duplicate.relative_path, ".worktrees/graph-cache-2");

        let listed = list_worktrees(&root).expect("list");
        assert_eq!(listed.len(), 3);
        assert!(listed.iter().any(|w| w.is_main && w.relative_path == "."));
        assert!(listed.iter().any(
            |w| w.relative_path == ".worktrees/graph-cache" && w.branch == "agent/graph-cache"
        ));

        let wt = PathBuf::from(&created.path);
        std::fs::write(wt.join("src/new.rs"), "fn a() {}\nfn b() {}\nfn c() {}\n").unwrap();
        std::fs::write(wt.join("src/lib.rs"), "pub fn one() {}\n").unwrap();
        let diff = get_worktree_diff(&root, &created.relative_path).expect("diff");
        let added = diff
            .iter()
            .find(|f| f.path == "src/new.rs")
            .expect("new file");
        assert_eq!(added.status, "added");
        assert_eq!(added.additions, 3);
        assert_eq!(added.deletions, 0);
        let modified = diff
            .iter()
            .find(|f| f.path == "src/lib.rs")
            .expect("modified file");
        assert_eq!(modified.status, "modified");

        let sync = commit_and_push_worktree(
            &root,
            &created.relative_path,
            "feat: graph cache",
            false,
            false,
            None,
            None,
        )
        .expect("commit");
        assert!(sync.committed);
        assert!(!sync.pushed);
        assert_eq!(sync.branch, "agent/graph-cache");
        assert_eq!(sync.commit_hash.as_deref().map(str::len), Some(7));
        assert!(sync.summary.contains("Committed changes"));

        let message = git_text(&wt, &["log", "-1", "--pretty=%s"]).unwrap();
        assert_eq!(message, "feat: graph cache");
        assert!(get_worktree_diff(&root, &created.relative_path)
            .unwrap()
            .is_empty());

        let clean = commit_and_push_worktree(
            &root,
            &created.relative_path,
            "noop",
            false,
            false,
            None,
            None,
        )
        .expect("clean worktree");
        assert!(!clean.committed);
        assert!(!clean.pushed);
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
    fn rejects_invalid_branch_and_missing_base() {
        let repo = init_repo();
        let root = std::fs::canonicalize(repo.path()).unwrap();
        assert!(create_agent_worktree(&root, "x", "a//b", None).is_err());
        assert!(create_agent_worktree(&root, "x", "agent/x", Some("no-such-branch")).is_err());
        assert!(create_agent_worktree(&root, "x", "agent/x", Some("--orphan")).is_err());
    }
}
