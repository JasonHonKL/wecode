//! Agent team backend: manager chat (read-only planning) + worker agent runs in isolated
//! git worktrees.
//!
//! Workers persist metadata in `<project_db_path>.agents.json` and raw output in
//! `<app_data_dir>/agent-logs/<runId>.log`. A global registry tracks live child processes so
//! runs can be stopped via their process group.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::worktree;

const MAX_CHUNK_CHARS: usize = 4_000;
const MAX_FIELD_CHARS: usize = 500;
const MAX_MANAGER_RAW_REPLY_CHARS: usize = 20_000;
const MAX_MANAGER_TASKS: usize = 5;
const MAX_MANAGER_HISTORY_TURNS: usize = 8;

// ---------------------------------------------------------------------------
// Wire models
// ---------------------------------------------------------------------------

/// One worker agent run (`AgentRun` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRun {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub agent: String,
    pub model: Option<String>,
    pub worktree_path: String,
    pub branch: String,
    pub slug: String,
    pub status: String,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
}

/// Worker run event (`AgentEvent` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEvent {
    pub run_id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(default)]
    pub delta: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub run: Option<AgentRun>,
}

impl AgentEvent {
    pub fn status(run: &AgentRun, message: &str) -> Self {
        AgentEvent {
            run_id: run.id.clone(),
            event_type: "status".to_string(),
            delta: None,
            message: Some(message.to_string()),
            run: Some(run.clone()),
        }
    }

    pub fn chunk(run_id: &str, delta: &str) -> Self {
        AgentEvent {
            run_id: run_id.to_string(),
            event_type: "chunk".to_string(),
            delta: Some(delta.to_string()),
            message: None,
            run: None,
        }
    }

    pub fn done(run: &AgentRun) -> Self {
        AgentEvent {
            run_id: run.id.clone(),
            event_type: "done".to_string(),
            delta: None,
            message: None,
            run: Some(run.clone()),
        }
    }

    pub fn error(run: &AgentRun) -> Self {
        let message = run.error.clone().unwrap_or_else(|| "Agent run failed".to_string());
        AgentEvent {
            run_id: run.id.clone(),
            event_type: "error".to_string(),
            delta: None,
            message: Some(message),
            run: Some(run.clone()),
        }
    }
}

/// A task suggested by the manager agent (`ManagerTask` in wire.ts).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagerTask {
    pub title: String,
    pub prompt: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
}

/// One chat turn for the manager (`ManagerTurn` in wire.ts).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagerTurn {
    pub role: String,
    pub content: String,
}

/// Manager chat reply (`ManagerChatReply` in wire.ts).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagerChatReply {
    pub reply: String,
    pub tasks: Vec<ManagerTask>,
}

/// Manager chat event (`ManagerEvent` in wire.ts).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagerEvent {
    pub request_id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(default)]
    pub delta: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub reply: Option<ManagerChatReply>,
}

impl ManagerEvent {
    pub fn status(request_id: &str, message: &str) -> Self {
        ManagerEvent {
            request_id: request_id.to_string(),
            event_type: "status".to_string(),
            delta: None,
            message: Some(message.to_string()),
            reply: None,
        }
    }

    pub fn chunk(request_id: &str, delta: &str) -> Self {
        ManagerEvent {
            request_id: request_id.to_string(),
            event_type: "chunk".to_string(),
            delta: Some(delta.to_string()),
            message: None,
            reply: None,
        }
    }

    pub fn done(request_id: &str, reply: ManagerChatReply) -> Self {
        ManagerEvent {
            request_id: request_id.to_string(),
            event_type: "done".to_string(),
            delta: None,
            message: None,
            reply: Some(reply),
        }
    }

    pub fn error(request_id: &str, message: &str) -> Self {
        ManagerEvent {
            request_id: request_id.to_string(),
            event_type: "error".to_string(),
            delta: None,
            message: Some(message.to_string()),
            reply: None,
        }
    }
}

pub type AgentEmit = Arc<dyn Fn(AgentEvent) + Send + Sync>;
pub type ManagerEmit = Arc<dyn Fn(ManagerEvent) + Send + Sync>;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

static RUN_COUNTER: AtomicU64 = AtomicU64::new(0);

fn new_run_id() -> String {
    let ms = now_ms().max(0) as u64;
    let counter = RUN_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("run_{ms}_{counter}")
}

fn cap_plain(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn tail_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_string();
    }
    s.chars().skip(count - max_chars).collect()
}

fn split_chunks(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let chars: Vec<char> = text.chars().collect();
    chars
        .chunks(MAX_CHUNK_CHARS)
        .map(|chunk| chunk.iter().collect())
        .filter(|s: &String| !s.is_empty())
        .collect()
}

/// Normalize an optional model override: trim; empty or `"default"` (case-insensitive) → `None`.
pub fn normalize_worker_model(model: Option<&str>) -> Option<String> {
    let trimmed = model?.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn parse_worker_agent(agent: &str) -> Result<wecode_explain::agents::AgentKind, String> {
    wecode_explain::agents::AgentKind::from_id(agent).ok_or_else(|| {
        format!("unknown agent `{agent}` (expected claude, opencode or codex)")
    })
}

// ---------------------------------------------------------------------------
// Worker command plans
// ---------------------------------------------------------------------------

/// CLI program, args, and prompt delivery for a worker run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerCommandPlan {
    pub program: String,
    pub args: Vec<String>,
    pub prompt_on_stdin: bool,
}

/// Build the worker CLI arguments for a run. `worktree_path` is substituted into codex's `-C`.
pub fn worker_command_plan(
    agent: &str,
    prompt: &str,
    model: Option<&str>,
    worktree_path: &Path,
) -> Result<WorkerCommandPlan, String> {
    let kind = parse_worker_agent(agent)?;
    let model = normalize_worker_model(model);
    let program = kind.id().to_string();
    let mut args: Vec<String> = Vec::new();
    let prompt_on_stdin;
    match kind.id() {
        "claude" => {
            for a in [
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--permission-mode",
                "acceptEdits",
            ] {
                args.push(a.to_string());
            }
            if let Some(m) = model.as_deref() {
                args.push("--model".to_string());
                args.push(m.to_string());
            }
            prompt_on_stdin = true;
        }
        "opencode" => {
            args.push("run".to_string());
            args.push("--format".to_string());
            args.push("json".to_string());
            if let Some(m) = model.as_deref() {
                args.push("--model".to_string());
                args.push(m.to_string());
            }
            args.push(prompt.to_string());
            prompt_on_stdin = false;
        }
        "codex" => {
            for a in [
                "exec",
                "--json",
                "--sandbox",
                "workspace-write",
                "--skip-git-repo-check",
                "-C",
            ] {
                args.push(a.to_string());
            }
            args.push(worktree_path.to_string_lossy().to_string());
            if let Some(m) = model.as_deref() {
                args.push("--model".to_string());
                args.push(m.to_string());
            }
            args.push("-".to_string());
            prompt_on_stdin = true;
        }
        other => return Err(format!("unsupported worker agent `{other}`")),
    }
    Ok(WorkerCommandPlan {
        program,
        args,
        prompt_on_stdin,
    })
}

