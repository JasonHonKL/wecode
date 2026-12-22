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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedPrOperation {
    pub op: String,
    pub kind: String,
    pub name: String,
    pub signature: String,
    pub summary: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedPrFile {
    pub path: String,
    pub status: String,
    pub purpose: String,
    pub review_note: String,
    pub symbols: Vec<String>,
    pub operations: Vec<LoadedPrOperation>,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedPrSection {
    pub id: String,
    pub short_label: String,
    pub title: String,
    pub rationale: String,
    pub risk: String,
    pub reviewer_agent: String,
    pub paths: Vec<LoadedPrFile>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedPrReview {
    pub id: String,
    pub number: u32,
    pub title: String,
    pub author: String,
    pub base_branch: String,
    pub head_branch: String,
    pub summary: String,
    pub url: Option<String>,
    pub source: String,
    pub sections: Vec<LoadedPrSection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPrMeta {
    number: Option<u32>,
    title: Option<String>,
    author: Option<GhPrAuthor>,
    base_ref_name: Option<String>,
    head_ref_name: Option<String>,
    body: Option<String>,
    url: Option<String>,
}

#[derive(Deserialize)]
struct GhPrAuthor {
    login: Option<String>,
}

fn parse_symbol_decl(line: &str) -> Option<(String, String, String)> {
    let s = line.trim();
    if s.starts_with("//") || s.starts_with("/*") || s.starts_with('*') {
        return None;
    }
    let clean = s
        .strip_prefix("export default ")
        .or_else(|| s.strip_prefix("export "))
        .or_else(|| s.strip_prefix("pub(crate) "))
        .or_else(|| s.strip_prefix("pub "))
        .unwrap_or(s);

    let (kind, rest) = if let Some(r) = clean.strip_prefix("async function ") {
        ("function", r)
    } else if let Some(r) = clean.strip_prefix("function ") {
        ("function", r)
    } else if let Some(r) = clean.strip_prefix("async fn ") {
        ("function", r)
    } else if let Some(r) = clean.strip_prefix("fn ") {
        ("function", r)
    } else if let Some(r) = clean.strip_prefix("class ") {
        ("class", r)
    } else if let Some(r) = clean.strip_prefix("struct ") {
        ("class", r)
    } else if let Some(r) = clean.strip_prefix("interface ") {
        ("interface", r)
    } else if let Some(r) = clean.strip_prefix("type ") {
        ("interface", r)
    } else {
        return None;
    };

    let name: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$')
        .collect();
    if name.len() < 2 {
        return None;
    }
    let sig = s.trim_end_matches('{').trim().to_string();
    Some((kind.to_string(), name, sig))
}

fn parse_hunk_new_start(header: &str) -> Option<(u32, u32)> {
    // Format: @@ -a,b +c,d @@
    let plus = header.split('+').nth(1)?;
    let range = plus.split_whitespace().next()?;
    let mut parts = range.split(',');
    let start = parts.next()?.parse::<u32>().ok()?;
    let len = parts
        .next()
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(1);
    Some((start, start.saturating_add(len.max(1))))
}

fn extract_ops_from_diff_text(
    diff_text: &str,
    file_path: &str,
    file_status: &str,
    db_path: &Path,
    project_root: &Path,
) -> (Vec<String>, Vec<LoadedPrOperation>) {
    let mut ops: Vec<LoadedPrOperation> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut touched_ranges: Vec<(u32, u32)> = Vec::new();

    for line in diff_text.lines() {
        if line.starts_with("@@") {
            if let Some(r) = parse_hunk_new_start(line) {
                touched_ranges.push(r);
            }
            continue;
        }
        if line.starts_with("+++") || line.starts_with("---") {
            continue;
        }
        if let Some(added) = line.strip_prefix('+') {
            if let Some((kind, name, sig)) = parse_symbol_decl(added) {
                if seen.insert(name.clone()) && ops.len() < 5 {
                    let op = if file_status == "added" { "add" } else { "add" };
                    ops.push(LoadedPrOperation {
                        op: op.to_string(),
                        kind,
                        name,
                        signature: sig,
                        summary: if file_status == "added" {
                            "Added in new file".to_string()
                        } else {
                            "Added in this PR".to_string()
                        },
                    });
                }
            }
        } else if let Some(removed) = line.strip_prefix('-') {
            if let Some((kind, name, sig)) = parse_symbol_decl(removed) {
                if seen.insert(name.clone()) && ops.len() < 5 {
                    let op = if file_status == "deleted" { "delete" } else { "modify" };
                    ops.push(LoadedPrOperation {
                        op: op.to_string(),
                        kind,
                        name,
                        signature: sig,
                        summary: if file_status == "deleted" {
                            "Removed with file".to_string()
                        } else {
                            "Updated signature or implementation".to_string()
                        },
                    });
                }
            }
        }
    }

    // Intersect touched line ranges with real indexed symbols from SQLite graph when available
    if wecode_core::has_index(db_path) {
        if let Ok(Some(fnode)) = wecode_core::get_file_node(db_path, file_path) {
            if let Ok(fdetail) = wecode_core::get_node(db_path, project_root, &fnode.id) {
                for rel in fdetail.outgoing {
                    if rel.edge.kind != "contains" || rel.node.kind == "file" {
                        continue;
                    }
                    let overlaps = touched_ranges
                        .iter()
                        .any(|(s, e)| rel.node.start_line <= *e && rel.node.end_line >= *s);
                    if overlaps && seen.insert(rel.node.name.clone()) && ops.len() < 5 {
                        ops.push(LoadedPrOperation {
                            op: "modify".to_string(),
                            kind: rel.node.kind.clone(),
                            name: rel.node.name.clone(),
                            signature: rel.node.signature.clone().unwrap_or_default(),
                            summary: format!(
                                "Modified lines {}–{}",
                                rel.node.start_line, rel.node.end_line
                            ),
                        });
                    }
                }
            }
        }
    }

    let symbols: Vec<String> = ops.iter().map(|o| o.name.clone()).collect();
    (symbols, ops)
}

fn classify_pr_file(path: &str) -> (&'static str, &'static str) {
    if path.starts_with("src-tauri/src/")
        || path.starts_with("src/types/")
        || path.starts_with("src/lib/")
    {
        ("high", "Shared backend, IPC contract, or core logic — verify types & callers.")
    } else if path.starts_with("src/components/")
        || path == "src/App.tsx"
        || path == "src/main.tsx"
        || path.starts_with("src/hooks/")
    {
        ("medium", "UI view or interactive panel — verify layout, state sync & navigation.")
    } else {
        ("low", "Styling, dev fixture, config, or docs.")
    }
}

fn first_summary_line(body: Option<&str>, fallback: &str) -> String {
    if let Some(b) = body {
        for line in b.lines() {
            let trimmed = line.trim().trim_start_matches('#').trim();
            if trimmed.is_empty()
                || trimmed.eq_ignore_ascii_case("summary")
                || trimmed.eq_ignore_ascii_case("verification")
            {
                continue;
            }
            return if trimmed.len() > 180 {
                format!("{}…", &trimmed[..177])
            } else {
                trimmed.to_string()
            };
        }
    }
    fallback.to_string()
}

pub fn load_pull_request(
    project_root: &Path,
    db_path: &Path,
    pr_ref: Option<&str>,
) -> Result<LoadedPrReview, String> {
    let ref_clean = pr_ref.map(str::trim).filter(|s| !s.is_empty());

    // 1. Try GitHub CLI (`gh pr view`) first when available
    let mut gh_meta: Option<GhPrMeta> = None;
    let mut gh_cmd = Command::new("gh");
    gh_cmd.current_dir(project_root).arg("pr").arg("view");
    if let Some(r) = ref_clean {
        gh_cmd.arg(r);
    }
    gh_cmd.args([
        "--json",
        "number,title,author,baseRefName,headRefName,body,url",
    ]);
    if let Ok(out) = gh_cmd.output() {
        if out.status.success() {
            gh_meta = serde_json::from_slice::<GhPrMeta>(&out.stdout).ok();
        }
    }

    let base_branch = gh_meta
        .as_ref()
        .and_then(|m| m.base_ref_name.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "main".to_string());
    let head_branch = gh_meta
        .as_ref()
        .and_then(|m| m.head_ref_name.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            Command::new("git")
                .arg("-C")
                .arg(project_root)
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .output()
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "HEAD".to_string())
        });

    let pr_number = gh_meta.as_ref().and_then(|m| m.number).unwrap_or(1);
    let source = if gh_meta.is_some() {
        "github".to_string()
    } else {
        "git".to_string()
    };

    // 2. Compute file list & numstat from git diff base...HEAD (fallback to `gh pr diff`)
    let diff_range = format!("{base_branch}...HEAD");
    let mut status_by_path: BTreeMap<String, String> = BTreeMap::new();
    let mut stats_by_path: BTreeMap<String, (u32, u32)> = BTreeMap::new();
    let mut full_diff = String::new();

    if let Ok(st_out) = Command::new("git")
        .arg("-C")
        .arg(project_root)
        .args(["diff", "--name-status", &diff_range])
        .output()
    {
        if st_out.status.success() {
            for line in String::from_utf8_lossy(&st_out.stdout).lines() {
                let parts: Vec<&str> = line.split('\t').collect();
                if parts.len() >= 2 {
                    let st = match parts[0].chars().next().unwrap_or('M') {
                        'A' => "added",
                        'D' => "deleted",
                        _ => "modified",
                    };
                    let path = parts.last().unwrap().trim().to_string();
                    status_by_path.insert(path, st.to_string());
                }
            }
        }
    }

    if let Ok(num_out) = Command::new("git")
        .arg("-C")
        .arg(project_root)
        .args(["diff", "--numstat", &diff_range])
        .output()
    {
        if num_out.status.success() {
            for line in String::from_utf8_lossy(&num_out.stdout).lines() {
                let parts: Vec<&str> = line.split('\t').collect();
                if parts.len() >= 3 {
                    let adds = parts[0].parse::<u32>().unwrap_or(0);
                    let dels = parts[1].parse::<u32>().unwrap_or(0);
                    stats_by_path.insert(parts[2].trim().to_string(), (adds, dels));
                }
            }
        }
    }

    if let Ok(diff_out) = Command::new("git")
        .arg("-C")
        .arg(project_root)
        .args(["diff", "-U0", &diff_range])
        .output()
    {
        if diff_out.status.success() {
            full_diff = String::from_utf8_lossy(&diff_out.stdout).to_string();
        }
    }

    // If local branch wasn't on the PR head, fall back to `gh pr diff`
    if status_by_path.is_empty() {
        let mut gh_diff = Command::new("gh");
        gh_diff.current_dir(project_root).arg("pr").arg("diff");
        if let Some(r) = ref_clean {
            gh_diff.arg(r);
        }
        if let Ok(out) = gh_diff.output() {
            if out.status.success() {
                full_diff = String::from_utf8_lossy(&out.stdout).to_string();
                let mut cur_path: Option<String> = None;
                let mut adds = 0u32;
                let mut dels = 0u32;
                for line in full_diff.lines() {
                    if let Some(rest) = line.strip_prefix("diff --git a/") {
                        if let Some(prev) = cur_path.take() {
                            stats_by_path.insert(prev, (adds, dels));
                        }
                        if let Some((_, b)) = rest.split_once(" b/") {
                            cur_path = Some(b.trim().to_string());
                            status_by_path.insert(b.trim().to_string(), "modified".to_string());
                        }
                        adds = 0;
                        dels = 0;
                    } else if line.starts_with("new file mode") {
                        if let Some(p) = &cur_path {
                            status_by_path.insert(p.clone(), "added".to_string());
                        }
                    } else if line.starts_with("deleted file mode") {
                        if let Some(p) = &cur_path {
                            status_by_path.insert(p.clone(), "deleted".to_string());
                        }
                    } else if line.starts_with('+') && !line.starts_with("+++") {
                        adds += 1;
                    } else if line.starts_with('-') && !line.starts_with("---") {
                        dels += 1;
                    }
                }
                if let Some(prev) = cur_path.take() {
                    stats_by_path.insert(prev, (adds, dels));
                }
            }
        }
    }

    // Split unified diff per file path
    let mut diff_by_file: BTreeMap<String, String> = BTreeMap::new();
    let mut current_file: Option<String> = None;
    for line in full_diff.lines() {
        if let Some(rest) = line.strip_prefix("diff --git a/") {
            current_file = rest.split_once(" b/").map(|(_, b)| b.trim().to_string());
            continue;
        }
        if let Some(f) = &current_file {
            let entry = diff_by_file.entry(f.clone()).or_default();
            entry.push_str(line);
            entry.push('\n');
        }
    }

    if status_by_path.is_empty() {
        return Err(format!(
            "No diff found against `{base_branch}` (and no matching GitHub PR diff)."
        ));
    }

    let mut high_files = Vec::new();
    let mut med_files = Vec::new();
    let mut low_files = Vec::new();

    for (path, status) in status_by_path {
        let (additions, deletions) = stats_by_path.get(&path).copied().unwrap_or((0, 0));
        let file_diff = diff_by_file.get(&path).map(String::as_str).unwrap_or("");
        let (symbols, operations) =
            extract_ops_from_diff_text(file_diff, &path, &status, db_path, project_root);
        let (risk, note) = classify_pr_file(&path);
        let purpose = if operations.is_empty() {
            format!("{} (+{} / −{} lines)", status, additions, deletions)
        } else {
            format!(
                "{} {} symbol(s): {}",
                if status == "added" { "Adds" } else { "Touches" },
                operations.len(),
                symbols.join(", ")
            )
        };

        let item = LoadedPrFile {
            path,
            status,
            purpose,
            review_note: note.to_string(),
            symbols,
            operations,
            additions,
            deletions,
        };
        match risk {
            "high" => high_files.push(item),
            "medium" => med_files.push(item),
            _ => low_files.push(item),
        }
    }

    let mut sections = Vec::new();
    if !high_files.is_empty() {
        sections.push(LoadedPrSection {
            id: "pr-step-1".to_string(),
            short_label: "Step 1".to_string(),
            title: "1. Core Backend, IPC & Shared Logic".to_string(),
            rationale: "Highest impact contracts and data flow — review first.".to_string(),
            risk: "high".to_string(),
            reviewer_agent: "Graph".to_string(),
            paths: high_files,
        });
    }
    if !med_files.is_empty() {
        sections.push(LoadedPrSection {
            id: "pr-step-2".to_string(),
            short_label: "Step 2".to_string(),
            title: "2. UI Views & Interactive Panels".to_string(),
            rationale: "Main screens, map rendering, and user workflows.".to_string(),
            risk: "medium".to_string(),
            reviewer_agent: "Graph".to_string(),
            paths: med_files,
        });
    }
    if !low_files.is_empty() {
        sections.push(LoadedPrSection {
            id: "pr-step-3".to_string(),
            short_label: "Step 3".to_string(),
            title: "3. Styles, Fixtures & Config".to_string(),
            rationale: "CSS, dev mock backend, and repo config — lowest blast radius.".to_string(),
            risk: "low".to_string(),
            reviewer_agent: "Graph".to_string(),
            paths: low_files,
        });
    }

    let title = gh_meta
        .as_ref()
        .and_then(|m| m.title.clone())
        .unwrap_or_else(|| format!("Diff: {head_branch} → {base_branch}"));
    let author = gh_meta
        .as_ref()
        .and_then(|m| m.author.as_ref())
        .and_then(|a| a.login.clone())
        .unwrap_or_else(|| "local".to_string());
    let summary = first_summary_line(
        gh_meta.as_ref().and_then(|m| m.body.as_deref()),
        "Grouped by risk & architectural layer from git diff and the indexed code graph.",
    );
    let url = gh_meta.as_ref().and_then(|m| m.url.clone());

    Ok(LoadedPrReview {
        id: format!("pr-{pr_number}"),
        number: pr_number,
        title,
        author,
        base_branch,
        head_branch,
        summary,
        url,
        source,
        sections,
    })
}
