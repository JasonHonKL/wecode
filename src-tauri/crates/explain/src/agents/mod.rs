//! Local coding-agent CLI adapters (claude, codex, opencode) + headless streaming runner.
//!
//! All CLI-specific differences (flags, prompt delivery, JSONL event shapes) live in the
//! per-CLI modules; the runner only spawns processes (never a shell), streams parsed output to
//! the caller, tracks the child in a global registry so `cancel_request` can kill it, and
//! enforces an overall timeout.

pub mod claude;
pub mod codex;
pub mod opencode;

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::model::AgentInfo;
use crate::util::truncate_chars;

/// Overall per-run timeout for real agent invocations.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(180);
const VERSION_TIMEOUT: Duration = Duration::from_secs(3);
const STDERR_TAIL_BYTES: usize = 8 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(20);

/// Result of parsing a single stdout line from an agent CLI.
#[derive(Debug, Clone, Default)]
pub struct ParsedLine {
    /// Session / thread / conversation id reported by the CLI.
    pub session_id: Option<String>,
    /// Incremental text delta to stream immediately.
    pub delta: Option<String>,
    /// Complete assistant message text (used only if no incremental deltas were streamed).
    pub snapshot: Option<String>,
    /// Last-resort complete result text.
    pub final_result: Option<String>,
    /// Error reported inside the event stream.
    pub error: Option<String>,
}

impl ParsedLine {
    /// Treat a non-JSON line as raw plain-text output.
    pub fn raw_line(line: &str) -> Self {
        if line.trim().is_empty() {
            return ParsedLine::default();
        }
        ParsedLine {
            delta: Some(format!("{line}\n")),
            ..ParsedLine::default()
        }
    }
}

/// Extract a human-readable message from an error-ish JSON value.
pub(crate) fn value_message(v: &Value) -> String {
    match v {
        Value::String(s) => s.trim().to_string(),
        Value::Null => String::new(),
        Value::Object(map) => {
            if let Some(m) = map.get("message") {
                let s = value_message(m);
                if !s.is_empty() {
                    return s;
                }
            }
            serde_json::to_string(v).unwrap_or_default()
        }
        other => other.to_string(),
    }
}

// ---------------------------------------------------------------------------
// Agent kinds / adapters
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AgentKind {
    Claude,
    Codex,
    Opencode,
}

impl AgentKind {
    pub const ALL: [AgentKind; 3] = [AgentKind::Claude, AgentKind::Codex, AgentKind::Opencode];

    pub fn id(self) -> &'static str {
        match self {
            AgentKind::Claude => "claude",
            AgentKind::Codex => "codex",
            AgentKind::Opencode => "opencode",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            AgentKind::Claude => "Claude Code",
            AgentKind::Codex => "Codex",
            AgentKind::Opencode => "opencode",
        }
    }

    pub fn binary(self) -> &'static str {
        self.id()
    }

    pub fn from_id(id: &str) -> Option<Self> {
        match id.trim().to_ascii_lowercase().as_str() {
            "claude" | "claude-code" | "claude_code" => Some(AgentKind::Claude),
            "codex" => Some(AgentKind::Codex),
            "opencode" | "open-code" => Some(AgentKind::Opencode),
            _ => None,
        }
    }

    /// Whether the adapter can continue a previous conversation by session id.
    pub fn supports_resume(self) -> bool {
        true
    }

    /// CLI arguments for a run, plus whether the prompt must be written to stdin
    /// (`false` means the prompt is already the last argument).
    pub fn build_args(
        self,
        root: &Path,
        prompt: &str,
        session_id: Option<&str>,
        model: Option<&str>,
    ) -> (Vec<String>, bool) {
        match self {
            AgentKind::Claude => (claude::build_args(session_id, model), true),
            AgentKind::Codex => (codex::build_args(root, session_id, model), true),
            AgentKind::Opencode => (opencode::build_args(prompt, session_id, model), false),
        }
    }

    pub fn parse_line(self, line: &str) -> ParsedLine {
        match self {
            AgentKind::Claude => claude::parse_line(line),
            AgentKind::Codex => codex::parse_line(line),
            AgentKind::Opencode => opencode::parse_line(line),
        }
    }
}

// ---------------------------------------------------------------------------
// Child registry / cancellation
// ---------------------------------------------------------------------------

struct ChildHandle {
    pid: u32,
    child: Mutex<Child>,
    cancelled: AtomicBool,
}

fn registry() -> &'static Mutex<HashMap<String, Arc<ChildHandle>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<ChildHandle>>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

struct UnregisterGuard {
    request_id: String,
    handle: Arc<ChildHandle>,
}

impl Drop for UnregisterGuard {
    fn drop(&mut self) {
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(&self.request_id) {
            if Arc::ptr_eq(existing, &self.handle) {
                map.remove(&self.request_id);
            }
        }
    }
}