fn worker_override_slot() -> &'static Mutex<Option<Vec<String>>> {
    static OVERRIDE: OnceLock<Mutex<Option<Vec<String>>>> = OnceLock::new();
    OVERRIDE.get_or_init(|| Mutex::new(None))
}

/// Test hook: run `cmd` (program + optional leading args) instead of the real worker CLI,
/// appending the worker plan's args. `None` restores normal behaviour.
/// `WECODE_FAKE_WORKER_CMD` (whitespace-separated) is honoured when no override is set.
#[doc(hidden)]
pub fn set_worker_command_override_for_tests(cmd: Option<Vec<String>>) {
    *worker_override_slot().lock().unwrap_or_else(|e| e.into_inner()) = cmd;
}

fn current_worker_override() -> Option<Vec<String>> {
    let explicit = worker_override_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if explicit.is_some() {
        return explicit;
    }
    std::env::var("WECODE_FAKE_WORKER_CMD")
        .ok()
        .map(|s| s.split_whitespace().map(str::to_string).collect::<Vec<_>>())
        .filter(|v| !v.is_empty())
}

// ---------------------------------------------------------------------------
// Agent rules block (natural-language rules injected into prompts)
// ---------------------------------------------------------------------------

/// Format enabled `kind == "agent"` review rules as a clearly separated prompt block, in rule
/// order. Deterministic rule kinds (`no_pattern`, `forbid_path`, `require_path`) and disabled
/// rules are excluded. Returns an empty string when there are no enabled agent rules.
pub fn agent_rules_block(rules: &crate::rules::ReviewRules) -> String {
    let mut lines: Vec<String> = Vec::new();
    for rule in &rules.rules {
        if !rule.enabled || rule.kind != crate::rules::RULE_AGENT {
            continue;
        }
        let text = rule
            .prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| rule.title.trim());
        if !text.is_empty() {
            lines.push(text.to_string());
        }
    }
    if lines.is_empty() {
        return String::new();
    }
    let mut out = String::from("## Project rules — you must follow these\n");
    for line in lines {
        out.push_str("- ");
        out.push_str(&line);
        out.push('\n');
    }
    out
}

/// Prepend the project's enabled agent-rules block (if any) to a worker task prompt.
pub fn build_worker_prompt(original: &str, rules: &crate::rules::ReviewRules) -> String {
    let block = agent_rules_block(rules);
    if block.is_empty() {
        return original.to_string();
    }
    format!("{}\n{}", block.trim_end(), original)
}

// ---------------------------------------------------------------------------
// Worker stream text extraction
// ---------------------------------------------------------------------------

/// Stateful per-stream extractor that turns CLI output lines into human-readable chunks while
/// keeping fallback completion text (used when no streamed deltas were seen).
pub struct WorkerTextExtractor {
    agent: String,
    saw_text: bool,
    snapshot: Option<String>,
    final_result: Option<String>,
    error: Option<String>,
}

impl WorkerTextExtractor {
    pub fn new(agent: &str) -> Self {
        WorkerTextExtractor {
            agent: agent.to_string(),
            saw_text: false,
            snapshot: None,
            final_result: None,
            error: None,
        }
    }

    pub fn error(&self) -> Option<String> {
        self.error.clone()
    }

