use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub relative_path: String,
    pub branch: String,
    pub head: String,
    pub is_main: bool,
    pub dirty_files: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeChangedFile {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSyncResult {
    pub committed: bool,
    pub commit_hash: Option<String>,
    pub pushed: bool,
    pub branch: String,
    pub pr_url: Option<String>,
    pub summary: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PredictedPath {
    pub path: String,
    pub reason: String,
    pub symbols: Vec<String>,
    pub confidence: String,
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if (ch == '-' || ch == '_' || ch == ' ' || ch == '/') && !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "agent-task".to_string()
    } else if trimmed.len() > 40 {
        trimmed[..40].trim_matches('-').to_string()
    } else {
        trimmed
    }
}

fn sanitize_branch(raw: &str, fallback_slug: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '/' {
            out.push(ch);
        } else if ch == ' ' {
            out.push('-');
        }
    }
    let cleaned = out.trim_matches('/').trim_matches('-').replace("..", "");
    if cleaned.is_empty() {
        format!("agent/{fallback_slug}")
    } else {
        cleaned
    }
}

fn resolve_owned_worktree(project_root: &Path, worktree_arg: &str) -> Result<PathBuf, String> {
    let candidate = if Path::new(worktree_arg).is_absolute() {
        PathBuf::from(worktree_arg)
    } else {
        project_root.join(worktree_arg)
    };
    let canonical_root = std::fs::canonicalize(project_root)
        .map_err(|e| format!("Cannot resolve project root: {e}"))?;
    let canonical_wt = std::fs::canonicalize(&candidate)
        .map_err(|e| format!("Worktree directory does not exist ({worktree_arg}): {e}"))?;
    let allowed_dir = canonical_root.join(".worktrees");
    if !canonical_wt.starts_with(&allowed_dir) {
        return Err("Refusing to modify a path outside project .worktrees/".to_string());
    }
    Ok(canonical_wt)
}

fn count_dirty_files(dir: &Path) -> usize {
    Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["status", "--porcelain"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .filter(|l| !l.trim().is_empty())
                .count()
        })
        .unwrap_or(0)
}

