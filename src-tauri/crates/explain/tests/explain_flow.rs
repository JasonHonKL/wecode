//! End-to-end tests for the public `wecode-explain` API using fake agent CLI scripts.
//! No network access and no real LLM calls: every agent run is a small `/bin/sh` script that
//! emits sample JSONL events (or errors) like the real CLIs do.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use wecode_explain::agents::set_command_override;
use wecode_explain::{
    ask_question, ask_question_with_model, cancel_request, delete_thread, detect_agents,
    explain_target, explain_target_with_model, get_annotation, get_thread, list_threads, AskEvent,
    AskResult, ExplainEvent,
};

/// The fake-agent command override is process-global, so tests that run agents take this lock.
static TEST_LOCK: Mutex<()> = Mutex::new(());
static SCRIPT_COUNTER: AtomicUsize = AtomicUsize::new(0);

// ---------------------------------------------------------------------------
// Fixture: temp project + DB with the graph tables owned by wecode-core
// ---------------------------------------------------------------------------

struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    db: PathBuf,
}

const MATH_TS: &str = "import { helper } from './util';\n\nexport function add(a: number, b: number): number {\n  return helper(a) + b;\n}\n\nexport function unused(): void {}\n";
const UTIL_TS: &str = "export function helper(x: number): number {\n  return x * 2;\n}\n";
const EXTRA_TS: &str = "export function caller(n: number): number {\n  return add(n) + extra();\n}\n\nexport function extra(): number {\n  return 1;\n}\n";

fn setup_fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::create_dir_all(root.join("lib")).unwrap();
    fs::write(root.join("src/math.ts"), MATH_TS).unwrap();
    fs::write(root.join("src/util.ts"), UTIL_TS).unwrap();
    fs::write(root.join("lib/extra.ts"), EXTRA_TS).unwrap();
    fs::write(root.join("README.md"), "# Demo project\n\nSome readme.\n").unwrap();

    let db = tmp.path().join("data").join("projects").join("project.db");
    fs::create_dir_all(db.parent().unwrap()).unwrap();
    let conn = Connection::open(&db).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE files (
            path TEXT PRIMARY KEY, content_hash TEXT, language TEXT, size INTEGER,
            modified_at INTEGER, indexed_at INTEGER, node_count INTEGER
        );
        CREATE TABLE nodes (
            id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT,
            language TEXT, start_line INTEGER, end_line INTEGER, start_col INTEGER,
            end_col INTEGER, signature TEXT, docstring TEXT, visibility TEXT,
            is_exported INTEGER, is_async INTEGER, updated_at INTEGER
        );
        CREATE TABLE edges (
            id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, target TEXT, kind TEXT,
            line INTEGER, col INTEGER, confidence REAL DEFAULT 1.0,
            provenance TEXT DEFAULT 'tree-sitter', metadata TEXT
        );
        "#,
    )
    .unwrap();

    let insert_file = |path: &str, hash: &str, nodes: i64| {
        conn.execute(
            "INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count) VALUES (?1, ?2, 'typescript', 100, 0, 0, ?3)",
            params![path, hash, nodes],
        )
        .unwrap();
    };
    insert_file("src/math.ts", "hash-math-1", 3);
    insert_file("src/util.ts", "hash-util-1", 2);
    insert_file("lib/extra.ts", "hash-extra-1", 3);
    insert_file("README.md", "hash-readme-1", 0);

    let nodes: Vec<(&str, &str, &str, &str, &str, i64, i64, Option<&str>, Option<&str>, i64)> = vec![
        ("file:math", "file", "math.ts", "src/math.ts", "src/math.ts", 1, 7, None, None, 0),
        ("fn:add", "function", "add", "add", "src/math.ts", 3, 5, Some("export function add(a: number, b: number): number"), Some("Adds two numbers."), 1),
        ("fn:unused", "function", "unused", "unused", "src/math.ts", 7, 7, Some("export function unused(): void"), None, 1),
        ("file:util", "file", "util.ts", "src/util.ts", "src/util.ts", 1, 3, None, None, 0),
        ("fn:helper", "function", "helper", "helper", "src/util.ts", 1, 3, Some("export function helper(x: number): number"), Some("Doubles x."), 1),
        ("file:extra", "file", "extra.ts", "lib/extra.ts", "lib/extra.ts", 1, 7, None, None, 0),
        ("fn:caller", "function", "caller", "caller", "lib/extra.ts", 1, 3, Some("export function caller(n: number): number"), None, 1),
        ("fn:extra", "function", "extra", "extra", "lib/extra.ts", 5, 7, Some("export function extra(): number"), None, 1),
    ];
    for (id, kind, name, qname, file, start, end, sig, doc, exported) in nodes {
        let lang = if file.ends_with(".md") { "markdown" } else { "typescript" };
        conn.execute(
            "INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_col, end_col, signature, docstring, visibility, is_exported, is_async, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, 1, ?9, ?10, NULL, ?11, 0, 1)",
            params![id, kind, name, qname, file, lang, start, end, sig, doc, exported],
        )
        .unwrap();
    }

    let edges: Vec<(&str, &str, &str, Option<i64>)> = vec![
        ("file:math", "fn:add", "contains", Some(3)),
        ("file:math", "fn:unused", "contains", Some(7)),
        ("file:util", "fn:helper", "contains", Some(1)),
        ("file:extra", "fn:caller", "contains", Some(1)),
        ("file:extra", "fn:extra", "contains", Some(5)),
        ("fn:add", "fn:helper", "calls", Some(4)),
        ("fn:caller", "fn:add", "calls", Some(2)),
        ("fn:caller", "fn:extra", "calls", Some(2)),
    ];
    for (src, tgt, kind, line) in edges {
        conn.execute(
            "INSERT INTO edges (source, target, kind, line, col) VALUES (?1, ?2, ?3, ?4, 1)",
            params![src, tgt, kind, line],
        )
        .unwrap();
    }
    Fixture { _tmp: tmp, root, db }
}

// ---------------------------------------------------------------------------
// Fake agent harness
// ---------------------------------------------------------------------------

struct FakeAgent {
    _lock: MutexGuard<'static, ()>,
    dir: tempfile::TempDir,
    runs: PathBuf,
    args: PathBuf,
    stdin: PathBuf,
    cwd: PathBuf,
}

impl Drop for FakeAgent {
    fn drop(&mut self) {
        set_command_override(None);
    }
}