    /// Process one raw line and return immediate chunks to emit (possibly empty).
    pub fn push_line(&mut self, raw_line: &str) -> Vec<String> {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        let parsed_json: Option<Value> = serde_json::from_str(trimmed).ok();
        let Some(value) = parsed_json.as_ref().filter(|v| v.is_object()) else {
            // Plain-text output (not JSON): forward the raw line.
            self.saw_text = true;
            return vec![format!("{trimmed}\n")];
        };

        let kind = match self.agent.as_str() {
            "claude" => wecode_explain::agents::AgentKind::Claude,
            "opencode" => wecode_explain::agents::AgentKind::Opencode,
            "codex" => wecode_explain::agents::AgentKind::Codex,
            _ => {
                self.saw_text = true;
                return vec![format!("{trimmed}\n")];
            }
        };
        let parsed = kind.parse_line(trimmed);

        if let Some(err) = parsed.error.filter(|e| !e.trim().is_empty()) {
            self.error = Some(err);
            return Vec::new();
        }

        let mut out: Vec<String> = Vec::new();
        match self.agent.as_str() {
            "claude" => {
                // Tool-use activity from stream_event content_block_start.
                if value.get("type").and_then(Value::as_str) == Some("stream_event") {
                    if let Some(ev) = value.get("event") {
                        if ev.get("type").and_then(Value::as_str) == Some("content_block_start") {
                            if let Some(block) = ev.get("content_block") {
                                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                                    if let Some(name) = block
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .filter(|s| !s.is_empty())
                                    {
                                        out.push(format!("\n→ {name}\n"));
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(delta) = parsed.delta.filter(|d| !d.is_empty()) {
                    self.saw_text = true;
                    out.push(delta);
                }
                if let Some(snap) = parsed.snapshot.filter(|s| !s.is_empty()) {
                    self.snapshot = Some(snap);
                } else if let Some(fr) = parsed.final_result.filter(|s| !s.is_empty()) {
                    self.final_result = Some(fr);
                }
            }
            "opencode" => {
                if let Some(delta) = parsed.delta.filter(|d| !d.is_empty()) {
                    self.saw_text = true;
                    out.push(delta);
                }
                if let Some(snap) = parsed.snapshot.filter(|s| !s.is_empty()) {
                    self.saw_text = true;
                    let mut chunk = snap;
                    if !chunk.ends_with('\n') {
                        chunk.push('\n');
                    }
                    out.push(chunk);
                }
            }
            "codex" => {
                if let Some(delta) = parsed.delta.filter(|d| !d.is_empty()) {
                    self.saw_text = true;
                    out.push(delta);
                }
                if let Some(snap) = parsed.snapshot.filter(|s| !s.is_empty()) {
                    self.saw_text = true;
                    let mut chunk = snap;
                    if !chunk.ends_with('\n') {
                        chunk.push('\n');
                    }
                    out.push(chunk);
                }
                if let Some(fr) = parsed.final_result.filter(|s| !s.is_empty()) {
                    self.final_result = Some(fr);
                }
            }
            _ => {}
        }
        out
    }

    /// Emit any buffered fallback completion text at EOF if nothing was streamed yet.
    pub fn finish(&mut self) -> Vec<String> {
        if self.saw_text {
            return Vec::new();
        }
        if let Some(snap) = self.snapshot.take() {
            if !snap.trim().is_empty() {
                self.saw_text = true;
                return vec![snap];
            }
        }
        if let Some(fr) = self.final_result.take() {
            if !fr.trim().is_empty() {
                self.saw_text = true;
                return vec![fr];
            }
        }
        Vec::new()
    }
}

// ---------------------------------------------------------------------------
// Worker run persistence
// ---------------------------------------------------------------------------

fn runs_file_path(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(".agents.json");
    PathBuf::from(os)
}

static RUNS_FILE_LOCK: Mutex<()> = Mutex::new(());

/// Load persisted runs for a project. Missing or corrupt files yield an empty list.
pub fn load_agent_runs(db_path: &Path) -> Vec<AgentRun> {
    let path = runs_file_path(db_path);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<AgentRun>>(&raw).unwrap_or_default()
}

fn save_agent_runs(db_path: &Path, runs: &[AgentRun]) -> Result<(), String> {
    let path = runs_file_path(db_path);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create agent runs directory: {e}"))?;
        }
    }
    let raw = serde_json::to_string_pretty(runs)
        .map_err(|e| format!("Failed to serialize agent runs: {e}"))?;
    fs::write(&path, raw).map_err(|e| format!("Failed to write agent runs: {e}"))
}

fn append_agent_run(db_path: &Path, run: &AgentRun) -> Result<(), String> {
    let _guard = RUNS_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut runs = load_agent_runs(db_path);
    runs.push(run.clone());
    save_agent_runs(db_path, &runs)
}

fn update_agent_run<F>(
    db_path: &Path,
    run_id: &str,
    mutate: F,
) -> Result<Option<AgentRun>, String>
where
    F: FnOnce(&mut AgentRun),
{
    let _guard = RUNS_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut runs = load_agent_runs(db_path);
    let Some(run) = runs.iter_mut().find(|r| r.id == run_id) else {
        return Ok(None);
    };
    mutate(run);
    let updated = run.clone();
    save_agent_runs(db_path, &runs)?;
    Ok(Some(updated))
}

// ---------------------------------------------------------------------------
// Live worker registry
// ---------------------------------------------------------------------------

struct LiveRun {
    pid: u32,
    child: Arc<Mutex<Child>>,
    cancelled: Arc<AtomicBool>,
}

fn registry() -> &'static Mutex<HashMap<String, Arc<LiveRun>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<LiveRun>>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// True while a worker process for `run_id` is tracked as live in this process.
pub fn is_worker_run_live(run_id: &str) -> bool {
    registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(run_id)
}

fn kill_live(live: &LiveRun) {
    #[cfg(unix)]
    {
        let pid = live.pid as i32;
        if pid > 0 {
            // Worker children are spawned in their own process group (`process_group(0)`).
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let mut child = live.child.lock().unwrap_or_else(|e| e.into_inner());
    let _ = child.kill();
}

fn append_log_line(log: &Arc<Mutex<Option<fs::File>>>, line: &str) {
    let mut guard = log.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(file) = guard.as_mut() {
        let _ = file.write_all(line.as_bytes());
        let _ = file.write_all(b"\n");
        let _ = file.flush();
    }
}

fn emit_worker_chunk(emit: &AgentEmit, run_id: &str, text: &str) {
    for chunk in split_chunks(text) {
        emit(AgentEvent::chunk(run_id, &chunk));
    }
}

fn git_current_branch(wt: &Path) -> Result<String, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(wt)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("Failed to invoke git: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git rev-parse failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let branch = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if branch.is_empty() {
        return Err("Worktree has no current branch".to_string());
    }
    Ok(branch)
}

// ---------------------------------------------------------------------------
// Worker runs: start / stop / list / log
// ---------------------------------------------------------------------------

/// Start a worker agent run in an owned git worktree (existing when `worktree_path` is given,
/// otherwise created from `slug`/`branch` + `base_branch`). Persists the run, emits a status
/// event, and spawns a background thread that streams/parses output, logs raw lines, emits
/// chunk events, and finalizes the run.
///
/// Enabled `kind == "agent"` project rules are prepended to the prompt sent to the CLI;
/// `AgentRun.prompt` always stores the original prompt.
#[allow(clippy::too_many_arguments)]
pub fn start_agent_run_core(
    project_root: &Path,
    db_path: &Path,
    data_dir: &Path,
    title: &str,
    prompt: &str,
    slug: Option<&str>,
    branch: Option<&str>,
    worktree_path: Option<&str>,
    agent: &str,
    model: Option<&str>,
    base_branch: Option<&str>,
    emit: AgentEmit,
) -> Result<AgentRun, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("Title is required".to_string());
    }
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err("Prompt is required".to_string());
    }
    let agent_kind = parse_worker_agent(agent)?;
    let agent_id = agent_kind.id().to_string();
    let model_norm = normalize_worker_model(model);
    let base_branch = base_branch.map(str::trim).filter(|s| !s.is_empty());

    let canonical_root = fs::canonicalize(project_root)
        .map_err(|e| format!("Cannot resolve project root: {e}"))?;

    let (wt_dir, branch_name, slug_name) =
        if let Some(wp) = worktree_path.map(str::trim).filter(|s| !s.is_empty()) {
            let wt = worktree::resolve_owned_worktree(&canonical_root, wp)?;
            let branch = git_current_branch(&wt)?;
            let slug = wt
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "agent-task".to_string());
            (wt, branch, slug)
        } else {
            let slug_source = slug
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(title);
            let slug_clean = worktree::sanitize_slug(slug_source);
            let branch_clean = match branch.map(str::trim).filter(|s| !s.is_empty()) {
                Some(raw) => worktree::sanitize_branch(&canonical_root, raw, &slug_clean),
                None => format!("agent/{slug_clean}"),
            };
            let info = worktree::create_agent_worktree(
                &canonical_root,
                &slug_clean,
                &branch_clean,
                base_branch,
            )?;
            let wt_path =
                fs::canonicalize(&info.path).unwrap_or_else(|_| PathBuf::from(&info.path));
            let slug_final = wt_path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| slug_clean.clone());
            (wt_path, info.branch, slug_final)
        };

    // Augment the CLI prompt with natural-language agent rules, keeping the stored prompt clean.
    let rules = crate::rules::load_rules(db_path);
    let cli_prompt = build_worker_prompt(prompt, &rules);

    let plan = worker_command_plan(&agent_id, &cli_prompt, model_norm.as_deref(), &wt_dir)?;
    let override_cmd = current_worker_override();
    let (program, args) = match override_cmd {
        Some(mut cmd) if !cmd.is_empty() => {
            let program = cmd.remove(0);
            let mut args = cmd;
            args.extend(plan.args.iter().cloned());
            (program, args)
        }
        _ => (plan.program.clone(), plan.args.clone()),
    };

    let run_id = new_run_id();
    let now = now_ms();
    let worktree_str = wt_dir.to_string_lossy().to_string();

    let logs_dir = data_dir.join("agent-logs");
    fs::create_dir_all(&logs_dir)
        .map_err(|e| format!("Failed to create agent logs directory: {e}"))?;
    let log_path = logs_dir.join(format!("{run_id}.log"));
    // Create/truncate a fresh log file for this run.
    let _ = fs::write(&log_path, b"");

    let mut command = Command::new(&program);
    command
        .args(&args)
        .current_dir(&wt_dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(if plan.prompt_on_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            let error = format!("Failed to start `{program}`: {e}");
            let failed = AgentRun {
                id: run_id,
                title: title.to_string(),
                prompt: prompt.to_string(),
                agent: agent_id,
                model: model_norm,
                worktree_path: worktree_str,
                branch: branch_name,
                slug: slug_name,
                status: "failed".to_string(),
                created_at: now,
                started_at: Some(now),
                finished_at: Some(now),
                exit_code: None,
                error: Some(error),
            };
            let _ = append_agent_run(db_path, &failed);
            emit(AgentEvent::error(&failed));
            return Ok(failed);
        }
    };

    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let child = Arc::new(Mutex::new(child));
    let cancelled = Arc::new(AtomicBool::new(false));
    let live = Arc::new(LiveRun {
        pid,
        child: child.clone(),
        cancelled: cancelled.clone(),
    });
    {
        registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(run_id.clone(), live.clone());
    }

    let run = AgentRun {
        id: run_id.clone(),
        title: title.to_string(),
        prompt: prompt.to_string(),
        agent: agent_id.clone(),
        model: model_norm,
        worktree_path: worktree_str,
        branch: branch_name,
        slug: slug_name,
        status: "running".to_string(),
        created_at: now,
        started_at: Some(now),
        finished_at: None,
        exit_code: None,
        error: None,
    };
    if let Err(e) = append_agent_run(db_path, &run) {
        kill_live(&live);
        registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&run_id);
        return Err(e);
    }
    emit(AgentEvent::status(&run, "running agent"));

    let emit_thread = emit.clone();
    let db_owned = db_path.to_path_buf();
    let log_path_owned = log_path.clone();
    let run_id_thread = run_id.clone();
    let prompt_owned = cli_prompt;
    let prompt_on_stdin = plan.prompt_on_stdin;
    let agent_thread = agent_id;
    std::thread::spawn(move || {
        worker_thread(
            run_id_thread,
            db_owned,
            log_path_owned,
            child,
            stdin,
            stdout,
            stderr,
            cancelled,
            emit_thread,
            prompt_owned,
            prompt_on_stdin,
            agent_thread,
        );
    });

    Ok(run)
}