fn kill_handle(handle: &ChildHandle) {
    #[cfg(unix)]
    {
        let pid = handle.pid as i32;
        if pid > 0 {
            // The child is spawned in its own process group (`process_group(0)`), so a negative
            // pid kills the CLI and any helpers it spawned.
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let mut child = handle.child.lock().unwrap_or_else(|e| e.into_inner());
    let _ = child.kill();
}

/// Best-effort kill of the running child registered for `request_id`. Safe to call from any
/// thread; a no-op when nothing is running under that id.
pub fn cancel_request(request_id: &str) {
    let handle = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(request_id)
        .cloned();
    if let Some(handle) = handle {
        handle.cancelled.store(true, Ordering::SeqCst);
        kill_handle(&handle);
    }
}

/// True while a child for `request_id` is registered (used by tests / diagnostics).
pub fn is_running(request_id: &str) -> bool {
    registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(request_id)
}

// ---------------------------------------------------------------------------
// Test hook: fake agent command override
// ---------------------------------------------------------------------------

fn command_override() -> &'static Mutex<Option<Vec<String>>> {
    static OVERRIDE: OnceLock<Mutex<Option<Vec<String>>>> = OnceLock::new();
    OVERRIDE.get_or_init(|| Mutex::new(None))
}

/// Test hook: run `cmd` (program + optional leading args) instead of the real agent CLI,
/// appending the adapter's own arguments. `None` restores normal behaviour.
///
/// The `WECODE_FAKE_AGENT_CMD` environment variable is also honoured (whitespace-separated
/// program + optional args) when no override is set.
#[doc(hidden)]
pub fn set_command_override(cmd: Option<Vec<String>>) {
    *command_override().lock().unwrap_or_else(|e| e.into_inner()) = cmd;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentErrorKind {
    Spawn,
    Exit,
    AgentError,
    EmptyOutput,
    Timeout,
    Cancelled,
}

#[derive(Debug, Clone)]
pub struct AgentError {
    pub kind: AgentErrorKind,
    pub message: String,
}

impl AgentError {
    fn new(kind: AgentErrorKind, message: impl Into<String>) -> Self {
        AgentError {
            kind,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AgentError {}

#[derive(Debug, Clone)]
pub struct RunOutput {
    pub text: String,
    pub session_id: Option<String>,
    pub stderr_tail: String,
}

#[derive(Default)]
struct Accumulated {
    streamed: String,
    fallback: String,
    final_result: Option<String>,
    session_id: Option<String>,
    error: Option<String>,
}

fn read_tail(mut reader: impl Read, max_bytes: usize) -> String {
    let mut buf = [0u8; 4096];
    let mut tail: Vec<u8> = Vec::new();
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                tail.extend_from_slice(&buf[..n]);
                if tail.len() > max_bytes * 2 {
                    let cut = tail.len() - max_bytes;
                    tail.drain(..cut);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    if tail.len() > max_bytes {
        let cut = tail.len() - max_bytes;
        tail.drain(..cut);
    }
    String::from_utf8_lossy(&tail).trim().to_string()
}

fn read_head(mut reader: impl Read, max_bytes: usize) -> String {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() >= max_bytes {
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    buf.truncate(max_bytes);
    String::from_utf8_lossy(&buf).into_owned()
}

fn tail_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_string();
    }
    let skip = count - max_chars;
    format!("…{}", s.chars().skip(skip).collect::<String>())
}

fn summarize_stderr(tail: &str) -> String {
    let joined = tail
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" | ");
    tail_chars(&joined, 600)
}

/// Spawn the agent CLI in `root`, stream text chunks to `on_delta`, and return the full text and
/// captured session id. Returns a typed `AgentError` on spawn failure, timeout, cancellation,
/// non-zero exit, in-stream error, or empty output.
pub fn run_agent(
    agent: AgentKind,
    root: &Path,
    prompt: &str,
    session_id: Option<&str>,
    model: Option<&str>,
    request_id: &str,
    timeout: Duration,
    on_delta: &(dyn Fn(&str) + Send + Sync),
) -> Result<RunOutput, AgentError> {
    // Resolve the executable: test override > WECODE_FAKE_AGENT_CMD > real CLI on PATH.
    let override_cmd = {
        command_override()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    .or_else(|| {
        std::env::var("WECODE_FAKE_AGENT_CMD")
            .ok()
            .map(|s| s.split_whitespace().map(|p| p.to_string()).collect::<Vec<_>>())
            .filter(|v| !v.is_empty())
    });
    let (program, mut args) = match override_cmd {
        Some(mut cmd) => {
            let program = cmd.remove(0);
            (program, cmd)
        }
        None => (agent.binary().to_string(), Vec::new()),
    };
    let (agent_args, prompt_via_stdin) = agent.build_args(root, prompt, session_id, model);
    args.extend(agent_args);

    if !root.is_dir() {
        return Err(AgentError::new(
            AgentErrorKind::Spawn,
            format!("project root `{}` is not a directory", root.display()),
        ));
    }

    let mut command = Command::new(&program);
    command.args(&args).current_dir(root);
    command.stdin(if prompt_via_stdin {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|e| {
        AgentError::new(
            AgentErrorKind::Spawn,
            format!("failed to start `{program}`: {e}"),
        )
    })?;
    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let handle = Arc::new(ChildHandle {
        pid,
        child: Mutex::new(child),
        cancelled: AtomicBool::new(false),
    });

    // Register before starting any reader so cancel_request can always find the child.
    {
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(old) = map.insert(request_id.to_string(), handle.clone()) {
            old.cancelled.store(true, Ordering::SeqCst);
            kill_handle(&old);
        }
    }
    let _unregister = UnregisterGuard {
        request_id: request_id.to_string(),
        handle: handle.clone(),
    };

    // Feed the prompt on stdin from a helper thread (never blocks the reader on large prompts).
    if let Some(mut stdin) = stdin {
        let data = prompt.to_string();
        std::thread::spawn(move || {
            let _ = stdin.write_all(data.as_bytes());
            let _ = stdin.write_all(b"\n");
            let _ = stdin.flush();
        });
    }

    // Scoped threads let the stdout reader borrow `on_delta` while stderr is drained on its own
    // thread (avoiding pipe deadlocks). Both joins happen inside the scope, after the child exits.
    let (acc, stderr_tail, timed_out, wait_error, status) = std::thread::scope(|scope| {
        // Stderr reader.
        let stderr_thread = scope.spawn(move || -> String {
            match stderr {
                Some(stderr) => read_tail(stderr, STDERR_TAIL_BYTES),
                None => String::new(),
            }
        });

        // Stdout is parsed line-by-line; deltas are forwarded immediately.
        let stdout_thread = scope.spawn(move || -> Accumulated {
            let mut acc = Accumulated::default();
            let Some(stdout) = stdout else {
                return acc;
            };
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
                let parsed = agent.parse_line(&line);
                if let Some(sid) = parsed.session_id {
                    if !sid.is_empty() {
                        acc.session_id = Some(sid);
                    }
                }
                if let Some(delta) = parsed.delta {
                    if !delta.is_empty() {
                        acc.streamed.push_str(&delta);
                        on_delta(&delta);
                    }
                }
                if let Some(snapshot) = parsed.snapshot {
                    if !snapshot.trim().is_empty() {
                        if !acc.fallback.is_empty() {
                            acc.fallback.push_str("\n\n");
                        }
                        acc.fallback.push_str(snapshot.trim_end());
                    }
                }
                if let Some(final_text) = parsed.final_result {
                    if !final_text.trim().is_empty() {
                        acc.final_result = Some(final_text);
                    }
                }
                if let Some(err) = parsed.error {
                    if acc.error.is_none() && !err.trim().is_empty() {
                        acc.error = Some(err);
                    }
                }
            }
            acc
        });

        // Wait for the child, enforcing the overall timeout.
        let started = Instant::now();
        let mut timed_out = false;
        let mut wait_error: Option<String> = None;
        let status = loop {
            let polled = handle
                .child
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .try_wait();
            match polled {
                Ok(Some(status)) => break Some(status),
                Ok(None) => {}
                Err(e) => {
                    wait_error = Some(e.to_string());
                    break None;
                }
            }
            if started.elapsed() >= timeout {
                timed_out = true;
                kill_handle(&handle);
                let _ = handle
                    .child
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .wait();
                break None;
            }
            std::thread::sleep(POLL_INTERVAL);
        };

        // With the child gone (and its process group killed on cancel/timeout) the pipes close
        // and both reader threads finish promptly.
        let acc = stdout_thread.join().unwrap_or_default();
        let stderr_tail = stderr_thread.join().unwrap_or_default();
        (acc, stderr_tail, timed_out, wait_error, status)
    });
    let cancelled = handle.cancelled.load(Ordering::SeqCst);

    if cancelled {
        return Err(AgentError::new(AgentErrorKind::Cancelled, "request cancelled"));
    }
    if timed_out {
        return Err(AgentError::new(
            AgentErrorKind::Timeout,
            format!(
                "{} timed out after {}s",
                agent.display_name(),
                timeout.as_secs()
            ),
        ));
    }
    if let Some(e) = wait_error {
        return Err(AgentError::new(
            AgentErrorKind::Exit,
            format!("failed while waiting for {}: {e}", agent.display_name()),
        ));
    }
    let stderr_summary = summarize_stderr(&stderr_tail);
    if let Some(err) = acc.error {
        let msg = if stderr_summary.is_empty() {
            err
        } else {
            format!("{err} ({stderr_summary})")
        };
        return Err(AgentError::new(
            AgentErrorKind::AgentError,
            format!("{} reported an error: {msg}", agent.display_name()),
        ));
    }
    if let Some(status) = status {
        if !status.success() {
            let code = status
                .code()
                .map(|c| c.to_string())
                .unwrap_or_else(|| "terminated by signal".to_string());
            let detail = if stderr_summary.is_empty() {
                format!("exit status {code}")
            } else {
                format!("exit status {code}: {stderr_summary}")
            };
            return Err(AgentError::new(
                AgentErrorKind::Exit,
                format!("{} failed ({detail})", agent.display_name()),
            ));
        }
    }

    // Pick the final text: streamed deltas win; otherwise complete-message snapshots; otherwise
    // the last complete result. If nothing streamed incrementally, emit the chosen text as one
    // chunk so listeners still see a chunk before done.
    let (text, streamed_incrementally) = if !acc.streamed.trim().is_empty() {
        (acc.streamed.trim_end().to_string(), true)
    } else if !acc.fallback.trim().is_empty() {
        (acc.fallback.trim().to_string(), false)
    } else if let Some(final_text) = acc.final_result.filter(|f| !f.trim().is_empty()) {
        (final_text.trim().to_string(), false)
    } else {
        (String::new(), true)
    };
    if text.is_empty() {
        let detail = if stderr_summary.is_empty() {
            String::new()
        } else {
            format!(": {stderr_summary}")
        };
        return Err(AgentError::new(
            AgentErrorKind::EmptyOutput,
            format!("{} returned no output{detail}", agent.display_name()),
        ));
    }
    if !streamed_incrementally {
        on_delta(&text);
    }
    Ok(RunOutput {
        text,
        session_id: acc.session_id,
        stderr_tail,
    })
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn find_executable_in(binary: &str, path_var: &OsStr) -> Option<PathBuf> {
    for dir in std::env::split_paths(path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(binary);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    find_executable_in(binary, &path_var)
}

/// Run `<cli> --version` with a short timeout and return the first non-empty output line.
fn probe_version(path: &Path) -> Option<String> {
    let mut cmd = Command::new(path);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().ok()?;
    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_thread = std::thread::spawn(move || {
        stdout
            .map(|s| read_head(s, 4096))
            .unwrap_or_default()
    });
    let err_thread = std::thread::spawn(move || {
        stderr
            .map(|s| read_head(s, 4096))
            .unwrap_or_default()
    });
    let started = Instant::now();
    let mut status = None;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                status = Some(st);
                break;
            }
            Ok(None) => {}
            Err(_) => break,
        }
        if started.elapsed() >= VERSION_TIMEOUT {
            #[cfg(unix)]
            {
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
            let _ = child.kill();
            let _ = child.wait();
            break;
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    if status.is_none() {
        // Timed out or errored while polling: make sure the child is gone before joining readers.
        let _ = child.kill();
        let _ = child.wait();
    }
    let stdout_text = out_thread.join().unwrap_or_default();
    let stderr_text = err_thread.join().unwrap_or_default();
    if !status.map(|s| s.success()).unwrap_or(false) {
        return None;
    }
    let first = stdout_text
        .lines()
        .chain(stderr_text.lines())
        .map(str::trim)
        .find(|l| !l.is_empty())?;
    Some(truncate_chars(first, 120))
}

/// Detect the three supported agent CLIs on PATH, always in the order claude, codex, opencode.
/// `installed` reflects whether the binary was found on PATH; `version` is filled from
/// `<cli> --version` when that probe succeeds within 3 seconds.
pub fn detect_agents() -> Vec<AgentInfo> {
    AgentKind::ALL
        .iter()
        .map(|kind| match find_in_path(kind.binary()) {
            Some(path) => {
                let version = probe_version(&path);
                AgentInfo {
                    id: kind.id().to_string(),
                    name: kind.display_name().to_string(),
                    installed: true,
                    version,
                    path: Some(path.to_string_lossy().into_owned()),
                }
            }
            None => AgentInfo {
                id: kind.id().to_string(),
                name: kind.display_name().to_string(),
                installed: false,
                version: None,
                path: None,
            },
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Model listing
// ---------------------------------------------------------------------------

const MODELS_TIMEOUT: Duration = Duration::from_secs(6);
const MODELS_MAX_LINES: usize = 600;
const MODELS_MAX_BYTES: u64 = 512 * 1024;

/// Parse the stdout of `opencode models`: trim each line, skip blanks, dedupe preserving order,
/// and cap at 600 entries.
pub fn parse_models_output(output: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            models.push(trimmed.to_string());
            if models.len() >= MODELS_MAX_LINES {
                break;
            }
        }
    }
    models
}

fn opencode_models() -> Vec<String> {
    let mut cmd = Command::new("opencode");
    cmd.arg("models")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(_) => return Vec::new(),
    };
    let pid = child.id();
    let stdout = child.stdout.take();
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(stdout) = stdout {
            let mut limited = stdout.take(MODELS_MAX_BYTES);
            let _ = limited.read_to_end(&mut buf);
        }
        buf
    });
    let started = Instant::now();
    let mut status = None;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                status = Some(st);
                break;
            }
            Ok(None) => {}
            Err(_) => break,
        }
        if started.elapsed() >= MODELS_TIMEOUT {
            #[cfg(unix)]
            {
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
            let _ = child.kill();
            let _ = child.wait();
            break;
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    if status.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let bytes = reader.join().unwrap_or_default();
    if !status.map(|s| s.success()).unwrap_or(false) {
        return Vec::new();
    }
    parse_models_output(&String::from_utf8_lossy(&bytes))
}

/// Model ids/suggestions for an agent: opencode queries the real CLI (`opencode models`),
/// claude/codex return common aliases/models. Unknown agent ids yield an empty list.
pub fn list_agent_models(agent_id: &str) -> Vec<String> {
    match AgentKind::from_id(agent_id) {
        Some(AgentKind::Opencode) => opencode_models(),
        Some(AgentKind::Claude) => ["sonnet", "opus", "haiku"]
            .into_iter()
            .map(str::to_string)
            .collect(),
        Some(AgentKind::Codex) => ["gpt-5-codex", "gpt-5", "o3"]
            .into_iter()
            .map(str::to_string)
            .collect(),
        None => Vec::new(),
    }
}

/// Normalize a user-supplied model override: trim whitespace and treat empty values and the
/// literal `"default"` as "use the CLI default" (`None`).
pub(crate) fn effective_model(model: Option<&str>) -> Option<&str> {
    let trimmed = model?.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
        None
    } else {
        Some(trimmed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    struct OverrideReset;
    impl Drop for OverrideReset {
        fn drop(&mut self) {
            set_command_override(None);
        }
    }

    fn write_script(dir: &Path, body: &str) -> Vec<String> {
        let path = dir.join(format!("fake_{}.sh", crate::util::new_id("s")));
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&path, perms).unwrap();
        }
        vec![path.to_string_lossy().into_owned()]
    }

    fn run_fake(
        agent: AgentKind,
        dir: &Path,
        body: &str,
        prompt: &str,
        session: Option<&str>,
        timeout: Duration,
        request_id: &str,
    ) -> (Result<RunOutput, AgentError>, Vec<String>) {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _reset = OverrideReset;
        set_command_override(Some(write_script(dir, body)));
        let chunks: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = chunks.clone();
        let res = run_agent(agent, dir, prompt, session, None, request_id, timeout, &move |d: &str| {
            sink.lock().unwrap().push(d.to_string());
        });
        let chunks = chunks.lock().unwrap().clone();
        (res, chunks)
    }

    #[test]
    fn adapter_args_match_verified_cli_flags() {
        let root = Path::new("/tmp/project root");

        let (args, stdin) = AgentKind::Claude.build_args(root, "PROMPT", None, None);
        assert!(stdin);
        assert_eq!(
            args,
            vec!["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]
        );
        let (args, stdin) = AgentKind::Claude.build_args(root, "PROMPT", Some("sess-1"), None);
        assert!(stdin);
        assert_eq!(
            args,
            vec![
                "-p",
                "--resume",
                "sess-1",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages"
            ]
        );
        // Read-only: no permission-bypass flags.
        assert!(!args.iter().any(|a| a.contains("dangerously") || a.contains("bypass")));

        let (args, stdin) = AgentKind::Codex.build_args(root, "PROMPT", None, None);
        assert!(stdin);
        assert_eq!(
            args,
            vec![
                "exec",
                "--json",
                "--skip-git-repo-check",
                "--sandbox",
                "read-only",
                "-C",
                "/tmp/project root",
                "-"
            ]
        );
        let (args, stdin) = AgentKind::Codex.build_args(root, "PROMPT", Some("thread-9"), None);
        assert!(stdin);
        assert_eq!(
            args,
            vec![
                "exec",
                "--json",
                "--skip-git-repo-check",
                "--sandbox",
                "read-only",
                "-C",
                "/tmp/project root",
                "resume",
                "thread-9",
                "-"
            ]
        );

        let (args, stdin) = AgentKind::Opencode.build_args(root, "PROMPT", None, None);
        assert!(!stdin);
        assert_eq!(args, vec!["run", "--format", "json", "PROMPT"]);
        let (args, stdin) = AgentKind::Opencode.build_args(root, "PROMPT", Some("ses_1"), None);
        assert!(!stdin);
        assert_eq!(args, vec!["run", "--format", "json", "--session", "ses_1", "PROMPT"]);
    }

    #[test]
    fn model_flag_for_all_adapters() {
        let root = Path::new("/tmp/project root");

        // --- claude ---
        let (args, _) = AgentKind::Claude.build_args(root, "P", None, Some("  sonnet  "));
        assert_eq!(
            args,
            vec![
                "-p",
                "--model",
                "sonnet",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages"
            ]
        );
        let (args, _) = AgentKind::Claude.build_args(root, "P", Some("sess-1"), Some("opus"));
        assert_eq!(
            args,
            vec![
                "-p",
                "--resume",
                "sess-1",
                "--model",
                "opus",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages"
            ]
        );

        // --- opencode ---
        let (args, _) = AgentKind::Opencode.build_args(root, "P", None, Some(" provider/model#high "));
        assert_eq!(args, vec!["run", "--format", "json", "--model", "provider/model#high", "P"]);
        let (args, _) =
            AgentKind::Opencode.build_args(root, "P", Some("ses_1"), Some("provider/model"));
        assert_eq!(
            args,
            vec![
                "run",
                "--format",
                "json",
                "--session",
                "ses_1",
                "--model",
                "provider/model",
                "P"
            ]
        );

        // --- codex ---
        let (args, _) = AgentKind::Codex.build_args(root, "P", None, Some("gpt-5"));
        assert_eq!(
            args,
            vec![
                "exec",
                "--json",
                "--skip-git-repo-check",
                "--sandbox",
                "read-only",
                "-C",
                "/tmp/project root",
                "--model",
                "gpt-5",
                "-"
            ]
        );
        let (args, _) = AgentKind::Codex.build_args(root, "P", Some("thread-9"), Some("o3"));
        assert_eq!(
            args,
            vec![
                "exec",
                "--json",
                "--skip-git-repo-check",
                "--sandbox",
                "read-only",
                "-C",
                "/tmp/project root",
                "--model",
                "o3",
                "resume",
                "thread-9",
                "-"
            ]
        );

        // None / empty / whitespace / "default" -> no `--model` flag for any adapter.
        for kind in AgentKind::ALL {
            for model in [None, Some(""), Some("   "), Some("default"), Some(" DEFAULT ")] {
                let (args, _) = kind.build_args(root, "P", Some("sid"), model);
                assert!(
                    !args.iter().any(|a| a == "--model"),
                    "{kind:?} should omit --model for {model:?}: {args:?}"
                );
            }
        }
    }

    #[test]
    fn parse_models_output_trims_dedupes_and_caps() {
        let parsed = parse_models_output(
            "  deepseek/deepseek-flash  \n\n   \nnvidia/llama\n deepseek/deepseek-flash\nanthropic/claude-sonnet\r\n",
        );
        assert_eq!(
            parsed,
            vec![
                "deepseek/deepseek-flash",
                "nvidia/llama",
                "anthropic/claude-sonnet"
            ]
        );
        assert!(parse_models_output("").is_empty());
        assert!(parse_models_output("  \n\t\n").is_empty());

        let mut big = String::new();
        for i in 0..700 {
            big.push_str(&format!("m/{i}\n"));
        }
        let capped = parse_models_output(&big);
        assert_eq!(capped.len(), 600);
        assert_eq!(capped.first().map(String::as_str), Some("m/0"));
        assert_eq!(capped.last().map(String::as_str), Some("m/599"));
    }

    #[test]
    fn list_agent_models_static_and_unknown() {
        assert_eq!(
            list_agent_models("claude"),
            vec!["sonnet", "opus", "haiku"]
        );
        assert_eq!(
            list_agent_models("codex"),
            vec!["gpt-5-codex", "gpt-5", "o3"]
        );
        assert!(list_agent_models("nope").is_empty());
        assert!(list_agent_models("").is_empty());
    }

    #[test]
    fn claude_stream_json_deltas_are_streamed_and_not_doubled() {
        let tmp = tempfile::tempdir().unwrap();
        let body = r#"
cat >/dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-abc","tools":["Read"]}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":" world"}}}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Hello world"}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"Hello world","session_id":"sess-abc"}'
"#;
        let (res, chunks) = run_fake(AgentKind::Claude, tmp.path(), body, "the prompt", None, Duration::from_secs(10), "req-claude-1");
        let out = res.expect("claude fake should succeed");
        assert_eq!(out.text, "Hello world");
        assert_eq!(out.session_id.as_deref(), Some("sess-abc"));
        assert_eq!(chunks, vec!["Hello", " world"]);
    }

    #[test]
    fn claude_complete_messages_without_deltas_are_emitted_as_one_chunk() {
        let tmp = tempfile::tempdir().unwrap();
        let body = r#"
cat >/dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-2"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Complete answer"}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"Complete answer","session_id":"sess-2"}'
"#;
        let (res, chunks) = run_fake(AgentKind::Claude, tmp.path(), body, "p", None, Duration::from_secs(10), "req-claude-2");
        let out = res.unwrap();
        assert_eq!(out.text, "Complete answer");
        assert_eq!(chunks, vec!["Complete answer"]);
    }

    #[test]
    fn claude_result_only_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let body = r#"
cat >/dev/null
echo '{"type":"result","subtype":"success","result":"Only result text"}'
"#;
        let (res, chunks) = run_fake(AgentKind::Claude, tmp.path(), body, "p", None, Duration::from_secs(10), "req-claude-3");
        let out = res.unwrap();
        assert_eq!(out.text, "Only result text");
        assert_eq!(chunks, vec!["Only result text"]);
    }

    #[test]
    fn codex_json_events_prompt_on_stdin_and_session_capture() {
        let tmp = tempfile::tempdir().unwrap();
        let captured = tmp.path().join("stdin.txt");
        let body = format!(
            r#"
input=$(cat)
printf '%s' "$input" > '{}'
printf '%s\n' '{{"type":"thread.started","thread_id":"thread-1"}}'
printf '%s\n' '{{"type":"turn.started"}}'
printf '%s\n' '{{"type":"item.completed","item":{{"id":"item_1","type":"reasoning","text":"thinking"}}}}'
printf '%s\n' '{{"type":"item.completed","item":{{"id":"item_2","type":"agent_message","text":"{{\"purpose\":\"does x\"}}"}}}}'
printf '%s\n' '{{"type":"turn.completed","usage":{{"input_tokens":1}}}}'
"#,
            captured.display()
        );
        let prompt = "Explain add(); includes 'quotes' and $dollars";
        let (res, chunks) = run_fake(AgentKind::Codex, tmp.path(), &body, prompt, None, Duration::from_secs(10), "req-codex-1");
        let out = res.unwrap();
        assert_eq!(out.text, r#"{"purpose":"does x"}"#);
        assert_eq!(out.session_id.as_deref(), Some("thread-1"));
        assert_eq!(chunks, vec![r#"{"purpose":"does x"}"#]);
        // Prompt is delivered verbatim on stdin (no shell interpolation).
        let got = std::fs::read_to_string(&captured).unwrap();
        assert_eq!(got.trim_end_matches('\n'), prompt);
    }

    #[test]
    fn opencode_json_events_and_plain_text_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let json_body = r#"
printf '%s\n' '{"type":"step_start","timestamp":1,"sessionID":"ses_42","part":{"type":"step-start"}}'
printf '%s\n' '{"type":"tool_use","sessionID":"ses_42","part":{"type":"tool","tool":"read"}}'
printf '%s\n' '{"type":"text","sessionID":"ses_42","part":{"id":"p1","type":"text","text":"Answer part 1"}}'
printf '%s\n' '{"type":"text","sessionID":"ses_42","part":{"id":"p2","type":"text","text":"Answer part 2"}}'
printf '%s\n' '{"type":"step_finish","sessionID":"ses_42","part":{"type":"step-finish","reason":"stop"}}'
"#;
        let (res, chunks) = run_fake(AgentKind::Opencode, tmp.path(), json_body, "question", None, Duration::from_secs(10), "req-oc-1");
        let out = res.unwrap();
        assert_eq!(out.text, "Answer part 1\n\nAnswer part 2");
        assert_eq!(out.session_id.as_deref(), Some("ses_42"));
        assert_eq!(chunks, vec!["Answer part 1\n\nAnswer part 2"]);

        let plain_body = "printf 'just plain text\\nsecond line\\n'";
        let (res, chunks) = run_fake(AgentKind::Opencode, tmp.path(), plain_body, "question", None, Duration::from_secs(10), "req-oc-2");
        let out = res.unwrap();
        assert_eq!(out.text, "just plain text\nsecond line");
        assert_eq!(chunks, vec!["just plain text\n", "second line\n"]);
    }

    #[test]
    fn nonzero_exit_reports_stderr_tail() {
        let tmp = tempfile::tempdir().unwrap();
        let body = "cat >/dev/null\necho 'boom: model unavailable' >&2\nexit 3";
        let (res, _chunks) = run_fake(AgentKind::Claude, tmp.path(), body, "p", None, Duration::from_secs(10), "req-fail-1");
        let err = res.unwrap_err();
        assert_eq!(err.kind, AgentErrorKind::Exit);
        assert!(err.message.contains("exit status 3"), "{}", err.message);
        assert!(err.message.contains("boom: model unavailable"), "{}", err.message);
        assert!(!is_running("req-fail-1"));
    }

    #[test]
    fn in_stream_error_event_is_reported() {
        let tmp = tempfile::tempdir().unwrap();
        let body = r#"
cat >/dev/null
echo '{"type":"result","subtype":"success","is_error":true,"result":"Invalid API key"}'
"#;
        let (res, _chunks) = run_fake(AgentKind::Claude, tmp.path(), body, "p", None, Duration::from_secs(10), "req-fail-2");
        let err = res.unwrap_err();
        assert_eq!(err.kind, AgentErrorKind::AgentError);
        assert!(err.message.contains("Invalid API key"), "{}", err.message);

        let oc_body = r#"
printf '%s\n' '{"type":"step_start","sessionID":"ses_x"}'
printf '%s\n' '{"type":"error","sessionID":"ses_x","error":{"name":"APIError","data":{"message":"Rate limit exceeded"}}}'
"#;
        let (res, _chunks) = run_fake(AgentKind::Opencode, tmp.path(), oc_body, "p", None, Duration::from_secs(10), "req-fail-3");
        let err = res.unwrap_err();
        assert_eq!(err.kind, AgentErrorKind::AgentError);
        assert!(err.message.contains("Rate limit exceeded"), "{}", err.message);
    }

    #[test]
    fn empty_output_is_an_error() {
        let tmp = tempfile::tempdir().unwrap();
        let (res, _chunks) = run_fake(AgentKind::Claude, tmp.path(), "cat >/dev/null\nexit 0", "p", None, Duration::from_secs(10), "req-empty");
        let err = res.unwrap_err();
        assert_eq!(err.kind, AgentErrorKind::EmptyOutput);
    }

    #[test]
    fn spawn_failure_is_reported() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _reset = OverrideReset;
        set_command_override(Some(vec!["/nonexistent/definitely-not-a-cli".to_string()]));
        let tmp = tempfile::tempdir().unwrap();
        let err = run_agent(AgentKind::Claude, tmp.path(), "p", None, None, "req-spawn", Duration::from_secs(5), &|_| {})
            .unwrap_err();
        assert_eq!(err.kind, AgentErrorKind::Spawn);
        assert!(!is_running("req-spawn"));
    }

    #[test]
    fn timeout_kills_child() {
        let tmp = tempfile::tempdir().unwrap();
        let body = "exec sleep 30";
        let started = Instant::now();
        let (res, _chunks) = run_fake(AgentKind::Claude, tmp.path(), body, "p", None, Duration::from_millis(300), "req-timeout");
        let elapsed = started.elapsed();
        let err = res.unwrap_err();
        assert_eq!(err.kind, AgentErrorKind::Timeout);
        assert!(elapsed.as_secs() < 5, "timeout took too long: {elapsed:?}");
        assert!(!is_running("req-timeout"));
    }

    #[test]
    fn cancel_request_kills_running_child() {
        let tmp = tempfile::tempdir().unwrap();
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _reset = OverrideReset;
        // Emit one raw line, then sleep forever; the first chunk signals us to cancel.
        let body = "echo ready\nexec sleep 30";
        set_command_override(Some(write_script(tmp.path(), body)));
        let (tx, rx) = mpsc::channel::<String>();
        let tx = Mutex::new(tx);
        let root = tmp.path().to_path_buf();
        let handle = std::thread::spawn(move || {
            run_agent(
                AgentKind::Claude,
                &root,
                "p",
                None,
                None,
                "req-cancel-1",
                Duration::from_secs(30),
                &move |d: &str| {
                    let _ = tx.lock().unwrap().send(d.to_string());
                },
            )
        });
        let first = rx.recv_timeout(Duration::from_secs(5)).expect("fake agent should emit 'ready'");
        assert_eq!(first, "ready\n");
        assert!(is_running("req-cancel-1"));
        cancel_request("req-cancel-1");
        let res = handle.join().unwrap();
        let err = res.unwrap_err();
        assert_eq!(err.kind, AgentErrorKind::Cancelled, "{}", err.message);
        assert!(!is_running("req-cancel-1"));
        // Cancelling an unknown/finished request is a harmless no-op.
        cancel_request("req-cancel-1");
        cancel_request("never-existed");
    }

    #[test]
    fn env_var_override_is_honoured() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _reset = OverrideReset;
        set_command_override(None);
        let tmp = tempfile::tempdir().unwrap();
        let script = write_script(tmp.path(), "echo 'from env fake'");
        std::env::set_var("WECODE_FAKE_AGENT_CMD", &script[0]);
        let res = run_agent(AgentKind::Codex, tmp.path(), "p", None, None, "req-env", Duration::from_secs(10), &|_| {});
        std::env::remove_var("WECODE_FAKE_AGENT_CMD");
        let out = res.unwrap();
        assert_eq!(out.text, "from env fake");
    }

    #[test]
    fn parse_line_shapes_for_all_adapters() {
        // ---- claude ----
        let p = claude::parse_line(r#"{"type":"system","subtype":"init","session_id":"s1"}"#);
        assert_eq!(p.session_id.as_deref(), Some("s1"));
        assert!(p.delta.is_none() && p.snapshot.is_none());
        let p = claude::parse_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}}"#);
        assert_eq!(p.delta.as_deref(), Some("Hi"));
        let p = claude::parse_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{}"}}}"#);
        assert!(p.delta.is_none());
        let p = claude::parse_line(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"A"},{"type":"tool_use","name":"Read"},{"type":"text","text":"B"}]}}"#);
        assert_eq!(p.snapshot.as_deref(), Some("AB"));
        let p = claude::parse_line(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read"}]}}"#);
        assert!(p.snapshot.is_none());
        let p = claude::parse_line(r#"{"type":"result","subtype":"success","result":"done","session_id":"s2"}"#);
        assert_eq!(p.final_result.as_deref(), Some("done"));
        assert_eq!(p.session_id.as_deref(), Some("s2"));
        assert!(p.error.is_none());
        let p = claude::parse_line(r#"{"type":"result","subtype":"error_max_turns","is_error":true,"result":"max turns"}"#);
        assert_eq!(p.error.as_deref(), Some("max turns"));
        let p = claude::parse_line("plain text line");
        assert_eq!(p.delta.as_deref(), Some("plain text line\n"));
        assert!(claude::parse_line("   ").delta.is_none());

        // ---- codex ----
        let p = codex::parse_line(r#"{"type":"thread.started","thread_id":"t1"}"#);
        assert_eq!(p.session_id.as_deref(), Some("t1"));
        let p = codex::parse_line(r#"{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"hello"}}"#);
        assert_eq!(p.snapshot.as_deref(), Some("hello"));
        let p = codex::parse_line(r#"{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"hmm"}}"#);
        assert!(p.snapshot.is_none() && p.delta.is_none());
        let p = codex::parse_line(r#"{"type":"turn.failed","error":{"message":"model exploded"}}"#);
        assert_eq!(p.error.as_deref(), Some("model exploded"));
        let p = codex::parse_line(r#"{"type":"error","message":"bad things"}"#);
        assert_eq!(p.error.as_deref(), Some("bad things"));
        let p = codex::parse_line(r#"{"type":"turn.completed","usage":{"input_tokens":5}}"#);
        assert!(p.error.is_none() && p.delta.is_none() && p.snapshot.is_none());
        // legacy shapes
        let p = codex::parse_line(r#"{"id":"0","msg":{"type":"session_configured","session_id":"legacy-sess"}}"#);
        assert_eq!(p.session_id.as_deref(), Some("legacy-sess"));
        let p = codex::parse_line(r#"{"id":"0","msg":{"type":"agent_message_delta","delta":"chunk"}}"#);
        assert_eq!(p.delta.as_deref(), Some("chunk"));
        let p = codex::parse_line(r#"{"id":"0","msg":{"type":"agent_message","message":"whole"}}"#);
        assert_eq!(p.snapshot.as_deref(), Some("whole"));
        let p = codex::parse_line(r#"{"id":"0","msg":{"type":"task_complete","last_agent_message":"final"}}"#);
        assert_eq!(p.final_result.as_deref(), Some("final"));
        let p = codex::parse_line("not json at all");
        assert_eq!(p.delta.as_deref(), Some("not json at all\n"));

        // ---- opencode ----
        let p = opencode::parse_line(r#"{"type":"step_start","sessionID":"ses_1","part":{"type":"step-start"}}"#);
        assert_eq!(p.session_id.as_deref(), Some("ses_1"));
        assert!(p.delta.is_none() && p.snapshot.is_none());
        let p = opencode::parse_line(r#"{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"full text"}}"#);
        assert_eq!(p.snapshot.as_deref(), Some("full text"));
        let p = opencode::parse_line(r#"{"type":"text","sessionID":"ses_1","part":{"type":"text","text":""}}"#);
        assert!(p.snapshot.is_none());
        let p = opencode::parse_line(r#"{"type":"text_delta","sessionID":"ses_1","delta":"tok"}"#);
        assert_eq!(p.delta.as_deref(), Some("tok"));
        let p = opencode::parse_line(r#"{"type":"error","error":{"name":"APIError","data":{"message":"Rate limit"}}}"#);
        assert_eq!(p.error.as_deref(), Some("Rate limit"));
        let p = opencode::parse_line(r#"{"type":"tool_use","sessionID":"ses_1","part":{"tool":"bash"}}"#);
        assert!(p.error.is_none() && p.delta.is_none() && p.snapshot.is_none());
        let p = opencode::parse_line("raw opencode line");
        assert_eq!(p.delta.as_deref(), Some("raw opencode line\n"));
    }

    #[test]
    fn legacy_codex_deltas_win_over_complete_message() {
        let tmp = tempfile::tempdir().unwrap();
        let body = r#"
cat >/dev/null
printf '%s\n' '{"id":"0","msg":{"type":"session_configured","session_id":"old-sess"}}'
printf '%s\n' '{"id":"0","msg":{"type":"agent_message_delta","delta":"Hel"}}'
printf '%s\n' '{"id":"0","msg":{"type":"agent_message_delta","delta":"lo"}}'
printf '%s\n' '{"id":"0","msg":{"type":"agent_message","message":"Hello"}}'
printf '%s\n' '{"id":"0","msg":{"type":"task_complete","last_agent_message":"Hello"}}'
"#;
        let (res, chunks) = run_fake(AgentKind::Codex, tmp.path(), body, "p", None, Duration::from_secs(10), "req-legacy");
        let out = res.unwrap();
        assert_eq!(out.text, "Hello");
        assert_eq!(out.session_id.as_deref(), Some("old-sess"));
        assert_eq!(chunks, vec!["Hel", "lo"]);
    }

    #[test]
    fn find_executable_and_probe_version() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("claude");
        std::fs::write(&bin, "#!/bin/sh\necho 'fake cli 1.2.3'\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&bin).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&bin, perms).unwrap();
        }
        assert_eq!(find_executable_in("claude", tmp.path().as_os_str()), Some(bin.clone()));
        assert!(find_executable_in("codex", tmp.path().as_os_str()).is_none());
        assert_eq!(probe_version(&bin).as_deref(), Some("fake cli 1.2.3"));

        // A non-executable file is not picked up.
        let plain = tmp.path().join("codex");
        std::fs::write(&plain, "not executable").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&plain).unwrap().permissions();
            perms.set_mode(0o644);
            std::fs::set_permissions(&plain, perms).unwrap();
            assert!(find_executable_in("codex", tmp.path().as_os_str()).is_none());
        }

        // Failing --version probe returns None (installed flag still reflects PATH presence).
        let failing = tmp.path().join("opencode");
        std::fs::write(&failing, "#!/bin/sh\necho broken >&2\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&failing).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&failing, perms).unwrap();
        }
        assert_eq!(probe_version(&failing), None);
    }

    #[test]
    fn detect_agents_always_returns_three_in_order() {
        let agents = detect_agents();
        let ids: Vec<&str> = agents.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, vec!["claude", "codex", "opencode"]);
        let names: Vec<&str> = agents.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, vec!["Claude Code", "Codex", "opencode"]);
        for a in &agents {
            if !a.installed {
                assert!(a.path.is_none());
                assert!(a.version.is_none());
            } else {
                assert!(a.path.as_deref().map(|p| !p.is_empty()).unwrap_or(false));
            }
        }
    }
}