impl FakeAgent {
    fn new() -> Self {
        let lock = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        set_command_override(None);
        let dir = tempfile::tempdir().unwrap();
        let runs = dir.path().join("runs.log");
        let args = dir.path().join("args.log");
        let stdin = dir.path().join("stdin.log");
        let cwd = dir.path().join("cwd.log");
        FakeAgent {
            _lock: lock,
            dir,
            runs,
            args,
            stdin,
            cwd,
        }
    }

    fn run_count(&self) -> usize {
        fs::read_to_string(&self.runs)
            .map(|s| s.lines().count())
            .unwrap_or(0)
    }

    fn args(&self) -> String {
        fs::read_to_string(&self.args).unwrap_or_default()
    }

    fn stdin(&self) -> String {
        fs::read_to_string(&self.stdin).unwrap_or_default()
    }

    fn cwd(&self) -> String {
        fs::read_to_string(&self.cwd).unwrap_or_default()
    }

    fn clear_capture(&self) {
        let _ = fs::remove_file(&self.args);
        let _ = fs::remove_file(&self.stdin);
    }

    fn install_script(&self, body: &str) {
        let n = SCRIPT_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = self.dir.path().join(format!("fake_cli_{n}.sh"));
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&path, perms).unwrap();
        }
        set_command_override(Some(vec![path.to_string_lossy().into_owned()]));
    }

    /// Install a script that records invocations (runs/args/cwd/stdin) and then prints `events`.
    fn use_events(&self, events: &[Value]) {
        let n = SCRIPT_COUNTER.fetch_add(1, Ordering::SeqCst);
        let events_path = self.dir.path().join(format!("events_{n}.jsonl"));
        let mut content = String::new();
        for ev in events {
            content.push_str(&serde_json::to_string(ev).unwrap());
            content.push('\n');
        }
        fs::write(&events_path, content).unwrap();
        let body = format!(
            "echo run >> '{runs}'\nprintf '%s\\n' \"$@\" > '{args}'\npwd -P > '{cwd}'\ncat > '{stdin}'\ncat '{events}'\n",
            runs = self.runs.display(),
            args = self.args.display(),
            cwd = self.cwd.display(),
            stdin = self.stdin.display(),
            events = events_path.display(),
        );
        self.install_script(&body);
    }

    /// Install a script that fails when `--resume` is passed, otherwise behaves like `use_events`
    /// (emitting fresh events with a new session id).
    fn use_resume_refusing_events(&self, events: &[Value]) {
        let n = SCRIPT_COUNTER.fetch_add(1, Ordering::SeqCst);
        let events_path = self.dir.path().join(format!("events_{n}.jsonl"));
        let mut content = String::new();
        for ev in events {
            content.push_str(&serde_json::to_string(ev).unwrap());
            content.push('\n');
        }
        fs::write(&events_path, content).unwrap();
        let body = format!(
            "echo run >> '{runs}'\nfor a in \"$@\"; do\n  if [ \"$a\" = \"--resume\" ]; then\n    echo 'no conversation found for session' >&2\n    exit 1\n  fi\ndone\nprintf '%s\\n' \"$@\" > '{args}'\npwd -P > '{cwd}'\ncat > '{stdin}'\ncat '{events}'\n",
            runs = self.runs.display(),
            args = self.args.display(),
            cwd = self.cwd.display(),
            stdin = self.stdin.display(),
            events = events_path.display(),
        );
        self.install_script(&body);
    }

    fn use_failing_script(&self, stderr_line: &str) {
        let body = format!(
            "echo run >> '{runs}'\necho '{stderr}' >&2\nexit 1\n",
            runs = self.runs.display(),
            stderr = stderr_line.replace('\'', "")
        );
        self.install_script(&body);
    }
}

// ---------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------

fn claude_stream_events(session: &str, parts: &[&str]) -> Vec<Value> {
    let full: String = parts.concat();
    let mut events = vec![json!({"type": "system", "subtype": "init", "session_id": session, "tools": []})];
    for part in parts {
        events.push(json!({
            "type": "stream_event",
            "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": part}}
        }));
    }
    events.push(json!({"type": "assistant", "message": {"content": [{"type": "text", "text": full}]}}));
    events.push(json!({"type": "result", "subtype": "success", "is_error": false, "result": full, "session_id": session}));
    events
}

fn claude_complete_only_events(session: &str, text: &str) -> Vec<Value> {
    vec![
        json!({"type": "system", "subtype": "init", "session_id": session}),
        json!({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}),
        json!({"type": "result", "subtype": "success", "is_error": false, "result": text, "session_id": session}),
    ]
}

fn opencode_text_events(session: &str, text: &str) -> Vec<Value> {
    vec![
        json!({"type": "step_start", "timestamp": 1, "sessionID": session, "part": {"type": "step-start"}}),
        json!({"type": "text", "timestamp": 2, "sessionID": session, "part": {"id": "prt_1", "type": "text", "text": text}}),
        json!({"type": "step_finish", "timestamp": 3, "sessionID": session, "part": {"type": "step-finish", "reason": "stop"}}),
    ]
}

fn codex_events(thread: &str, text: &str) -> Vec<Value> {
    vec![
        json!({"type": "thread.started", "thread_id": thread}),
        json!({"type": "turn.started"}),
        json!({"type": "item.completed", "item": {"id": "item_1", "type": "reasoning", "text": "thinking..."}}),
        json!({"type": "item.completed", "item": {"id": "item_2", "type": "agent_message", "text": text}}),
        json!({"type": "turn.completed", "usage": {"input_tokens": 10, "output_tokens": 5}}),
    ]
}

fn explain_types(events: &[ExplainEvent]) -> Vec<&str> {
    events.iter().map(|e| e.event_type.as_str()).collect()
}

fn ask_types(events: &[AskEvent]) -> Vec<&str> {
    events.iter().map(|e| e.event_type.as_str()).collect()
}