#[allow(clippy::too_many_arguments)]
fn worker_thread(
    run_id: String,
    db_path: PathBuf,
    log_path: PathBuf,
    child: Arc<Mutex<Child>>,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    stderr: Option<ChildStderr>,
    cancelled: Arc<AtomicBool>,
    emit: AgentEmit,
    prompt: String,
    prompt_on_stdin: bool,
    agent: String,
) {
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .ok();
    let log = Arc::new(Mutex::new(log_file));

    if let (Some(mut stdin), true) = (stdin, prompt_on_stdin) {
        std::thread::spawn(move || {
            let _ = stdin.write_all(prompt.as_bytes());
            let _ = stdin.write_all(b"\n");
            let _ = stdin.flush();
        });
    }

    let log_out = log.clone();
    let emit_out = emit.clone();
    let rid_out = run_id.clone();
    let agent_out = agent.clone();
    let stdout_handle = std::thread::spawn(move || -> Option<String> {
        let mut extractor = WorkerTextExtractor::new(&agent_out);
        if let Some(stdout) = stdout {
            let mut reader = BufReader::new(stdout);
            let mut buf: Vec<u8> = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(_) => break,
                }
                while matches!(buf.last(), Some(b'\n') | Some(b'\r')) {
                    buf.pop();
                }
                let line = String::from_utf8_lossy(&buf).into_owned();
                append_log_line(&log_out, &line);
                for chunk in extractor.push_line(&line) {
                    emit_worker_chunk(&emit_out, &rid_out, &chunk);
                }
            }
        }
        for chunk in extractor.finish() {
            emit_worker_chunk(&emit_out, &rid_out, &chunk);
        }
        extractor.error()
    });

    let log_err = log.clone();
    let stderr_handle = std::thread::spawn(move || -> String {
        let mut last = String::new();
        if let Some(stderr) = stderr {
            let mut reader = BufReader::new(stderr);
            let mut buf: Vec<u8> = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(_) => break,
                }
                while matches!(buf.last(), Some(b'\n') | Some(b'\r')) {
                    buf.pop();
                }
                let line = String::from_utf8_lossy(&buf).into_owned();
                append_log_line(&log_err, &line);
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    last = trimmed.to_string();
                }
            }
        }
        last
    });

    let status = loop {
        let polled = {
            let mut guard = child.lock().unwrap_or_else(|e| e.into_inner());
            guard.try_wait()
        };
        match polled {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        std::thread::sleep(Duration::from_millis(40));
    };

    let stream_error = stdout_handle.join().unwrap_or(None);
    let last_stderr = stderr_handle.join().unwrap_or_default();

    if cancelled.load(Ordering::SeqCst) {
        // stop_agent_run_core already persisted the cancelled state and emitted done.
        registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&run_id);
        return;
    }

    let finished = now_ms();
    let (status_str, exit_code, error): (String, Option<i32>, Option<String>) = match status {
        Some(st) if st.success() => ("succeeded".to_string(), st.code(), None),
        Some(st) => {
            let code = st.code();
            let err = if !last_stderr.trim().is_empty() {
                cap_plain(last_stderr.trim(), MAX_FIELD_CHARS)
            } else if let Some(se) = stream_error.filter(|s| !s.trim().is_empty()) {
                cap_plain(se.trim(), MAX_FIELD_CHARS)
            } else if let Some(c) = code {
                format!("{agent} exited with status {c}")
            } else {
                format!("{agent} process terminated by signal")
            };
            ("failed".to_string(), code, Some(err))
        }
        None => (
            "failed".to_string(),
            None,
            Some(format!("Failed while waiting for {agent} process")),
        ),
    };

    let updated = update_agent_run(&db_path, &run_id, |run| {
        if matches!(run.status.as_str(), "running" | "queued") {
            run.status = status_str;
            run.exit_code = exit_code;
            run.finished_at = Some(finished);
            run.error = error;
        }
    });
    registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&run_id);
    if let Ok(Some(final_run)) = updated {
        match final_run.status.as_str() {
            "failed" => emit(AgentEvent::error(&final_run)),
            "succeeded" => emit(AgentEvent::done(&final_run)),
            _ => {}
        }
    }
}

/// Stop a live worker run: kill its process group, mark it `"cancelled"` (finishedAt set, error
/// cleared), persist, and emit a `done` event. Unknown/finished runs are a harmless no-op.
pub fn stop_agent_run_core(
    db_path: &Path,
    run_id: &str,
    emit: AgentEmit,
) -> Result<(), String> {
    let live = {
        registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(run_id)
            .cloned()
    };
    let Some(live) = live else {
        return Ok(());
    };
    if live.cancelled.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    kill_live(&live);
    let updated = update_agent_run(db_path, run_id, |run| {
        if matches!(run.status.as_str(), "running" | "queued") {
            run.status = "cancelled".to_string();
            run.finished_at = Some(now_ms());
            run.error = None;
        }
    })?;
    if let Some(run) = updated {
        if run.status == "cancelled" {
            emit(AgentEvent::done(&run));
        }
    }
    Ok(())
}