pub fn list_worktrees(project_root: &Path) -> Result<Vec<WorktreeInfo>, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(project_root)
        .args(["worktree", "list", "--porcelain"])
        .output()
        .map_err(|e| format!("Failed to invoke git worktree list: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }

    let canonical_root = std::fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let text = String::from_utf8_lossy(&out.stdout);
    let mut items = Vec::new();
    let mut cur_path: Option<PathBuf> = None;
    let mut cur_head = String::new();
    let mut cur_branch = String::new();

    let flush = |items: &mut Vec<WorktreeInfo>,
                 p: Option<PathBuf>,
                 head: &str,
                 branch: &str| {
        if let Some(path_buf) = p {
            let canon = std::fs::canonicalize(&path_buf).unwrap_or_else(|_| path_buf.clone());
            let is_main = canon == canonical_root;
            let rel = canon
                .strip_prefix(&canonical_root)
                .ok()
                .map(|r| r.to_string_lossy().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| ".".to_string());
            let short_head = if head.len() >= 7 { &head[..7] } else { head };
            items.push(WorktreeInfo {
                path: canon.to_string_lossy().to_string(),
                relative_path: rel,
                branch: branch
                    .strip_prefix("refs/heads/")
                    .unwrap_or(if branch.is_empty() { "detached" } else { branch })
                    .to_string(),
                head: short_head.to_string(),
                is_main,
                dirty_files: count_dirty_files(&canon),
            });
        }
    };

    for line in text.lines() {
        if line.trim().is_empty() {
            flush(&mut items, cur_path.take(), &cur_head, &cur_branch);
            cur_head.clear();
            cur_branch.clear();
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            cur_path = Some(PathBuf::from(rest.trim()));
        } else if let Some(rest) = line.strip_prefix("HEAD ") {
            cur_head = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("branch ") {
            cur_branch = rest.trim().to_string();
        }
    }
    flush(&mut items, cur_path.take(), &cur_head, &cur_branch);
    Ok(items)
}

pub fn create_agent_worktree(
    project_root: &Path,
    slug_raw: &str,
    branch_raw: &str,
    base_branch: Option<&str>,
) -> Result<WorktreeInfo, String> {
    let slug = sanitize_slug(slug_raw);
    let branch = sanitize_branch(branch_raw, &slug);
    let wt_parent = project_root.join(".worktrees");
    std::fs::create_dir_all(&wt_parent)
        .map_err(|e| format!("Failed to create .worktrees folder: {e}"))?;

    let mut target_dir = wt_parent.join(&slug);
    let mut suffix = 2u32;
    while target_dir.exists() {
        target_dir = wt_parent.join(format!("{slug}-{suffix}"));
        suffix += 1;
    }

    let rel_str = target_dir
        .strip_prefix(project_root)
        .unwrap_or(&target_dir)
        .to_string_lossy()
        .to_string();

    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(project_root)
        .args(["worktree", "add", &rel_str, "-b", &branch]);
    if let Some(base) = base_branch.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.arg(base);
    }

    let out = cmd
        .output()
        .map_err(|e| format!("Failed to run git worktree add: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git worktree add failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    let head = Command::new("git")
        .arg("-C")
        .arg(&target_dir)
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    Ok(WorktreeInfo {
        path: target_dir.to_string_lossy().to_string(),
        relative_path: rel_str,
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

    let mut stats_map: BTreeMap<String, (u32, u32)> = BTreeMap::new();
    if let Ok(num_out) = Command::new("git")
        .arg("-C")
        .arg(&wt)
        .args(["diff", "HEAD", "--numstat"])
        .output()
    {
        for line in String::from_utf8_lossy(&num_out.stdout).lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() >= 3 {
                let adds = parts[0].parse::<u32>().unwrap_or(0);
                let dels = parts[1].parse::<u32>().unwrap_or(0);
                stats_map.insert(parts[2].to_string(), (adds, dels));
            }
        }
    }

    let status_out = Command::new("git")
        .arg("-C")
        .arg(&wt)
        .args(["status", "--porcelain"])
        .output()
        .map_err(|e| format!("git status failed: {e}"))?;

    let mut files = Vec::new();
    for line in String::from_utf8_lossy(&status_out.stdout).lines() {
        if line.len() < 4 {
            continue;
        }
        let code = &line[..2];
        let raw_path = line[3..].trim();
        let file_path = raw_path
            .rsplit_once(" -> ")
            .map(|(_, new_p)| new_p)
            .unwrap_or(raw_path)
            .to_string();
        let status = if code.contains('?') || code.contains('A') {
            "added"
        } else if code.contains('D') {
            "deleted"
        } else {
            "modified"
        };
        let (additions, deletions) = stats_map.remove(&file_path).unwrap_or((0, 0));
        files.push(WorktreeChangedFile {
            path: file_path,
            status: status.to_string(),
            additions,
            deletions,
        });
    }
    Ok(files)
}

fn github_compare_url(worktree_dir: &Path, branch: &str) -> Option<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(worktree_dir)
        .args(["remote", "get-url", "origin"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let repo_url = if let Some(rest) = raw.strip_prefix("git@github.com:") {
        format!("https://github.com/{}", rest.trim_end_matches(".git"))
    } else if raw.starts_with("https://github.com/") {
        raw.trim_end_matches(".git").to_string()
    } else {
        return None;
    };
    Some(format!("{repo_url}/pull/new/{branch}"))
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

    let branch = Command::new("git")
        .arg("-C")
        .arg(&wt)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_else(|| "HEAD".to_string());

    let dirty = count_dirty_files(&wt);
    let mut committed = false;
    if dirty > 0 {
        let add_out = Command::new("git")
            .arg("-C")
            .arg(&wt)
            .args(["add", "-A"])
            .output()
            .map_err(|e| format!("git add failed: {e}"))?;
        if !add_out.status.success() {
            return Err(String::from_utf8_lossy(&add_out.stderr).trim().to_string());
        }

        let commit_msg = if message.trim().is_empty() {
            format!("feat: changes on {branch}")
        } else {
            message.trim().to_string()
        };
        let commit_out = Command::new("git")
            .arg("-C")
            .arg(&wt)
            .args(["commit", "-m", &commit_msg])
            .output()
            .map_err(|e| format!("git commit failed: {e}"))?;
        if !commit_out.status.success() {
            return Err(String::from_utf8_lossy(&commit_out.stderr).trim().to_string());
        }
        committed = true;
    }

    let commit_hash = Command::new("git")
        .arg("-C")
        .arg(&wt)
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());

    let mut pushed = false;
    if push {
        let push_out = Command::new("git")
            .arg("-C")
            .arg(&wt)
            .args(["push", "-u", "origin", &branch])
            .output()
            .map_err(|e| format!("git push failed: {e}"))?;
        if !push_out.status.success() {
            return Err(format!(
                "git push failed: {}",
                String::from_utf8_lossy(&push_out.stderr).trim()
            ));
        }
        pushed = true;
    }

    let mut pr_url = None;
    if create_pr {
        let title = pr_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&branch);
        let body = pr_body.unwrap_or("Created from WeCode isolated agent worktree.");
        if let Ok(gh_out) = Command::new("gh")
            .current_dir(&wt)
            .args(["pr", "create", "--title", title, "--body", body, "--head", &branch])
            .output()
        {
            if gh_out.status.success() {
                let url = String::from_utf8_lossy(&gh_out.stdout).trim().to_string();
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

pub fn predict_prompt_paths(
    db_path: &Path,
    prompt: &str,
    limit: usize,
) -> Result<Vec<PredictedPath>, String> {
    if !wecode_core::has_index(db_path) {
        return Ok(Vec::new());
    }

    const STOP_WORDS: &[&str] = &[
        "the", "and", "for", "with", "that", "this", "from", "into", "when", "make", "add",
        "update", "fix", "modify", "change", "create", "new", "file", "function", "code",
        "please", "help", "should", "need", "want", "also", "ensure", "agent", "work",
    ];
    let stop: HashSet<&str> = STOP_WORDS.iter().copied().collect();

    let mut tokens: Vec<String> = Vec::new();
    for raw in prompt.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '/') {
        let t = raw.trim();
        if t.len() < 3 {
            continue;
        }
        let lower = t.to_ascii_lowercase();
        if stop.contains(lower.as_str()) {
            continue;
        }
        if !tokens.contains(&lower) {
            tokens.push(lower);
        }
    }

    let mut by_file: BTreeMap<String, (f64, Vec<String>, String)> = BTreeMap::new();
    for tok in tokens.iter().take(8) {
        if let Ok(hits) = wecode_core::search_nodes(db_path, tok, 10) {
            for hit in hits {
                let entry = by_file.entry(hit.node.file_path.clone()).or_insert_with(|| {
                    (
                        0.0,
                        Vec::new(),
                        format!("Matches `{tok}` in indexed code graph"),
                    )
                });
                entry.0 += hit.score as f64;
                if hit.node.kind != "file"
                    && !entry.1.contains(&hit.node.name)
                    && entry.1.len() < 4
                {
                    entry.1.push(hit.node.name.clone());
                }
            }
        }
    }

    let mut ranked: Vec<(String, f64, Vec<String>, String)> = by_file
        .into_iter()
        .map(|(p, (score, syms, reason))| (p, score, syms, reason))
        .collect();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    let out = ranked
        .into_iter()
        .take(limit.max(1))
        .map(|(path, score, symbols, reason)| PredictedPath {
            path,
            reason,
            symbols,
            confidence: if score >= 3.5 {
                "high".to_string()
            } else {
                "medium".to_string()
            },
        })
        .collect();

    Ok(out)
}