fn node_brief_json() -> String {
    json!({
        "purpose": "Adds two numbers after doubling the first argument via helper.",
        "inputs": [
            {"name": "a", "meaning": "the value that is doubled before adding", "source": "param: number"},
            {"name": "b", "meaning": "the right-hand addend", "source": "param: number"}
        ],
        "outputs": "The sum helper(a) + b.",
        "sideEffects": [],
        "steps": ["Call helper(a), which doubles a", "Add b and return the result"],
        "caveats": ["No overflow checks"],
        "citations": [
            {"file": "src/math.ts", "startLine": 3, "endLine": 99, "label": "add implementation"},
            {"file": "src/missing.ts", "startLine": 1, "endLine": 2, "label": "bogus file"},
            {"file": "src/util.ts", "startLine": 1, "endLine": 3, "label": "helper", "nodeId": "fn:helper"},
            {"file": "src/util.ts", "startLine": 2, "endLine": 2, "label": "bad node", "nodeId": "nope"}
        ],
        "confidence": "high"
    })
    .to_string()
}

fn split_half(s: &str) -> (&str, &str) {
    let mid = s
        .char_indices()
        .nth(s.chars().count() / 2)
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    s.split_at(mid)
}

fn annotation_count(db: &Path, target_kind: &str, target_id: &str) -> i64 {
    let conn = Connection::open(db).unwrap();
    conn.query_row(
        "SELECT count(*) FROM annotations WHERE target_kind = ?1 AND target_id = ?2",
        params![target_kind, target_id],
        |r| r.get(0),
    )
    .unwrap()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn explain_target_streams_saves_and_hits_cache() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();

    // --- 1. Fresh explain with streamed deltas ---
    let brief_json = node_brief_json();
    let (p1, p2) = split_half(&brief_json);
    fake.use_events(&claude_stream_events("sess-brief-1", &[p1, p2]));

    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let record = explain_target(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        false,
        "req-1",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .expect("explain_target should succeed with the fake agent");
    let events = events.lock().unwrap().clone();

    // Event order: status -> chunks -> done.
    let types = explain_types(&events);
    assert_eq!(types.first(), Some(&"status"));
    assert_eq!(types.last(), Some(&"done"));
    assert!(types.len() >= 3, "expected status, chunks, done; got {types:?}");
    assert!(types[1..types.len() - 1].iter().all(|t| *t == "chunk"), "{types:?}");
    assert!(events.iter().all(|e| e.request_id == "req-1"));
    assert_eq!(events[0].message.as_deref(), Some("running agent"));
    let streamed: String = events
        .iter()
        .filter(|e| e.event_type == "chunk")
        .map(|e| e.delta.clone().unwrap_or_default())
        .collect();
    assert_eq!(streamed, brief_json);
    assert_eq!(events.last().unwrap().record.as_ref(), Some(&record));

    // Record + validated citations.
    assert!(record.fresh);
    assert_eq!(record.target_kind, "node");
    assert_eq!(record.target_id, "fn:add");
    assert_eq!(record.kind, "brief");
    assert_eq!(record.agent, "claude");
    assert_eq!(record.model, None);
    assert!(record.id.starts_with("ann_"));
    assert_eq!(record.payload.purpose, "Adds two numbers after doubling the first argument via helper.");
    assert_eq!(record.payload.inputs.len(), 2);
    assert_eq!(record.payload.inputs[0].meaning, "the value that is doubled before adding");
    assert_eq!(record.payload.inputs[0].source.as_deref(), Some("param: number"));
    assert_eq!(record.payload.outputs, "The sum helper(a) + b.");
    assert!(record.payload.side_effects.is_empty());
    assert_eq!(record.payload.steps.len(), 2);
    assert_eq!(record.payload.caveats, vec!["No overflow checks"]);
    assert_eq!(record.payload.confidence, "high");
    let cited: Vec<(Option<&str>, Option<u32>, Option<u32>, Option<&str>, Option<&str>)> = record
        .payload
        .citations
        .iter()
        .map(|c| (c.file.as_deref(), c.start_line, c.end_line, c.node_id.as_deref(), c.label.as_deref()))
        .collect();
    assert_eq!(
        cited,
        vec![
            // endLine clamped from 99 to the file's 7 lines (the node itself spans 3-5)
            (Some("src/math.ts"), Some(3), Some(7), None, Some("add implementation")),
            // valid nodeId kept
            (Some("src/util.ts"), Some(1), Some(3), Some("fn:helper"), Some("helper")),
            // unknown nodeId nulled, file citation survives
            (Some("src/util.ts"), Some(2), Some(2), None, Some("bad node")),
            // missing file citation dropped
        ]
    );

    // Prompt (stdin) is grounded in the graph context and asks for the strict JSON schema.
    let prompt = fake.stdin();
    for needle in [
        "You may read any files under this project root",
        "Target to explain: the function `add` defined in `src/math.ts` at lines 3-5.",
        "return helper(a) + b;",
        "Callers (these call or instantiate this target)",
        "`caller`",
        "Callees (this target calls)",
        "`helper`",
        "`unused`",
        "Adds two numbers.",
        "\"sideEffects\"",
        "no markdown fences",
        "confidence",
    ] {
        assert!(prompt.contains(needle), "prompt missing {needle:?}:\n{prompt}");
    }
    // Verified claude flags + cwd.
    let args = fake.args();
    let arg_lines: Vec<&str> = args.lines().collect();
    assert_eq!(
        arg_lines,
        vec!["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]
    );
    assert_eq!(
        fake.cwd().trim(),
        fs::canonicalize(&fx.root).unwrap().to_string_lossy()
    );
    assert_eq!(fake.run_count(), 1);

    // Saved + fresh via get_annotation.
    let fetched = get_annotation(&fx.db, &fx.root, "node", "fn:add").unwrap().expect("annotation saved");
    assert!(fetched.fresh);
    assert_eq!(fetched, record);

    // --- 2. Second call hits the cache (status "cached" + done, agent not invoked) ---
    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let cached = explain_target(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        false,
        "req-2",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    let events = events.lock().unwrap().clone();
    assert_eq!(explain_types(&events), vec!["status", "done"]);
    assert_eq!(events[0].message.as_deref(), Some("cached"));
    assert_eq!(events[1].record.as_ref(), Some(&cached));
    assert!(events.iter().all(|e| e.request_id == "req-2"));
    assert_eq!(cached.id, record.id);
    assert!(cached.fresh);
    assert_eq!(fake.run_count(), 1, "cached call must not invoke the agent");

    // --- 3. Editing the source makes the annotation stale; next call regenerates ---
    let edited = MATH_TS.replace("helper(a) + b", "helper(a) + b + 1");
    fs::write(fx.root.join("src/math.ts"), edited).unwrap();
    let stale = get_annotation(&fx.db, &fx.root, "node", "fn:add").unwrap().unwrap();
    assert!(!stale.fresh, "annotation should be stale after source edit");
    assert_eq!(stale.id, record.id);
    // Cached-but-stale must not be returned without running: explain regenerates.
    let brief_json_2 = brief_json.replace("Adds two numbers after doubling the first argument via helper.", "Updated: adds two numbers and one.");
    fake.use_events(&claude_complete_only_events("sess-brief-2", &brief_json_2));
    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let regenerated = explain_target(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        false,
        "req-3",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    let events = events.lock().unwrap().clone();
    // No incremental deltas -> the complete message is emitted as a single chunk before done.
    assert_eq!(explain_types(&events), vec!["status", "chunk", "done"]);
    assert_eq!(events[0].message.as_deref(), Some("running agent"));
    assert_eq!(events[1].delta.as_deref(), Some(brief_json_2.as_str()));
    assert_eq!(events[2].record.as_ref(), Some(&regenerated));
    assert_ne!(regenerated.id, record.id);
    assert!(regenerated.fresh);
    assert!(regenerated.payload.purpose.starts_with("Updated:"));
    assert_eq!(fake.run_count(), 2);
    assert_eq!(annotation_count(&fx.db, "node", "fn:add"), 2);
    let latest = get_annotation(&fx.db, &fx.root, "node", "fn:add").unwrap().unwrap();
    assert!(latest.fresh);
    assert_eq!(latest.id, regenerated.id);

    // --- 4. force=true re-runs even when fresh ---
    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let forced = explain_target(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        true,
        "req-4",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    let events = events.lock().unwrap().clone();
    assert_eq!(explain_types(&events).first(), Some(&"status"));
    assert_eq!(events[0].message.as_deref(), Some("running agent"));
    assert_eq!(events.last().unwrap().event_type, "done");
    assert_ne!(forced.id, regenerated.id);
    assert_eq!(fake.run_count(), 3);
    assert_eq!(annotation_count(&fx.db, "node", "fn:add"), 3);

    // Nothing saved for a node that was never explained.
    assert!(get_annotation(&fx.db, &fx.root, "node", "fn:unused").unwrap().is_none());
}

#[test]
fn explain_folder_open_codex_and_error_paths() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();

    // --- Folder brief with the opencode adapter (complete text parts, prompt as argv) ---
    let folder_brief = json!({
        "purpose": "Math helpers module: exports add and unused.",
        "inputs": [],
        "outputs": "Exports add(a, b) and unused().",
        "sideEffects": [],
        "steps": ["Define add, which delegates to helper in the same folder", "Define unused"],
        "caveats": ["unused is never referenced"],
        "citations": [
            {"file": "src/math.ts", "startLine": 1, "endLine": 999, "label": "math module"},
            {"file": "src/nope.ts", "startLine": 1, "endLine": 1, "label": "bogus"}
        ],
        "confidence": "medium"
    })
    .to_string();
    fake.use_events(&opencode_text_events("ses_folder_1", &folder_brief));

    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let rec = explain_target(
        &fx.db,
        &fx.root,
        "folder",
        "src",
        "opencode",
        false,
        "req-folder",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    let events = events.lock().unwrap().clone();
    assert_eq!(explain_types(&events), vec!["status", "chunk", "done"]);
    assert_eq!(events[0].message.as_deref(), Some("running agent"));
    assert_eq!(events[1].delta.as_deref(), Some(folder_brief.as_str()));
    assert_eq!(rec.kind, "folder_summary");
    assert_eq!(rec.target_kind, "folder");
    assert_eq!(rec.target_id, "src");
    assert_eq!(rec.agent, "opencode");
    assert!(rec.fresh);
    assert_eq!(rec.payload.purpose, "Math helpers module: exports add and unused.");
    // endLine 999 clamped to 7 lines of src/math.ts; bogus file dropped.
    assert_eq!(rec.payload.citations.len(), 1);
    assert_eq!(rec.payload.citations[0].file.as_deref(), Some("src/math.ts"));
    assert_eq!(rec.payload.citations[0].end_line, Some(7));

    // opencode args: `run --format json <prompt>`; prompt was passed in argv.
    let args_log = fake.args();
    assert!(args_log.starts_with("run\n--format\njson\n"), "{args_log}");
    for needle in [
        "Target to explain: the folder `src`",
        "Files: 2 indexed",
        "function `add`",
        "function `helper`",
        "Cross-folder dependencies",
        "`lib`: 1 edge (calls 1)",
        "src/math.ts",
    ] {
        assert!(args_log.contains(needle), "opencode prompt missing {needle:?}:\n{args_log}");
    }

    // Folder freshness is derived from the `files` table (path, content_hash) rows written by the
    // indexer: a file outside the folder changing its indexed hash keeps the brief fresh, while
    // re-indexing a file inside the folder makes it stale.
    let got = get_annotation(&fx.db, &fx.root, "folder", "src").unwrap().unwrap();
    assert!(got.fresh);
    let bump_hash = |path: &str, new_hash: &str| {
        let conn = Connection::open(&fx.db).unwrap();
        conn.execute("UPDATE files SET content_hash = ?1 WHERE path = ?2", params![new_hash, path]).unwrap();
    };
    bump_hash("lib/extra.ts", "hash-extra-2");
    assert!(get_annotation(&fx.db, &fx.root, "folder", "src").unwrap().unwrap().fresh);
    bump_hash("src/util.ts", "hash-util-2");
    assert!(!get_annotation(&fx.db, &fx.root, "folder", "src").unwrap().unwrap().fresh);
    // Node freshness, in contrast, hashes the actual source slice on disk.
    fs::write(fx.root.join("src/util.ts"), format!("{UTIL_TS}\n// touched src\n")).unwrap();

    // --- Root folder (".") with the codex adapter ---
    let root_brief = json!({
        "purpose": "Demo project with a math module and an extra lib.",
        "inputs": [],
        "outputs": "Library exports.",
        "sideEffects": [],
        "steps": ["src has math helpers", "lib calls into src"],
        "caveats": [],
        "citations": [{"file": "README.md", "startLine": 1, "endLine": 1, "label": "title"}],
        "confidence": "low"
    })
    .to_string();
    fake.clear_capture();
    fake.use_events(&codex_events("codex-thread-1", &root_brief));
    let rec_root = explain_target(
        &fx.db,
        &fx.root,
        "folder",
        ".",
        "codex",
        false,
        "req-root",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_eq!(rec_root.kind, "folder_summary");
    assert_eq!(rec_root.target_id, ".");
    assert_eq!(rec_root.agent, "codex");
    assert_eq!(rec_root.payload.purpose, "Demo project with a math module and an extra lib.");
    assert_eq!(rec_root.payload.citations.len(), 1);
    assert_eq!(rec_root.payload.confidence, "low");
    let codex_stdin = fake.stdin();
    for needle in ["Target to explain: the folder `.`", "project root", "Files: 4 indexed"] {
        assert!(codex_stdin.contains(needle), "codex prompt missing {needle:?}:\n{codex_stdin}");
    }
    let codex_args: Vec<String> = fake.args().lines().map(String::from).collect();
    assert_eq!(codex_args[0], "exec");
    assert!(codex_args.contains(&"--json".to_string()));
    assert!(codex_args.contains(&"--skip-git-repo-check".to_string()));
    let root_str = fx.root.to_string_lossy().to_string();
    assert!(codex_args.windows(2).any(|w| w[0] == "--sandbox" && w[1] == "read-only"));
    assert!(codex_args.windows(2).any(|w| w[0] == "-C" && w[1] == root_str));
    assert_eq!(codex_args.last().map(String::as_str), Some("-"));
    assert!(!codex_args.iter().any(|a| a.contains("dangerously") || a.contains("bypass")));

    // Cached folder brief on second call.
    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let cached_root = explain_target(
        &fx.db, &fx.root, "folder", ".", "codex", false, "req-root-2",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    let events = events.lock().unwrap().clone();
    assert_eq!(explain_types(&events), vec!["status", "done"]);
    assert_eq!(events[0].message.as_deref(), Some("cached"));
    assert_eq!(cached_root.id, rec_root.id);

    // --- Validation errors: error event + Err, nothing saved ---
    let collect = |target_kind: &'static str, target_id: &'static str, agent: &'static str, req: &'static str| {
        let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let res = explain_target(
            &fx.db, &fx.root, target_kind, target_id, agent, false, req,
            &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
        );
        let events = events.lock().unwrap().clone();
        (res, events)
    };

    let (res, events) = collect("node", "does-not-exist", "claude", "req-missing-node");
    let err = res.unwrap_err().to_string();
    assert!(err.contains("not found in index"), "{err}");
    assert_eq!(explain_types(&events), vec!["error"]);
    assert!(events[0].message.as_deref().unwrap().contains("not found in index"));
    assert_eq!(events[0].request_id, "req-missing-node");

    let (res, events) = collect("folder", "src/does/not/exist", "claude", "req-missing-folder");
    let err = res.unwrap_err().to_string();
    assert!(err.contains("not found in index"), "{err}");
    assert_eq!(explain_types(&events), vec!["error"]);

    let (res, events) = collect("node", "fn:add", "not-an-agent", "req-bad-agent");
    assert!(res.unwrap_err().to_string().contains("unknown agent"));
    assert_eq!(explain_types(&events), vec!["error"]);

    let (res, events) = collect("bogus", "fn:add", "claude", "req-bad-kind");
    assert!(res.unwrap_err().to_string().contains("invalid target kind"));
    assert_eq!(explain_types(&events), vec!["error"]);

    // --- Agent failure: status -> error event + Err, existing annotation untouched ---
    // First create a fresh node annotation for fn:add using codex.
    let node_brief = json!({
        "purpose": "Adds two numbers.",
        "inputs": [{"name": "a", "meaning": "left", "source": "param: number"}],
        "outputs": "sum",
        "sideEffects": [],
        "steps": ["add"],
        "caveats": [],
        "citations": [],
        "confidence": "medium"
    })
    .to_string();
    fake.use_events(&codex_events("codex-thread-2", &node_brief));
    let good = explain_target(&fx.db, &fx.root, "node", "fn:add", "codex", false, "req-add-1", &|_| {}).unwrap();
    assert!(good.fresh);

    let runs_before = fake.run_count();
    fake.use_failing_script("quota exceeded for model x");
    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let res = explain_target(
        &fx.db, &fx.root, "node", "fn:add", "claude", true, "req-add-fail",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    );
    let events = events.lock().unwrap().clone();
    let err = res.unwrap_err().to_string();
    assert!(err.contains("quota exceeded for model x"), "{err}");
    assert_eq!(explain_types(&events), vec!["status", "error"]);
    assert_eq!(events[0].message.as_deref(), Some("running agent"));
    assert!(events[1].message.as_deref().unwrap().contains("quota exceeded for model x"));
    assert_eq!(events[1].record, None);
    assert_eq!(fake.run_count(), runs_before + 1);
    // Old annotation still the latest, still fresh, unchanged.
    let still = get_annotation(&fx.db, &fx.root, "node", "fn:add").unwrap().unwrap();
    assert_eq!(still.id, good.id);
    assert!(still.fresh);
    assert_eq!(annotation_count(&fx.db, "node", "fn:add"), 1);
}

#[test]
fn ask_thread_lifecycle_resume_fallback_and_failures() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();

    // --- 1. New thread: no thread_id supplied ---
    let answer_1 = "The function adds two numbers, doubling `a` first (`src/math.ts:3-5`). Helper lives at `src/util.ts:2`. Ignore `src/nope.ts:10`.";
    let parts_1 = ["The function adds two numbers, doubling `a` first (`src/math.ts:3-5`). ", "Helper lives at `src/util.ts:2`. Ignore `src/nope.ts:10`."];
    fake.use_events(&claude_stream_events("sess-ask-1", &parts_1));

    let events: Arc<Mutex<Vec<AskEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let result_1: AskResult = ask_question(
        &fx.db,
        &fx.root,
        None,
        "node",
        "fn:add",
        "  What does add do?\n",
        "claude",
        "ask-1",
        &move |ev: AskEvent| sink.lock().unwrap().push(ev),
    )
    .expect("first ask should succeed");
    let events = events.lock().unwrap().clone();

    let types = ask_types(&events);
    assert_eq!(types.first(), Some(&"status"));
    assert_eq!(types.last(), Some(&"done"));
    assert!(types.len() >= 3 && types[1..types.len() - 1].iter().all(|t| *t == "chunk"), "{types:?}");
    assert!(events.iter().all(|e| e.request_id == "ask-1"));
    assert_eq!(events[0].message.as_deref(), Some("running agent"));
    let streamed: String = events.iter().filter_map(|e| e.delta.clone()).collect();
    assert_eq!(streamed, answer_1);
    let done = events.last().unwrap();
    assert_eq!(done.thread.as_ref(), Some(&result_1.thread));
    assert_eq!(done.reply.as_ref(), Some(&result_1.reply));
    assert!(events.iter().all(|e| e.thread.is_none() && e.reply.is_none() || e.event_type == "done"));

    // Thread + messages.
    let thread = &result_1.thread;
    assert!(thread.id.starts_with("thr_"));
    assert_eq!(thread.target_kind, "node");
    assert_eq!(thread.target_id, "fn:add");
    assert_eq!(thread.title, "What does add do?");
    assert_eq!(thread.agent, "claude");
    assert_eq!(thread.session_id.as_deref(), Some("sess-ask-1"));
    assert!(thread.updated_at >= thread.created_at);

    let reply = &result_1.reply;
    assert!(reply.id.starts_with("msg_"));
    assert_eq!(reply.thread_id, thread.id);
    assert_eq!(reply.role, "assistant");
    assert_eq!(reply.content, answer_1);
    let cited: Vec<(Option<&str>, Option<u32>, Option<u32>)> = reply
        .citations
        .iter()
        .map(|c| (c.file.as_deref(), c.start_line, c.end_line))
        .collect();
    assert_eq!(
        cited,
        vec![
            (Some("src/math.ts"), Some(3), Some(5)),
            (Some("src/util.ts"), Some(2), Some(2)),
        ]
    );

    // First ask prompt: target context + question, full history omitted (nothing prior), no --resume.
    let prompt_1 = fake.stdin();
    for needle in [
        "Target: node `fn:add`",
        "return helper(a) + b;",
        "Callers (these call or instantiate this target)",
        "`caller`",
        "## Question\nWhat does add do?",
        "relative/path.ext:line",
        "You may read files under this project root",
    ] {
        assert!(prompt_1.contains(needle), "first ask prompt missing {needle:?}:\n{prompt_1}");
    }
    assert!(!prompt_1.contains("## Conversation so far"));
    assert!(!fake.args().contains("--resume"));
    assert_eq!(fake.cwd().trim(), fs::canonicalize(&fx.root).unwrap().to_string_lossy());

    // get_thread / list_threads.
    let (t, msgs) = get_thread(&fx.db, &thread.id).unwrap();
    assert_eq!(&t, thread);
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0].role, "user");
    assert_eq!(msgs[0].content, "What does add do?");
    assert!(msgs[0].citations.is_empty());
    assert_eq!(msgs[1].id, reply.id);
    let listed = list_threads(&fx.db, "node", "fn:add").unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, thread.id);
    assert!(list_threads(&fx.db, "node", "fn:helper").unwrap().is_empty());

    // --- 2. Follow-up on the same thread resumes the CLI session ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-ask-1", &["It returns the sum (src/math.ts:4)."]));
    let result_2 = ask_question(
        &fx.db,
        &fx.root,
        Some(&thread.id),
        "node",
        "fn:add",
        "And what does it return?",
        "claude",
        "ask-2",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    let args_2 = fake.args();
    let arg_lines_2: Vec<&str> = args_2.lines().collect();
    assert_eq!(arg_lines_2[0], "-p");
    assert_eq!(&arg_lines_2[1..3], &["--resume", "sess-ask-1"]);
    assert!(arg_lines_2.contains(&"--output-format"));
    // Resumed prompt: context + new question only, no history block (session carries it).
    let prompt_2 = fake.stdin();
    assert!(prompt_2.contains("## Question\nAnd what does it return?"));
    assert!(prompt_2.contains("Target: node `fn:add`"));
    assert!(!prompt_2.contains("## Conversation so far"));
    assert!(!prompt_2.contains("What does add do?"));
    assert_eq!(result_2.thread.id, thread.id);
    assert_eq!(result_2.thread.session_id.as_deref(), Some("sess-ask-1"));
    assert_eq!(result_2.reply.content, "It returns the sum (src/math.ts:4).");
    assert_eq!(result_2.reply.citations.len(), 1);
    assert_eq!(result_2.reply.citations[0].file.as_deref(), Some("src/math.ts"));
    let (_, msgs) = get_thread(&fx.db, &thread.id).unwrap();
    assert_eq!(msgs.len(), 4);
    assert_eq!(msgs[2].role, "user");
    assert_eq!(msgs[2].content, "And what does it return?");
    assert_eq!(msgs[3].id, result_2.reply.id);
    assert!(list_threads(&fx.db, "node", "fn:add").unwrap()[0].updated_at >= thread.updated_at);

    // --- 3. Resume failure falls back to a fresh session with full history in the prompt ---
    fake.clear_capture();
    let answer_3 = "Because helper doubles it (src/math.ts:4).";
    fake.use_resume_refusing_events(&claude_stream_events("sess-ask-2", &[answer_3]));
    let runs_before = fake.run_count();
    let result_3 = ask_question(
        &fx.db,
        &fx.root,
        Some(&thread.id),
        "node",
        "fn:add",
        "Why is a doubled?",
        "claude",
        "ask-3",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    // Two invocations: the failed --resume attempt, then the fresh fallback.
    assert_eq!(fake.run_count(), runs_before + 2);
    let args_3 = fake.args();
    assert!(!args_3.contains("--resume"), "fallback run must not use --resume:\n{args_3}");
    let prompt_3 = fake.stdin();
    for needle in [
        "## Conversation so far",
        "**User:** What does add do?",
        "**Assistant:** The function adds two numbers",
        "**User:** And what does it return?",
        "**Assistant:** It returns the sum (src/math.ts:4).",
        "## Question\nWhy is a doubled?",
        "return helper(a) + b;",
    ] {
        assert!(prompt_3.contains(needle), "fallback prompt missing {needle:?}:\n{prompt_3}");
    }
    assert_eq!(result_3.thread.session_id.as_deref(), Some("sess-ask-2"), "session id updated from the fresh run");
    assert_eq!(result_3.reply.content, answer_3);
    let (_, msgs) = get_thread(&fx.db, &thread.id).unwrap();
    assert_eq!(msgs.len(), 6);

    // --- 4. Agent failure: error event + Err, user message stays saved, no assistant reply ---
    fake.use_failing_script("model backend is down");
    let events: Arc<Mutex<Vec<AskEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let res = ask_question(
        &fx.db,
        &fx.root,
        Some(&thread.id),
        "node",
        "fn:add",
        "One more question?",
        "claude",
        "ask-4",
        &move |ev: AskEvent| sink.lock().unwrap().push(ev),
    );
    let events = events.lock().unwrap().clone();
    let err = res.unwrap_err().to_string();
    assert!(err.contains("model backend is down"), "{err}");
    assert_eq!(ask_types(&events), vec!["status", "error"]);
    assert!(events[1].message.as_deref().unwrap().contains("model backend is down"));
    let (t_after, msgs) = get_thread(&fx.db, &thread.id).unwrap();
    assert_eq!(t_after.session_id.as_deref(), Some("sess-ask-2"));
    assert_eq!(msgs.len(), 7, "failed ask keeps the user message only");
    assert_eq!(msgs[6].role, "user");
    assert_eq!(msgs[6].content, "One more question?");

    // --- 5. Validation errors ---
    let ev: Arc<Mutex<Vec<AskEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = ev.clone();
    let res = ask_question(&fx.db, &fx.root, Some("thr_missing"), "node", "fn:add", "q?", "claude", "ask-5", &move |e| sink.lock().unwrap().push(e));
    assert!(res.unwrap_err().to_string().contains("not found"));
    let ev_guard = ev.lock().unwrap();
    assert_eq!(ask_types(&ev_guard), vec!["error"]);
    drop(ev_guard);

    let res = ask_question(&fx.db, &fx.root, None, "node", "nope", "q?", "claude", "ask-6", &|_| {});
    assert!(res.unwrap_err().to_string().contains("not found in index"));

    let res = ask_question(&fx.db, &fx.root, None, "node", "fn:add", "   ", "claude", "ask-7", &|_| {});
    assert!(res.unwrap_err().to_string().contains("empty"));

    let res = ask_question(&fx.db, &fx.root, None, "node", "fn:add", "q?", "bogus", "ask-8", &|_| {});
    assert!(res.unwrap_err().to_string().contains("unknown agent"));

    // --- 6. Folder-targeted thread with the codex adapter (fresh thread, session captured) ---
    fake.use_events(&codex_events("codex-ask-1", "The `lib` folder calls into `src` (`lib/extra.ts:2`)."));
    let folder_res = ask_question(
        &fx.db,
        &fx.root,
        None,
        "folder",
        "src",
        "How is this folder used elsewhere?",
        "codex",
        "ask-folder",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    assert_eq!(folder_res.thread.target_kind, "folder");
    assert_eq!(folder_res.thread.target_id, "src");
    assert_eq!(folder_res.thread.session_id.as_deref(), Some("codex-ask-1"));
    assert_eq!(folder_res.reply.citations.len(), 1);
    assert_eq!(folder_res.reply.citations[0].file.as_deref(), Some("lib/extra.ts"));
    assert_eq!(folder_res.reply.citations[0].start_line, Some(2));
    let folder_prompt = fake.stdin();
    assert!(folder_prompt.contains("Target: folder `src`"));
    assert!(folder_prompt.contains("Cross-folder dependencies"));
    assert!(folder_prompt.contains("`lib`: 1 edge (calls 1)"));
    assert_eq!(list_threads(&fx.db, "folder", "src").unwrap().len(), 1);

    // --- 7. Delete thread removes messages and is idempotent ---
    delete_thread(&fx.db, &thread.id).unwrap();
    assert!(get_thread(&fx.db, &thread.id).is_err());
    assert!(list_threads(&fx.db, "node", "fn:add").unwrap().is_empty());
    delete_thread(&fx.db, &thread.id).unwrap();
    // Other threads untouched.
    assert!(get_thread(&fx.db, &folder_res.thread.id).is_ok());
    // A deleted thread id can no longer be asked against.
    let res = ask_question(&fx.db, &fx.root, Some(&thread.id), "node", "fn:add", "q?", "claude", "ask-9", &|_| {});
    assert!(res.unwrap_err().to_string().contains("not found"));
}

#[test]
fn cancel_request_kills_running_explain_and_leaves_no_annotation() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();

    // The fake emits one line, then sleeps. Our callback cancels on the first chunk.
    fake.install_script("cat >/dev/null\necho working\nexec sleep 30");

    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let cancelled_once = AtomicBool::new(false);
    let started = std::time::Instant::now();
    let res = explain_target(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        false,
        "req-cancel",
        &move |ev: ExplainEvent| {
            if ev.event_type == "chunk" && !cancelled_once.swap(true, Ordering::SeqCst) {
                cancel_request("req-cancel");
            }
            sink.lock().unwrap().push(ev);
        },
    );
    let elapsed = started.elapsed();
    let err = res.unwrap_err().to_string();
    assert!(err.contains("cancelled"), "{err}");
    assert!(elapsed.as_secs() < 10, "cancel took too long: {elapsed:?}");
    let events = events.lock().unwrap().clone();
    assert_eq!(explain_types(&events), vec!["status", "chunk", "error"]);
    assert_eq!(events[1].delta.as_deref(), Some("working\n"));
    assert!(events[2].message.as_deref().unwrap().contains("cancelled"));
    assert!(events.iter().all(|e| e.request_id == "req-cancel"));
    // Nothing was saved for the cancelled run.
    assert!(get_annotation(&fx.db, &fx.root, "node", "fn:add").unwrap().is_none());

    // The registry was cleaned up and a subsequent run works normally.
    cancel_request("req-cancel");
    let brief = node_brief_json();
    fake.use_events(&claude_complete_only_events("sess-after-cancel", &brief));
    let rec = explain_target(&fx.db, &fx.root, "node", "fn:add", "claude", false, "req-after-cancel", &|_| {}).unwrap();
    assert!(rec.fresh);
    assert_eq!(rec.payload.purpose, "Adds two numbers after doubling the first argument via helper.");
}

#[test]
fn cancel_request_during_ask_keeps_user_message_only() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();
    fake.install_script("cat >/dev/null\necho partial line\nexec sleep 30");

    let events: Arc<Mutex<Vec<AskEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let cancelled_once = AtomicBool::new(false);
    let started = std::time::Instant::now();
    let res = ask_question(
        &fx.db,
        &fx.root,
        None,
        "node",
        "fn:add",
        "Will this be cancelled?",
        "claude",
        "ask-cancel",
        &move |ev: AskEvent| {
            if ev.event_type == "chunk" && !cancelled_once.swap(true, Ordering::SeqCst) {
                cancel_request("ask-cancel");
            }
            sink.lock().unwrap().push(ev);
        },
    );
    let elapsed = started.elapsed();
    let err = res.unwrap_err().to_string();
    assert!(err.contains("cancelled"), "{err}");
    assert!(elapsed.as_secs() < 10, "cancel took too long: {elapsed:?}");
    let events = events.lock().unwrap().clone();
    assert_eq!(ask_types(&events), vec!["status", "chunk", "error"]);
    assert_eq!(events[1].delta.as_deref(), Some("partial line\n"));

    // Thread exists with the user message, but no assistant reply was saved.
    let threads = list_threads(&fx.db, "node", "fn:add").unwrap();
    assert_eq!(threads.len(), 1);
    let (_, msgs) = get_thread(&fx.db, &threads[0].id).unwrap();
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0].role, "user");
    assert_eq!(msgs[0].content, "Will this be cancelled?");
    assert!(threads[0].session_id.is_none());
}

#[test]
fn explain_and_ask_pass_and_record_model() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();
    let brief_json = node_brief_json();

    let has_model_flag = |args: &str, model: &str| {
        let lines: Vec<&str> = args.lines().collect();
        lines.windows(2).any(|w| w[0] == "--model" && w[1] == model)
    };

    // --- explain with a model: trimmed value is passed to the CLI and recorded ---
    fake.use_events(&claude_stream_events("sess-model-1", &[brief_json.as_str()]));
    let rec = explain_target_with_model(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        Some("  sonnet  "),
        false,
        "req-model-1",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_eq!(rec.model.as_deref(), Some("sonnet"));
    assert!(rec.fresh);
    assert!(has_model_flag(&fake.args(), "sonnet"), "args: {}", fake.args());
    assert_eq!(fake.run_count(), 1);

    // Cache hit returns the existing record regardless of the requested model.
    let cached = explain_target_with_model(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        Some("opus"),
        false,
        "req-model-2",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_eq!(cached.id, rec.id);
    assert_eq!(cached.model.as_deref(), Some("sonnet"));
    assert_eq!(fake.run_count(), 1);

    // force=true regenerates with the new model and records it.
    fake.use_events(&claude_complete_only_events("sess-model-2", &brief_json));
    let forced = explain_target_with_model(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        Some("opus"),
        true,
        "req-model-3",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_ne!(forced.id, rec.id);
    assert_eq!(forced.model.as_deref(), Some("opus"));
    assert!(has_model_flag(&fake.args(), "opus"), "args: {}", fake.args());
    assert_eq!(fake.run_count(), 2);
    let fetched = get_annotation(&fx.db, &fx.root, "node", "fn:add").unwrap().unwrap();
    assert_eq!(fetched.model.as_deref(), Some("opus"));

    // "default" / empty means CLI default: no flag and model is None on the record.
    fake.use_events(&claude_complete_only_events("sess-model-3", &brief_json));
    let defaulted = explain_target_with_model(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        Some("default"),
        true,
        "req-model-4",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_eq!(defaulted.model, None);
    assert!(!fake.args().contains("--model"), "args: {}", fake.args());

    // --- ask with a model: passed on fresh run and on resume/retry runs ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-model-ask-1", &["First answer (src/math.ts:4)."]));
    let first = ask_question_with_model(
        &fx.db,
        &fx.root,
        None,
        "node",
        "fn:add",
        "What does add do?",
        "claude",
        Some(" haiku "),
        "ask-model-1",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    assert!(has_model_flag(&fake.args(), "haiku"), "args: {}", fake.args());

    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-model-ask-1", &["Second answer."]));
    ask_question_with_model(
        &fx.db,
        &fx.root,
        Some(&first.thread.id),
        "node",
        "fn:add",
        "And then?",
        "claude",
        Some("haiku"),
        "ask-model-2",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    let resume_args = fake.args();
    assert!(resume_args.contains("--resume"), "args: {resume_args}");
    assert!(has_model_flag(&resume_args, "haiku"), "args: {resume_args}");

    // Resume failure -> fresh retry still carries the model flag.
    fake.clear_capture();
    fake.use_resume_refusing_events(&claude_stream_events("sess-model-ask-2", &["Retried answer."]));
    ask_question_with_model(
        &fx.db,
        &fx.root,
        Some(&first.thread.id),
        "node",
        "fn:add",
        "One more?",
        "claude",
        Some("haiku"),
        "ask-model-3",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    let retry_args = fake.args();
    assert!(!retry_args.contains("--resume"), "args: {retry_args}");
    assert!(has_model_flag(&retry_args, "haiku"), "args: {retry_args}");

    // Existing model-less wrapper still omits the flag.
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-model-ask-3", &["Plain answer."]));
    ask_question(
        &fx.db,
        &fx.root,
        None,
        "node",
        "fn:add",
        "No model?",
        "claude",
        "ask-model-4",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    assert!(!fake.args().contains("--model"), "args: {}", fake.args());
}

#[test]
#[ignore = "optional smoke test against the real opencode CLI"]
fn smoke_list_agent_models_opencode() {
    let models = wecode_explain::list_agent_models("opencode");
    eprintln!("{} opencode models (first 3: {:?})", models.len(), &models[..models.len().min(3)]);
    assert!(!models.is_empty());
}

#[test]
#[ignore = "optional smoke test against real CLI installs on this machine (no network, no model calls)"]
fn smoke_detect_agents_on_this_machine() {
    for a in detect_agents() {
        println!(
            "{} installed={} version={:?} path={:?}",
            a.id, a.installed, a.version, a.path
        );
    }
    // Real calls are intentionally not made here; this only prints what was detected.
}

#[test]
fn detect_agents_returns_three_entries_in_order() {
    let agents = detect_agents();
    assert_eq!(agents.len(), 3);
    let ids: Vec<&str> = agents.iter().map(|a| a.id.as_str()).collect();
    assert_eq!(ids, vec!["claude", "codex", "opencode"]);
    for a in &agents {
        assert!(!a.name.is_empty());
        if a.installed {
            assert!(a.path.as_deref().map(|p| !p.is_empty()).unwrap_or(false));
        } else {
            assert!(a.path.is_none());
            assert!(a.version.is_none());
        }
    }
}