/// Persisted worker runs for a project, sorted by `created_at` descending. Any persisted run
/// still marked `"running"`/`"queued"` that is not live in this process is reconciled to
/// `"failed"` with `"Interrupted (app restarted)"`.
pub fn list_agent_runs_core(db_path: &Path) -> Vec<AgentRun> {
    let mut runs = load_agent_runs(db_path);
    let live_ids: Vec<String> = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .keys()
        .cloned()
        .collect();
    let mut changed = false;
    let now = now_ms();
    for run in &mut runs {
        if matches!(run.status.as_str(), "running" | "queued")
            && !live_ids.iter().any(|id| id == &run.id)
        {
            run.status = "failed".to_string();
            run.error = Some("Interrupted (app restarted)".to_string());
            run.finished_at = Some(now);
            changed = true;
        }
    }
    if changed {
        let _ = save_agent_runs(db_path, &runs);
    }
    runs.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    runs
}

/// Read the tail (up to `max_chars`, default 20,000, clamped 1000..=200,000) of a run's log.
/// A missing log file returns an empty string.
pub fn get_agent_run_log_core(
    data_dir: &Path,
    run_id: &str,
    max_chars: Option<u32>,
) -> Result<String, String> {
    if run_id.is_empty()
        || run_id.contains('/')
        || run_id.contains('\\')
        || run_id.contains("..")
        || run_id.contains('\0')
    {
        return Err(format!("Invalid run id: {run_id}"));
    }
    let max_chars = max_chars.unwrap_or(20_000).clamp(1000, 200_000) as usize;
    let path = data_dir
        .join("agent-logs")
        .join(format!("{run_id}.log"));
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(String::new()),
        Err(e) => return Err(format!("Failed to read agent log: {e}")),
    };
    let text = String::from_utf8_lossy(&bytes);
    Ok(tail_chars(&text, max_chars))
}

// ---------------------------------------------------------------------------
// Manager chat
// ---------------------------------------------------------------------------

pub(crate) fn executable_on_path(binary: &str) -> bool {
    let Ok(path_var) = std::env::var("PATH") else {
        return false;
    };
    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(binary);
        let Ok(meta) = fs::metadata(&candidate) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o111 == 0 {
                continue;
            }
        }
        return true;
    }
    false
}

/// Build the manager agent prompt with compact repository context, history, project rules and
/// strict JSON output instructions. English by default; zh adds an instruction to write reply
/// text and task titles/prompts in Simplified Chinese.
pub fn build_manager_prompt(
    project_root: &Path,
    db_path: &Path,
    message: &str,
    history: &[ManagerTurn],
    language: Option<&str>,
) -> String {
    let project_name = project_root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| project_root.to_string_lossy().to_string());
    let zh = wecode_explain::brief::normalize_language(language) == "zh";

    let mut out = String::new();
    out.push_str("You are the WeCode Manager agent. You help the user plan coding work on THIS repository and can delegate self-contained tasks to worker agents. Each worker runs a local coding CLI in its own git worktree branched from the base branch.\n\n");
    out.push_str(&format!("Project root: {}\n", project_root.display()));
    out.push_str(&format!("Project name: {project_name}\n"));

    out.push_str("\n## Project context\n");
    match wecode_core::get_stats(db_path) {
        Ok(stats) => out.push_str(&format!(
            "Graph stats: {} files, {} nodes, {} edges\n",
            stats.files, stats.nodes, stats.edges
        )),
        Err(_) => out.push_str("Graph stats: (project is not indexed yet)\n"),
    }

    out.push_str("Entry points & hubs (up to 10):\n");
    match wecode_core::get_entry_points(db_path, 5) {
        Ok(payload) => {
            let mut lines: Vec<String> = Vec::new();
            for item in &payload.top_level {
                if lines.len() >= 10 {
                    break;
                }
                lines.push(format!(
                    "- top-level file `{}` (calls: {}, reaches: {})",
                    item.node.file_path, item.call_count, item.reaches
                ));
            }
            for item in &payload.tests {
                if lines.len() >= 10 {
                    break;
                }
                lines.push(format!(
                    "- test file `{}` (reaches: {})",
                    item.node.file_path, item.reaches
                ));
            }
            for hub in &payload.hubs {
                if lines.len() >= 10 {
                    break;
                }
                lines.push(format!(
                    "- hub `{}` ({}:{}, dependents: {})",
                    hub.node.name, hub.node.file_path, hub.node.start_line, hub.dependents
                ));
            }
            if lines.is_empty() {
                out.push_str("- (none detected)\n");
            } else {
                for line in lines {
                    out.push_str(&line);
                    out.push('\n');
                }
            }
        }
        Err(_) => out.push_str("- (graph not available yet)\n"),
    }

    out.push_str("\nCurrent worktrees (up to 10):\n");
    match worktree::list_worktrees(project_root) {
        Ok(list) => {
            if list.is_empty() {
                out.push_str("- (none)\n");
            } else {
                for wt in list.iter().take(10) {
                    out.push_str(&format!(
                        "- `{}` branch `{}` (dirty files: {})\n",
                        wt.relative_path, wt.branch, wt.dirty_files
                    ));
                }
            }
        }
        Err(_) => out.push_str("- (worktrees unavailable)\n"),
    }

    out.push_str("\nRecent worker runs (up to 10):\n");
    let mut runs = load_agent_runs(db_path);
    runs.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    if runs.is_empty() {
        out.push_str("- (none yet)\n");
    } else {
        for run in runs.iter().take(10) {
            out.push_str(&format!(
                "- [{}] {} (branch `{}`)\n",
                run.status, run.title, run.branch
            ));
        }
    }

    let rules = crate::rules::load_rules(db_path);
    out.push_str("\n## Project rules (everyone must follow)\n");
    let agent_block = agent_rules_block(&rules);
    if agent_block.is_empty() {
        out.push_str("- (none configured)\n");
    } else {
        out.push_str(&agent_block);
    }
    let deterministic_titles: Vec<&str> = rules
        .rules
        .iter()
        .filter(|r| r.enabled && r.kind != crate::rules::RULE_AGENT)
        .take(20)
        .map(|r| r.title.as_str())
        .collect();
    if !deterministic_titles.is_empty() {
        out.push_str("Deterministic review checks (title only):\n");
        for title in deterministic_titles {
            out.push_str(&format!("- {title}\n"));
        }
    }

    out.push_str("\nInstalled agent CLIs:\n");
    for id in ["claude", "opencode", "codex"] {
        out.push_str(&format!(
            "- {id}: {}\n",
            if executable_on_path(id) {
                "available"
            } else {
                "not installed"
            }
        ));
    }

    if zh {
        out.push_str("\n## Language\nWrite the \"reply\" text and all task titles and prompts in Simplified Chinese (简体中文). Keep JSON keys and agent ids in English.\n");
    }

    out.push_str("\n## Conversation so far\n");
    if history.is_empty() {
        out.push_str("(no previous turns)\n");
    } else {
        let start = history.len().saturating_sub(MAX_MANAGER_HISTORY_TURNS);
        for turn in &history[start..] {
            let speaker = if turn.role.trim().eq_ignore_ascii_case("user") {
                "User"
            } else {
                "Manager"
            };
            let content = cap_plain(turn.content.trim(), 4_000);
            if !content.is_empty() {
                out.push_str(&format!("{speaker}: {content}\n"));
            }
        }
    }
    out.push_str(&format!("\n## Current user message\n{}\n", message.trim()));

    out.push_str(
        "\n## How to respond\n\
         Reply with ONLY a single JSON object (no markdown fences, no commentary before or after) with exactly this shape:\n\
         {\"reply\":\"<markdown message to the user>\",\"tasks\":[{\"title\":\"<short imperative title>\",\"prompt\":\"<complete self-contained instructions for a worker agent — enough context to work without seeing this chat>\",\"slug\":\"<short-kebab-case>\",\"agent\":\"claude\"|\"opencode\"|\"codex\"}]}\n\
         - `tasks` may contain 0 to 4 independent units of work that can run in parallel in separate git worktrees; use 0 tasks for questions or small talk.\n\
         - Keep each task small and focused; never invent unrelated work. In each task's `prompt`, say what the task should change and include testing expectations.\n\
         - Worker prompts should respect the project rules above; workers automatically receive the agent-rule block, so tasks do not need to repeat it.\n\
         - `agent` is optional and must be one of the installed CLIs listed above.\n\
         - If the user asks a question, answer in `reply` with \"tasks\": []. If you suggest tasks, briefly explain the plan in `reply`.\n",
    );
    out
}

fn strip_code_fences(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        // Drop the opening fence line (e.g. ```json) and the trailing closing fence.
        let body = match rest.find('\n') {
            Some(idx) => &rest[idx + 1..],
            None => rest,
        };
        return body.trim_end().strip_suffix("```").unwrap_or(body).trim();
    }
    trimmed
}

/// Parse the manager agent's reply tolerantly: strip fences, extract first `{`..last `}`, parse
/// JSON; invalid output falls back to the raw text (capped at 20,000 chars) with no tasks.
pub fn parse_manager_reply(raw: &str) -> ManagerChatReply {
    let trimmed = raw.trim();
    let fallback_reply = cap_plain(trimmed, MAX_MANAGER_RAW_REPLY_CHARS);
    let unfenced = strip_code_fences(trimmed);
    let candidate = unfenced
        .find('{')
        .and_then(|start| unfenced.rfind('}').map(|end| (start, end)))
        .filter(|(start, end)| end > start)
        .map(|(start, end)| &unfenced[start..=end]);
    let Some(Value::Object(obj)) = candidate.and_then(|s| serde_json::from_str::<Value>(s).ok())
    else {
        return ManagerChatReply {
            reply: fallback_reply,
            tasks: Vec::new(),
        };
    };

    let reply_text = obj
        .get("reply")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let reply = if reply_text.is_empty() {
        fallback_reply
    } else {
        cap_plain(&reply_text, MAX_MANAGER_RAW_REPLY_CHARS)
    };

    let mut tasks: Vec<ManagerTask> = Vec::new();
    if let Some(items) = obj.get("tasks").and_then(Value::as_array) {
        for item in items {
            if tasks.len() >= MAX_MANAGER_TASKS {
                break;
            }
            let Some(task) = item.as_object() else {
                continue;
            };
            let title = task
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let prompt = task
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if title.is_empty() || prompt.is_empty() {
                continue;
            }
            let slug = task
                .get("slug")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let agent = task
                .get("agent")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| matches!(s.as_str(), "claude" | "opencode" | "codex"));
            tasks.push(ManagerTask {
                title,
                prompt,
                slug,
                agent,
            });
        }
    }

    ManagerChatReply { reply, tasks }
}

/// Ask the manager agent (read-only from the project root) to reply and optionally propose
/// worker tasks. Emits `status` → optional `chunk`s → `done` (or `error`) through `emit`.
#[allow(clippy::too_many_arguments)]
pub fn manager_chat_core(
    project_root: &Path,
    db_path: &Path,
    request_id: &str,
    message: &str,
    history: &[ManagerTurn],
    agent: &str,
    model: Option<&str>,
    language: Option<&str>,
    emit: ManagerEmit,
) -> Result<ManagerChatReply, String> {
    let result = manager_chat_inner(
        project_root, db_path, request_id, message, history, agent, model, language, &emit,
    );
    if let Err(err) = &result {
        emit(ManagerEvent::error(request_id, err));
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn manager_chat_inner(
    project_root: &Path,
    db_path: &Path,
    request_id: &str,
    message: &str,
    history: &[ManagerTurn],
    agent: &str,
    model: Option<&str>,
    language: Option<&str>,
    emit: &ManagerEmit,
) -> Result<ManagerChatReply, String> {
    if request_id.trim().is_empty() {
        return Err("requestId is required".to_string());
    }
    if message.trim().is_empty() {
        return Err("Message is required".to_string());
    }
    let kind = wecode_explain::agents::AgentKind::from_id(agent)
        .ok_or_else(|| format!("unknown agent `{agent}` (expected claude, opencode or codex)"))?;
    let model = normalize_worker_model(model);
    let prompt = build_manager_prompt(project_root, db_path, message, history, language);

    emit(ManagerEvent::status(request_id, "running agent"));
    let req = request_id.to_string();
    let emit_delta = emit.clone();
    let delta_cb = move |text: &str| {
        for chunk in split_chunks(text) {
            emit_delta(ManagerEvent::chunk(&req, &chunk));
        }
    };
    let out = wecode_explain::agents::run_agent(
        kind,
        project_root,
        &prompt,
        None,
        model.as_deref(),
        request_id,
        wecode_explain::agents::DEFAULT_TIMEOUT,
        &delta_cb,
    )
    .map_err(|e| format!("Manager agent failed: {e}"))?;

    let reply = parse_manager_reply(&out.text);
    emit(ManagerEvent::done(request_id, reply.clone()));
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::{ReviewRule, ReviewRules};

    #[test]
    fn worker_command_plans_for_all_clis_and_models() {
        let wt = Path::new("/tmp/wecode-wt");
        let claude = worker_command_plan("claude", "Do the task", None, wt).unwrap();
        assert_eq!(claude.program, "claude");
        assert_eq!(
            claude.args,
            vec![
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--permission-mode",
                "acceptEdits"
            ]
        );
        assert!(claude.prompt_on_stdin);
        let claude_model = worker_command_plan("claude", "p", Some(" haiku "), wt).unwrap();
        assert_eq!(&claude_model.args[claude_model.args.len() - 2..], ["--model", "haiku"]);

        let opencode = worker_command_plan("opencode", "Do it", None, wt).unwrap();
        assert_eq!(opencode.program, "opencode");
        assert_eq!(opencode.args, vec!["run", "--format", "json", "Do it"]);
        assert!(!opencode.prompt_on_stdin);
        let opencode_model =
            worker_command_plan("opencode", "Do it", Some("provider/model#high"), wt).unwrap();
        assert_eq!(
            opencode_model.args,
            vec![
                "run",
                "--format",
                "json",
                "--model",
                "provider/model#high",
                "Do it"
            ]
        );

        let codex = worker_command_plan("codex", "Fix it", None, wt).unwrap();
        assert_eq!(codex.program, "codex");
        assert_eq!(
            codex.args,
            vec![
                "exec",
                "--json",
                "--sandbox",
                "workspace-write",
                "--skip-git-repo-check",
                "-C",
                "/tmp/wecode-wt",
                "-"
            ]
        );
        assert!(codex.prompt_on_stdin);
        let codex_model = worker_command_plan("codex", "Fix it", Some("gpt-5"), wt).unwrap();
        assert_eq!(
            &codex_model.args[codex_model.args.len() - 3..],
            ["--model", "gpt-5", "-"]
        );

        // Empty / "default" / whitespace model -> no --model flag; unknown agent rejected.
        for model in [None, Some(""), Some("  "), Some("default"), Some(" DEFAULT ")] {
            for agent in ["claude", "opencode", "codex"] {
                let plan = worker_command_plan(agent, "p", model, wt).unwrap();
                assert!(
                    !plan.args.iter().any(|a| a == "--model"),
                    "{agent} {model:?}: {:?}",
                    plan.args
                );
            }
        }
        assert!(worker_command_plan("bogus", "p", None, wt).is_err());
        assert_eq!(normalize_worker_model(Some(" sonnet ")), Some("sonnet".into()));
        assert_eq!(normalize_worker_model(Some("default")), None);
    }

    #[test]
    fn claude_stream_extraction_deltas_tool_use_and_fallbacks() {
        let mut ex = WorkerTextExtractor::new("claude");
        assert!(ex
            .push_line(r#"{"type":"system","subtype":"init","session_id":"s1"}"#)
            .is_empty());
        assert_eq!(
            ex.push_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}}"#),
            vec!["Hello"]
        );
        assert_eq!(
            ex.push_line(r#"{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"Read","input":{}}}}"#),
            vec!["\n→ Read\n"]
        );
        assert_eq!(
            ex.push_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" world"}}}"#),
            vec![" world"]
        );
        // Assistant snapshot + final result are fallbacks and are skipped once deltas streamed.
        assert!(ex
            .push_line(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hello world"}]}}"#)
            .is_empty());
        assert!(ex
            .push_line(r#"{"type":"result","subtype":"success","is_error":false,"result":"Hello world"}"#)
            .is_empty());
        assert!(ex.finish().is_empty());

        // Fallback: assistant complete message emitted only at finish when no deltas.
        let mut snap = WorkerTextExtractor::new("claude");
        assert!(snap
            .push_line(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Complete answer"}]}}"#)
            .is_empty());
        assert_eq!(snap.finish(), vec!["Complete answer"]);

        // Fallback: result-only output.
        let mut res = WorkerTextExtractor::new("claude");
        assert!(res
            .push_line(r#"{"type":"result","subtype":"success","is_error":false,"result":"Only result"}"#)
            .is_empty());
        assert_eq!(res.finish(), vec!["Only result"]);

        // In-stream error.
        let mut err = WorkerTextExtractor::new("claude");
        assert!(err
            .push_line(r#"{"type":"result","subtype":"error","is_error":true,"result":"Invalid API key"}"#)
            .is_empty());
        assert_eq!(err.error().as_deref(), Some("Invalid API key"));
    }

    #[test]
    fn opencode_and_codex_stream_extraction_and_plain_text_fallback() {
        // opencode text parts emitted incrementally; error captured.
        let mut oc = WorkerTextExtractor::new("opencode");
        assert!(oc
            .push_line(r#"{"type":"step_start","timestamp":1,"sessionID":"ses_1","part":{"type":"step-start"}}"#)
            .is_empty());
        assert_eq!(
            oc.push_line(r#"{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"Part one"}}"#),
            vec!["Part one\n"]
        );
        assert_eq!(
            oc.push_line(r#"{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"Part two"}}"#),
            vec!["Part two\n"]
        );
        assert!(oc
            .push_line(r#"{"type":"error","sessionID":"ses_1","error":{"name":"APIError","data":{"message":"Rate limit exceeded"}}}"#)
            .is_empty());
        assert_eq!(oc.error().as_deref(), Some("Rate limit exceeded"));
        assert!(oc.finish().is_empty());

        // codex new JSONL item.completed agent_message + turn failure.
        let mut cx = WorkerTextExtractor::new("codex");
        assert!(cx
            .push_line(r#"{"type":"thread.started","thread_id":"t1"}"#)
            .is_empty());
        assert_eq!(
            cx.push_line(r#"{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Done"}}"#),
            vec!["Done\n"]
        );
        assert!(cx
            .push_line(r#"{"type":"turn.failed","error":{"message":"model exploded"}}"#)
            .is_empty());
        assert_eq!(cx.error().as_deref(), Some("model exploded"));
        // Legacy codex snapshot.
        let mut legacy = WorkerTextExtractor::new("codex");
        assert_eq!(
            legacy.push_line(r#"{"id":"0","msg":{"type":"agent_message","message":"Whole"}}"#),
            vec!["Whole\n"]
        );

        // Plain text output forwarded as chunk for any CLI.
        for agent in ["claude", "opencode", "codex"] {
            let mut plain = WorkerTextExtractor::new(agent);
            assert_eq!(plain.push_line("plain text line"), vec!["plain text line\n"]);
            assert!(plain.finish().is_empty());
        }
    }

    #[test]
    fn manager_reply_parser_handles_fenced_noisy_partial_and_invalid() {
        let clean = r#"{"reply":"Here is the plan.","tasks":[{"title":"Add API","prompt":"Add endpoint X and tests.","slug":"add-api","agent":"claude"},{"title":"Bad agent","prompt":"Do it","agent":"other"},{"title":"","prompt":"missing title","agent":"codex"},{"title":"","prompt":"","slug":"skip"}]}"#;
        let parsed = parse_manager_reply(clean);
        assert_eq!(parsed.reply, "Here is the plan.");
        assert_eq!(parsed.tasks.len(), 2);
        assert_eq!(parsed.tasks[0].title, "Add API");
        assert_eq!(parsed.tasks[0].prompt, "Add endpoint X and tests.");
        assert_eq!(parsed.tasks[0].slug.as_deref(), Some("add-api"));
        assert_eq!(parsed.tasks[0].agent.as_deref(), Some("claude"));
        assert_eq!(parsed.tasks[1].title, "Bad agent");
        assert_eq!(parsed.tasks[1].slug, None);
        assert_eq!(parsed.tasks[1].agent, None);

        let fenced = format!("```json\n{}\n```", clean);
        assert_eq!(parse_manager_reply(&fenced), parsed);

        let noisy = format!("Sure, here you go:\n{}\nHope that helps!", clean);
        assert_eq!(parse_manager_reply(&noisy), parsed);

        // Invalid JSON -> raw text reply, no tasks.
        let invalid = parse_manager_reply("I could not produce JSON, but here is advice.");
        assert_eq!(invalid.reply, "I could not produce JSON, but here is advice.");
        assert!(invalid.tasks.is_empty());

        // Missing reply falls back to raw text; task cap of 5 is enforced.
        let many: Vec<String> = (0..7)
            .map(|i| format!(r#"{{"title":"T{i}","prompt":"P{i}"}}"#))
            .collect();
        let raw = format!(r#"{{"tasks":[{}]}}"#, many.join(","));
        let capped = parse_manager_reply(&raw);
        assert_eq!(capped.reply, raw.trim());
        assert_eq!(capped.tasks.len(), MAX_MANAGER_TASKS);
        assert_eq!(capped.tasks[0].agent, None);

        // Very long raw text is capped.
        let huge = "x".repeat(25_000);
        let capped_raw = parse_manager_reply(&huge);
        assert_eq!(capped_raw.reply.chars().count(), MAX_MANAGER_RAW_REPLY_CHARS);
        assert!(capped_raw.tasks.is_empty());
    }

    #[test]
    fn agent_rules_block_only_includes_enabled_agent_rules_in_order() {
        let rules = ReviewRules {
            rules: vec![
                ReviewRule {
                    id: "a".into(),
                    title: "First agent rule".into(),
                    kind: "agent".into(),
                    enabled: true,
                    pattern: None,
                    paths: None,
                    prompt: Some("Always add tests.".into()),
                    builtin: None,
                },
                ReviewRule {
                    id: "p".into(),
                    title: "Pattern rule".into(),
                    kind: "no_pattern".into(),
                    enabled: true,
                    pattern: Some("console".into()),
                    paths: None,
                    prompt: None,
                    builtin: None,
                },
                ReviewRule {
                    id: "off".into(),
                    title: "Disabled agent".into(),
                    kind: "agent".into(),
                    enabled: false,
                    pattern: None,
                    paths: None,
                    prompt: Some("Do not include.".into()),
                    builtin: None,
                },
                ReviewRule {
                    id: "b".into(),
                    title: "Second agent rule".into(),
                    kind: "agent".into(),
                    enabled: true,
                    pattern: None,
                    paths: None,
                    prompt: Some("Keep functions small.".into()),
                    builtin: None,
                },
            ],
        };
        let block = agent_rules_block(&rules);
        assert_eq!(
            block,
            "## Project rules — you must follow these\n- Always add tests.\n- Keep functions small.\n"
        );
        assert!(!block.contains("Pattern rule"));
        assert!(!block.contains("Do not include"));
        let built = build_worker_prompt("Do the task.", &rules);
        assert!(built.starts_with("## Project rules — you must follow these\n"));
        assert!(built.ends_with("Do the task."));
        assert!(built.find("Always add tests.").unwrap() < built.find("Keep functions small.").unwrap());

        // No enabled agent rules -> empty block and unchanged prompt.
        let empty = ReviewRules::default();
        assert_eq!(agent_rules_block(&empty), "");
        assert_eq!(build_worker_prompt("Original prompt", &empty), "Original prompt");
    }

    #[test]
    fn event_wire_shapes_are_camel_case_with_nulls() {
        use serde_json::json;
        let chunk = AgentEvent::chunk("run_1", "hi");
        assert_eq!(
            serde_json::to_value(&chunk).unwrap(),
            json!({"runId": "run_1", "type": "chunk", "delta": "hi", "message": null, "run": null})
        );
        let status = ManagerEvent::status("req_1", "running agent");
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({"requestId": "req_1", "type": "status", "delta": null, "message": "running agent", "reply": null})
        );
        let reply = ManagerChatReply {
            reply: "Plan".into(),
            tasks: vec![ManagerTask {
                title: "T".into(),
                prompt: "P".into(),
                slug: None,
                agent: Some("claude".into()),
            }],
        };
        let done = ManagerEvent::done("req_1", reply);
        assert_eq!(
            serde_json::to_value(&done).unwrap(),
            json!({
                "requestId": "req_1",
                "type": "done",
                "delta": null,
                "message": null,
                "reply": {"reply": "Plan", "tasks": [{"title": "T", "prompt": "P", "slug": null, "agent": "claude"}]}
            })
        );
    }

    #[test]
    fn manager_prompt_contains_context_rules_history_and_language() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("my-repo");
        std::fs::create_dir_all(&root).unwrap();
        let db = tmp.path().join("proj.db");
        let rules = ReviewRules {
            rules: vec![
                ReviewRule {
                    id: "a".into(),
                    title: "Agent rule".into(),
                    kind: "agent".into(),
                    enabled: true,
                    pattern: None,
                    paths: None,
                    prompt: Some("Respect rule X.".into()),
                    builtin: None,
                },
                ReviewRule {
                    id: "p".into(),
                    title: "No console logs".into(),
                    kind: "no_pattern".into(),
                    enabled: true,
                    pattern: Some("console".into()),
                    paths: None,
                    prompt: None,
                    builtin: None,
                },
            ],
        };
        crate::rules::save_rules(&db, &rules).unwrap();
        let run = AgentRun {
            id: "run_prev".into(),
            title: "Previous work".into(),
            prompt: "secret prompt".into(),
            agent: "claude".into(),
            model: None,
            worktree_path: "/x".into(),
            branch: "agent/prev".into(),
            slug: "prev".into(),
            status: "succeeded".into(),
            created_at: 1,
            started_at: Some(1),
            finished_at: Some(2),
            exit_code: Some(0),
            error: None,
        };
        append_agent_run(&db, &run).unwrap();
        let history: Vec<ManagerTurn> = (0..10)
            .map(|i| ManagerTurn {
                role: if i % 2 == 0 { "user" } else { "manager" }.to_string(),
                content: format!("turn-{i}"),
            })
            .collect();
        let en = build_manager_prompt(&root, &db, "Implement feature Y", &history, None);
        for needle in [
            "You are the WeCode Manager agent. You help the user plan coding work on THIS repository and can delegate self-contained tasks to worker agents. Each worker runs a local coding CLI in its own git worktree branched from the base branch.",
            "Project name: my-repo",
            "Graph stats: (project is not indexed yet)",
            "Recent worker runs (up to 10):",
            "- [succeeded] Previous work (branch `agent/prev`)",
            "## Project rules (everyone must follow)",
            "- Respect rule X.",
            "Deterministic review checks (title only):",
            "- No console logs",
            "Installed agent CLIs:",
            "- claude: ",
            "- opencode: ",
            "- codex: ",
            "User: turn-2",
            "Manager: turn-3",
            "Manager: turn-9",
            "## Current user message\nImplement feature Y",
            "Reply with ONLY a single JSON object (no markdown fences",
            "\"tasks\"",
            "0 to 4 independent units",
            "workers automatically receive the agent-rule block",
        ] {
            assert!(en.contains(needle), "manager prompt missing {needle:?}:\n{en}");
        }
        assert!(
            !en.contains("turn-0") && !en.contains("turn-1"),
            "older than last 8 turns omitted: {en}"
        );
        assert!(
            !en.contains("secret prompt"),
            "run prompts must not leak into manager context: {en}"
        );
        assert!(!en.contains("Simplified Chinese"));

        let zh = build_manager_prompt(&root, &db, "实现功能 Y", &[], Some("zh-CN"));
        assert!(zh.contains("Simplified Chinese (简体中文)"));
        assert!(zh.contains(
            "Write the \"reply\" text and all task titles and prompts in Simplified Chinese"
        ));
        assert!(zh.contains("实现功能 Y"));
    }
}
