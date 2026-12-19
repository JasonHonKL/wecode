//! Tests for localized explain/ask (Simplified Chinese output) and contextNodeId grounding,
//! using a fake agent CLI override (no network, no real LLM calls).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use wecode_explain::agents::set_command_override;
use wecode_explain::graph_context::node_content_hash;
use wecode_explain::store::open_db;
use wecode_explain::{
    ask_question_localized, explain_change, explain_change_set, explain_target_localized,
    explain_target_with_model, get_annotation, get_annotation_localized, get_change_annotation,
    get_change_set_annotation, get_thread, AskEvent, ExplainEvent,
};

static TEST_LOCK: Mutex<()> = Mutex::new(());
static SCRIPT_COUNTER: AtomicUsize = AtomicUsize::new(0);

struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    db: PathBuf,
}

const MATH_TS: &str = "import { helper } from './util';\n\nexport function add(a: number, b: number): number {\n  return helper(a) + b;\n}\n\nexport function unused(): void {}\n";
const UTIL_TS: &str = "export function helper(x: number): number {\n  return x * 2;\n}\n";

fn setup_fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/math.ts"), MATH_TS).unwrap();
    fs::write(root.join("src/util.ts"), UTIL_TS).unwrap();

    let db = tmp.path().join("data").join("project.db");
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
    conn.execute(
        "INSERT INTO files VALUES ('src/math.ts','hash-math','typescript',100,0,0,3)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO files VALUES ('src/util.ts','hash-util','typescript',50,0,0,1)",
        [],
    )
    .unwrap();
    let nodes: Vec<(&str, &str, &str, &str, i64, i64, Option<&str>)> = vec![
        ("file:math", "file", "math.ts", "src/math.ts", 1, 7, None),
        ("fn:add", "function", "add", "src/math.ts", 3, 5, Some("export function add(a: number, b: number): number")),
        ("fn:unused", "function", "unused", "src/math.ts", 7, 7, Some("export function unused(): void")),
        ("file:util", "file", "util.ts", "src/util.ts", 1, 3, None),
        ("fn:helper", "function", "helper", "src/util.ts", 1, 3, Some("export function helper(x: number): number")),
    ];
    for (id, kind, name, file, start, end, sig) in nodes {
        conn.execute(
            "INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_col, end_col, signature, docstring, visibility, is_exported, is_async, updated_at)
             VALUES (?1, ?2, ?3, ?3, ?4, 'typescript', ?5, ?6, 1, 1, ?7, NULL, NULL, 1, 0, 1)",
            params![id, kind, name, file, start, end, sig],
        )
        .unwrap();
    }
    for (src, tgt, kind, line) in [
        ("file:math", "fn:add", "contains", 3),
        ("file:math", "fn:unused", "contains", 7),
        ("file:util", "fn:helper", "contains", 1),
        ("fn:add", "fn:helper", "calls", 4),
    ] {
        conn.execute(
            "INSERT INTO edges (source, target, kind, line, col) VALUES (?1, ?2, ?3, ?4, 1)",
            params![src, tgt, kind, line],
        )
        .unwrap();
    }
    Fixture { _tmp: tmp, root, db }
}

struct FakeAgent {
    _lock: MutexGuard<'static, ()>,
    dir: tempfile::TempDir,
    runs: PathBuf,
    stdin: PathBuf,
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
        let stdin = dir.path().join("stdin.log");
        FakeAgent {
            _lock: lock,
            dir,
            runs,
            stdin,
        }
    }

    fn run_count(&self) -> usize {
        fs::read_to_string(&self.runs)
            .map(|s| s.lines().count())
            .unwrap_or(0)
    }

    fn stdin(&self) -> String {
        fs::read_to_string(&self.stdin).unwrap_or_default()
    }

    fn clear_capture(&self) {
        let _ = fs::remove_file(&self.stdin);
        let _ = fs::remove_file(self.dir.path().join("events.jsonl"));
    }

    fn use_events(&self, events: &[Value]) {
        let n = SCRIPT_COUNTER.fetch_add(1, Ordering::SeqCst);
        let events_path = self.dir.path().join(format!("events_{n}.jsonl"));
        let mut content = String::new();
        for ev in events {
            content.push_str(&serde_json::to_string(ev).unwrap());
            content.push('\n');
        }
        fs::write(&events_path, content).unwrap();
        let script_path = self.dir.path().join(format!("fake_cli_{n}.sh"));
        let body = format!(
            "#!/bin/sh\necho run >> '{runs}'\ncat > '{stdin}'\ncat '{events}'\n",
            runs = self.runs.display(),
            stdin = self.stdin.display(),
            events = events_path.display(),
        );
        fs::write(&script_path, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&script_path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&script_path, perms).unwrap();
        }
        set_command_override(Some(vec![script_path.to_string_lossy().into_owned()]));
    }
}

fn claude_stream_events(session: &str, text: &str) -> Vec<Value> {
    vec![
        json!({"type": "system", "subtype": "init", "session_id": session, "tools": []}),
        json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}}),
        json!({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}),
        json!({"type": "result", "subtype": "success", "is_error": false, "result": text, "session_id": session}),
    ]
}

fn brief_json(purpose: &str) -> String {
    json!({
        "purpose": purpose,
        "inputs": [{"name": "a", "meaning": "first addend", "source": "param: number"}],
        "outputs": "A number.",
        "sideEffects": [],
        "steps": ["Call helper(a)", "Add b"],
        "caveats": [],
        "citations": [{"file": "src/math.ts", "startLine": 3, "endLine": 5, "label": "source"}],
        "confidence": "high"
    })
    .to_string()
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

#[test]
fn localized_explain_journals_cache_per_language() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();

    let base_hash = {
        let conn = open_db(&fx.db).unwrap();
        node_content_hash(&conn, &fx.root, "fn:add").unwrap()
    };

    // --- 1. English (legacy) explain stores the plain content hash ---
    fake.use_events(&claude_stream_events("sess-en-1", &brief_json("Adds two numbers.")));
    let en_events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = en_events.clone();
    let en = explain_target_localized(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        None,
        None,
        false,
        "req-en-1",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    assert_eq!(fake.run_count(), 1);
    assert_eq!(en.content_hash, base_hash);
    assert!(en.fresh);
    assert_eq!(en.payload.purpose, "Adds two numbers.");
    let en_prompt = fake.stdin();
    assert!(!en_prompt.contains("Simplified Chinese"), "en prompt must not carry a language instruction:\n{en_prompt}");
    assert!(en_prompt.contains("## Output format (strict)"));
    // get_annotation (default en) stays fresh; requesting zh against the en row is stale.
    let en_fetched = get_annotation(&fx.db, &fx.root, "node", "fn:add").unwrap().unwrap();
    assert!(en_fetched.fresh);
    assert_eq!(en_fetched.id, en.id);
    let zh_look = get_annotation_localized(&fx.db, &fx.root, "node", "fn:add", Some("zh"))
        .unwrap()
        .unwrap();
    assert_eq!(zh_look.id, en.id);
    assert!(!zh_look.fresh, "an English annotation is not a fresh Chinese cache entry");

    // --- 2. Chinese explain regenerates with a zh prompt and stores "<hash>:zh" ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-zh-1", &brief_json("将两个数字相加。")));
    let zh_events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = zh_events.clone();
    let zh = explain_target_localized(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        None,
        Some("zh-CN"),
        false,
        "req-zh-1",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    assert_eq!(fake.run_count(), 2);
    assert_eq!(zh.content_hash, format!("{base_hash}:zh"));
    assert!(zh.fresh);
    assert_eq!(zh.payload.purpose, "将两个数字相加。");
    assert_ne!(zh.id, en.id);
    let zh_prompt = fake.stdin();
    for needle in ["Simplified Chinese", "简体中文", "Keep every JSON key", "\"sideEffects\""] {
        assert!(zh_prompt.contains(needle), "zh prompt missing {needle:?}:\n{zh_prompt}");
    }
    let evs = zh_events.lock().unwrap().clone();
    assert_eq!(evs.first().map(|e| e.event_type.as_str()), Some("status"));
    assert_eq!(evs.first().and_then(|e| e.message.as_deref()), Some("running agent"));
    assert_eq!(evs.last().map(|e| e.event_type.as_str()), Some("done"));

    // zh view is fresh; en view of the latest (zh) row is stale because the hash differs.
    let zh_fetched = get_annotation_localized(&fx.db, &fx.root, "node", "fn:add", Some("zh-hans"))
        .unwrap()
        .unwrap();
    assert!(zh_fetched.fresh);
    assert_eq!(zh_fetched.id, zh.id);
    let en_after_zh = get_annotation(&fx.db, &fx.root, "node", "fn:add").unwrap().unwrap();
    assert_eq!(en_after_zh.id, zh.id);
    assert!(!en_after_zh.fresh, "latest zh row is not a fresh English cache hit");

    // --- 3. Repeated zh explain hits the zh cache (agent not invoked) ---
    let cached_events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = cached_events.clone();
    let cached_zh = explain_target_localized(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        None,
        Some("zh"),
        false,
        "req-zh-2",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    assert_eq!(fake.run_count(), 2, "zh cache hit must not invoke the agent");
    assert_eq!(cached_zh.id, zh.id);
    let evs = cached_events.lock().unwrap().clone();
    assert_eq!(evs.len(), 2);
    assert_eq!(evs[0].message.as_deref(), Some("cached"));
    assert_eq!(evs[1].event_type, "done");

    // --- 4. Switching back to English regenerates the English annotation ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-en-2", &brief_json("Updated: adds two numbers.")));
    let en2 = explain_target_with_model(
        &fx.db,
        &fx.root,
        "node",
        "fn:add",
        "claude",
        None,
        false,
        "req-en-2",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_eq!(fake.run_count(), 3);
    assert_eq!(en2.content_hash, base_hash);
    assert_eq!(en2.payload.purpose, "Updated: adds two numbers.");
    assert_ne!(en2.id, en.id);
    assert_ne!(en2.id, zh.id);
    assert!(!fake.stdin().contains("Simplified Chinese"));
    let en2_fetched = get_annotation(&fx.db, &fx.root, "node", "fn:add").unwrap().unwrap();
    assert!(en2_fetched.fresh);
    assert_eq!(en2_fetched.id, en2.id);
    assert!(!get_annotation_localized(&fx.db, &fx.root, "node", "fn:add", Some("zh"))
        .unwrap()
        .unwrap()
        .fresh);
    // Both language rows stay in the DB (old rows are not deleted).
    assert_eq!(annotation_count(&fx.db, "node", "fn:add"), 3);
}

#[test]
fn localized_ask_injects_language_and_context_node() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();

    // --- 1. English ask with a different contextNodeId includes the extra symbol block ---
    fake.use_events(&claude_stream_events("sess-ctx-1", "It calls helper (src/math.ts:4)."));
    let result = ask_question_localized(
        &fx.db,
        &fx.root,
        None,
        "node",
        "fn:add",
        "How does add use helper?",
        "claude",
        None,
        None,
        Some("fn:helper"),
        "ask-ctx-1",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    assert_eq!(result.thread.target_kind, "node");
    assert_eq!(result.thread.target_id, "fn:add", "contextNodeId must not change the thread anchor");
    assert_eq!(result.reply.citations.len(), 1);
    let prompt = fake.stdin();
    let phrase = "The user is currently looking at this other symbol while continuing the conversation — use it if relevant:";
    for needle in [
        phrase,
        "helper (function, src/util.ts:1)",
        "Signature: export function helper(x: number): number",
        "Source (src/util.ts:1-3):",
        "return x * 2;",
        "## Question\nHow does add use helper?",
    ] {
        assert!(prompt.contains(needle), "ask prompt missing {needle:?}:\n{prompt}");
    }
    assert!(!prompt.contains("Simplified Chinese"), "en ask must not carry language instruction:\n{prompt}");
    let thread_id = result.thread.id.clone();

    // --- 2. contextNodeId equal to the thread target is ignored ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-ctx-1", "Answer two."));
    ask_question_localized(
        &fx.db,
        &fx.root,
        Some(&thread_id),
        "node",
        "fn:add",
        "What are its arguments?",
        "claude",
        None,
        None,
        Some("fn:add"),
        "ask-ctx-2",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    let prompt = fake.stdin();
    assert!(!prompt.contains("currently looking at"), "same-as-target context must be ignored:\n{prompt}");
    assert!(!prompt.contains("helper (function, src/util.ts:1)"), "{prompt}");

    // --- 3. Missing / blank contextNodeId is ignored silently ---
    for (i, ctx) in [Some("node:does-not-exist"), Some("   "), None].into_iter().enumerate() {
        fake.clear_capture();
        fake.use_events(&claude_stream_events("sess-ctx-1", "Answer three."));
        ask_question_localized(
            &fx.db,
            &fx.root,
            Some(&thread_id),
            "node",
            "fn:add",
            &format!("Follow-up {i}?"),
            "claude",
            None,
            None,
            ctx,
            &format!("ask-ctx-missing-{i}"),
            &|_ev: AskEvent| {},
        )
        .unwrap();
        let prompt = fake.stdin();
        assert!(!prompt.contains("currently looking at"), "missing/blank context must be ignored:\n{prompt}");
    }
    let (t, msgs) = get_thread(&fx.db, &thread_id).unwrap();
    assert_eq!(t.target_id, "fn:add");
    assert_eq!(msgs.len(), 10, "5 questions + 5 replies persisted");

    // --- 4. Chinese ask (zh-CN) adds the language instruction plus context symbol ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-ask-zh", "它通过 helper 计算 (src/math.ts:4)。"));
    let zh_result = ask_question_localized(
        &fx.db,
        &fx.root,
        None,
        "node",
        "fn:add",
        "它做什么？",
        "claude",
        None,
        Some("zh-CN"),
        Some("fn:helper"),
        "ask-zh-1",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    assert_eq!(zh_result.thread.target_kind, "node");
    assert_eq!(zh_result.thread.target_id, "fn:add");
    assert_eq!(zh_result.reply.citations.len(), 1);
    assert_eq!(zh_result.reply.citations[0].file.as_deref(), Some("src/math.ts"));
    let zh_prompt = fake.stdin();
    for needle in [
        "Write the answer in Simplified Chinese",
        "简体中文",
        "file:line",
        phrase,
        "helper (function, src/util.ts:1)",
        "return x * 2;",
        "## Question\n它做什么？",
    ] {
        assert!(zh_prompt.contains(needle), "zh ask prompt missing {needle:?}:\n{zh_prompt}");
    }
    let lang_at = zh_prompt.find("Simplified Chinese").unwrap();
    let ctx_at = zh_prompt.find(phrase).unwrap();
    assert!(lang_at < ctx_at, "language instruction precedes the extra context block");

    // --- 5. Folder-targeted thread can also carry a context node ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-folder-ctx", "Folder answer."));
    let folder_result = ask_question_localized(
        &fx.db,
        &fx.root,
        None,
        "folder",
        "src",
        "Where is helper used?",
        "claude",
        None,
        None,
        Some("fn:helper"),
        "ask-folder-ctx",
        &|_ev: AskEvent| {},
    )
    .unwrap();
    assert_eq!(folder_result.thread.target_kind, "folder");
    assert_eq!(folder_result.thread.target_id, "src");
    let folder_prompt = fake.stdin();
    assert!(folder_prompt.contains("Target: folder `src`"), "{folder_prompt}");
    assert!(folder_prompt.contains(phrase), "{folder_prompt}");
    assert!(folder_prompt.contains("helper (function, src/util.ts:1)"), "{folder_prompt}");
}

#[test]
fn explain_change_streams_saves_and_caches_per_language() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();
    let target_id = format!("{}::fn:add", fx.root.display());
    let context_text = "Changed symbol: add (function)\nQualified name: add\nLocation: src/math.ts:3-5\nChange kind: modified (additions: 1, deletions: 1)\n\n## Condensed diff\n ctx export function add(a: number, b: number): number {\n-del   return helper(a) + b;\n+add   return helper(a) + b + 1;\n ctx }\n";
    let change_hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    let brief_with_citations = json!({
        "purpose": "Adds one to the sum after helper doubles the first argument.",
        "inputs": [{"name": "a", "meaning": "first addend", "source": "param: number"}],
        "outputs": "The sum plus one.",
        "sideEffects": [],
        "steps": ["Call helper(a)", "Add b and one"],
        "caveats": ["No overflow checks"],
        "citations": [
            {"file": "src/math.ts", "startLine": 3, "endLine": 5, "label": "modified function"},
            {"file": "src/does-not-exist.ts", "startLine": 1, "endLine": 2, "label": "missing file"}
        ],
        "confidence": "high"
    })
    .to_string();

    // --- 1. English change explain streams, saves target_kind "change"/kind "change_brief" ---
    fake.use_events(&claude_stream_events("sess-change-en-1", &brief_with_citations));
    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let en = explain_change(
        &fx.db,
        &fx.root,
        &target_id,
        change_hash,
        context_text,
        "claude",
        Some(" sonnet "),
        None,
        false,
        "req-change-en-1",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    let evs = events.lock().unwrap().clone();
    assert_eq!(fake.run_count(), 1);
    assert_eq!(evs.first().map(|e| e.event_type.as_str()), Some("status"));
    assert_eq!(evs.first().and_then(|e| e.message.as_deref()), Some("running agent"));
    assert!(evs.iter().any(|e| e.event_type == "chunk"), "expected streamed chunk");
    assert_eq!(evs.last().map(|e| e.event_type.as_str()), Some("done"));
    assert_eq!(evs.last().and_then(|e| e.record.as_ref().map(|r| &r.id)), Some(&en.id));
    assert_eq!(en.target_kind, "change");
    assert_eq!(en.kind, "change_brief");
    assert_eq!(en.target_id, target_id);
    assert_eq!(en.content_hash, change_hash);
    assert_eq!(en.agent, "claude");
    assert_eq!(en.model.as_deref(), Some("sonnet"));
    assert!(en.fresh);
    assert_eq!(en.payload.purpose, "Adds one to the sum after helper doubles the first argument.");
    // Citations validated against the passed root: valid worktree file kept, missing dropped.
    assert_eq!(en.payload.citations.len(), 1);
    assert_eq!(en.payload.citations[0].file.as_deref(), Some("src/math.ts"));
    let prompt = fake.stdin();
    for needle in [
        "Explain this code change for a human reviewer",
        "what changed and why it matters",
        "steps: the key changes",
        "risks, behaviour changes, things to test",
        "affected callers",
        "## Output format (strict)",
        "\"citations\"",
        context_text.trim(),
    ] {
        assert!(prompt.contains(needle), "change prompt missing {needle:?}:\n{prompt}");
    }
    assert!(!prompt.contains("Simplified Chinese"));

    // Freshness per language: en fresh, zh stale (different effective hash).
    let got_en = get_change_annotation(&fx.db, &target_id, change_hash, None)
        .unwrap()
        .unwrap();
    assert!(got_en.fresh);
    assert_eq!(got_en.id, en.id);
    let got_zh_before = get_change_annotation(&fx.db, &target_id, change_hash, Some("zh"))
        .unwrap()
        .unwrap();
    assert_eq!(got_zh_before.id, en.id);
    assert!(!got_zh_before.fresh);

    // Cached en explain does not invoke the agent.
    let cached_events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = cached_events.clone();
    let cached = explain_change(
        &fx.db,
        &fx.root,
        &target_id,
        change_hash,
        context_text,
        "claude",
        None,
        Some("en"),
        false,
        "req-change-en-2",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    assert_eq!(cached.id, en.id);
    assert_eq!(fake.run_count(), 1, "cached change explain must not run the agent");
    let evs = cached_events.lock().unwrap().clone();
    assert_eq!(evs.len(), 2);
    assert_eq!(evs[0].message.as_deref(), Some("cached"));
    assert_eq!(evs[1].event_type, "done");

    // Different content hash makes the stored annotation stale (still returned with fresh=false).
    let stale = get_change_annotation(&fx.db, &target_id, "different-hash", Some("en"))
        .unwrap()
        .unwrap();
    assert_eq!(stale.id, en.id);
    assert!(!stale.fresh);

    // --- 2. Chinese change explain stores "<hash>:zh" and uses the zh prompt ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-change-zh-1", &brief_json("在 helper 之后将结果加一。")));
    let zh = explain_change(
        &fx.db,
        &fx.root,
        &target_id,
        change_hash,
        context_text,
        "claude",
        None,
        Some("zh-CN"),
        false,
        "req-change-zh-1",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_eq!(fake.run_count(), 2);
    assert_eq!(zh.target_kind, "change");
    assert_eq!(zh.kind, "change_brief");
    assert_eq!(zh.content_hash, format!("{change_hash}:zh"));
    assert!(zh.fresh);
    assert_eq!(zh.payload.purpose, "在 helper 之后将结果加一。");
    assert_ne!(zh.id, en.id);
    let zh_prompt = fake.stdin();
    for needle in [
        "Simplified Chinese",
        "简体中文",
        "Keep every JSON key",
        "Explain this code change for a human reviewer",
        context_text.trim(),
    ] {
        assert!(zh_prompt.contains(needle), "zh change prompt missing {needle:?}:\n{zh_prompt}");
    }
    assert!(
        zh_prompt.find("Simplified Chinese").unwrap() < zh_prompt.find("## Output format (strict)").unwrap()
    );

    let got_zh = get_change_annotation(&fx.db, &target_id, change_hash, Some("zh"))
        .unwrap()
        .unwrap();
    assert!(got_zh.fresh);
    assert_eq!(got_zh.id, zh.id);
    // Latest row is now zh: en lookup sees a hash mismatch -> stale (same latest-row semantics).
    let got_en_after_zh = get_change_annotation(&fx.db, &target_id, change_hash, Some("en"))
        .unwrap()
        .unwrap();
    assert_eq!(got_en_after_zh.id, zh.id);
    assert!(!got_en_after_zh.fresh);

    // --- 3. force=true regenerates even when fresh ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events("sess-change-zh-2", &brief_json("再次解释这次修改。")));
    let forced = explain_change(
        &fx.db,
        &fx.root,
        &target_id,
        change_hash,
        context_text,
        "claude",
        None,
        Some("zh"),
        true,
        "req-change-zh-2",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_eq!(fake.run_count(), 3);
    assert_ne!(forced.id, zh.id);
    assert_eq!(forced.content_hash, format!("{change_hash}:zh"));
    assert!(forced.fresh);
    let latest = get_change_annotation(&fx.db, &target_id, change_hash, Some("zh"))
        .unwrap()
        .unwrap();
    assert_eq!(latest.id, forced.id);
    assert!(latest.fresh);

    // No annotation for an unknown target.
    assert!(get_change_annotation(&fx.db, &format!("{target_id}::missing"), change_hash, None)
        .unwrap()
        .is_none());
}

#[test]
fn explain_change_set_streams_saves_caches_and_localizes() {
    let fx = setup_fixture();
    let fake = FakeAgent::new();
    let target_id = format!("{}::PR", fx.root.canonicalize().unwrap().display());
    let context_text = "Pull request / change set overview context\nBranch: agent/feature\nBase: main (merge-base f671df9)\nHEAD: 6144cc4\nFiles changed: 2\nSymbols changed: 2 (1 added, 1 modified, 0 deleted)\n\n## Changed files (2)\n- [modified] src/math.ts (+1 -1)\n- [added] src/new.ts (+3 -0)\n\n## Changed symbols\n### src/math.ts\n- [modified] function add (src/math.ts:3) +1 -1\n### src/new.ts\n- [added] function fresh (src/new.ts:1) +3 -0\n\n## Condensed diffs\n### [modified] function add (src/math.ts:3)\n-  return helper(a) + b;\n+  return helper(a) + b + 1;\n";
    let hash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    let set_brief = json!({
        "purpose": "Adds one to the sum computed by add and introduces a fresh helper.",
        "inputs": [],
        "outputs": "A PR that changes arithmetic behaviour and exports a new helper.",
        "sideEffects": ["add() results increase by one"],
        "steps": ["Update add() to return helper(a) + b + 1", "Add fresh() in src/new.ts"],
        "caveats": ["Callers relying on the old sum will see different results", "Update tests"],
        "citations": [
            {"file": "src/math.ts", "startLine": 3, "endLine": 5, "label": "add implementation"},
            {"file": "src/missing.ts", "startLine": 1, "endLine": 2, "label": "bogus file"}
        ],
        "confidence": "high"
    })
    .to_string();

    // --- 1. English overview: streaming, saved fields, citations validated against worktree root ---
    fake.use_events(&claude_stream_events("sess-set-en-1", &set_brief));
    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let en = explain_change_set(
        &fx.db,
        &fx.root,
        &target_id,
        hash,
        context_text,
        "claude",
        Some(" sonnet "),
        None,
        false,
        "req-set-en-1",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    let evs = events.lock().unwrap().clone();
    assert_eq!(fake.run_count(), 1);
    assert_eq!(evs.first().map(|e| e.event_type.as_str()), Some("status"));
    assert_eq!(evs.first().and_then(|e| e.message.as_deref()), Some("running agent"));
    assert!(evs.iter().any(|e| e.event_type == "chunk"), "expected streamed chunk");
    assert_eq!(evs.last().map(|e| e.event_type.as_str()), Some("done"));
    assert_eq!(
        evs.last().and_then(|e| e.record.as_ref().map(|r| &r.id)),
        Some(&en.id)
    );
    assert_eq!(en.target_kind, "change_set");
    assert_eq!(en.kind, "change_set_brief");
    assert_eq!(en.target_id, target_id);
    assert_eq!(en.content_hash, hash);
    assert_eq!(en.agent, "claude");
    assert_eq!(en.model.as_deref(), Some("sonnet"));
    assert!(en.fresh);
    assert_eq!(
        en.payload.purpose,
        "Adds one to the sum computed by add and introduces a fresh helper."
    );
    assert_eq!(en.payload.steps.len(), 2);
    assert_eq!(en.payload.caveats.len(), 2);
    assert_eq!(en.payload.citations.len(), 1, "missing file citation dropped");
    assert_eq!(en.payload.citations[0].file.as_deref(), Some("src/math.ts"));
    let prompt = fake.stdin();
    for needle in [
        "Explain this pull request / change set for a human reviewer",
        "overall purpose — what this PR does and why",
        "at a level a reviewer can hold in their head",
        "grouped by area, not every tiny symbol",
        "risks, things to double-check, suggested testing",
        "Cite files relative to the worktree root",
        "## Output format (strict)",
        "\"purpose\"",
        "\"steps\"",
        "\"caveats\"",
        context_text.trim(),
    ] {
        assert!(prompt.contains(needle), "change-set prompt missing {needle:?}:\n{prompt}");
    }
    assert!(!prompt.contains("Simplified Chinese"));

    // Freshness per language + cached hit (agent not invoked again).
    let got_en = get_change_set_annotation(&fx.db, &target_id, hash, None)
        .unwrap()
        .unwrap();
    assert!(got_en.fresh);
    assert_eq!(got_en.id, en.id);
    let got_zh_before = get_change_set_annotation(&fx.db, &target_id, hash, Some("zh"))
        .unwrap()
        .unwrap();
    assert_eq!(got_zh_before.id, en.id);
    assert!(!got_zh_before.fresh);

    let cached_events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = cached_events.clone();
    let cached = explain_change_set(
        &fx.db,
        &fx.root,
        &target_id,
        hash,
        context_text,
        "claude",
        None,
        Some("en"),
        false,
        "req-set-en-2",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .unwrap();
    assert_eq!(cached.id, en.id);
    assert_eq!(fake.run_count(), 1, "cached overview must not run the agent");
    let evs = cached_events.lock().unwrap().clone();
    assert_eq!(evs.len(), 2);
    assert_eq!(evs[0].message.as_deref(), Some("cached"));
    assert_eq!(evs[1].event_type, "done");

    // Different hash makes the stored overview stale.
    let stale = get_change_set_annotation(&fx.db, &target_id, "different-hash", Some("en"))
        .unwrap()
        .unwrap();
    assert_eq!(stale.id, en.id);
    assert!(!stale.fresh);

    // --- 2. Chinese overview stores "<hash>:zh" and uses the zh prompt ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events(
        "sess-set-zh-1",
        &brief_json("这个 PR 给 add 的结果加一，并新增 fresh 辅助函数。"),
    ));
    let zh = explain_change_set(
        &fx.db,
        &fx.root,
        &target_id,
        hash,
        context_text,
        "claude",
        None,
        Some("zh-CN"),
        false,
        "req-set-zh-1",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_eq!(fake.run_count(), 2);
    assert_eq!(zh.target_kind, "change_set");
    assert_eq!(zh.kind, "change_set_brief");
    assert_eq!(zh.content_hash, format!("{hash}:zh"));
    assert!(zh.fresh);
    assert_eq!(zh.payload.purpose, "这个 PR 给 add 的结果加一，并新增 fresh 辅助函数。");
    assert_ne!(zh.id, en.id);
    let zh_prompt = fake.stdin();
    for needle in [
        "Simplified Chinese",
        "简体中文",
        "Keep every JSON key",
        "Explain this pull request / change set for a human reviewer",
        context_text.trim(),
    ] {
        assert!(zh_prompt.contains(needle), "zh change-set prompt missing {needle:?}:\n{zh_prompt}");
    }
    assert!(
        zh_prompt.find("Simplified Chinese").unwrap()
            < zh_prompt.find("## Output format (strict)").unwrap()
    );
    let got_zh = get_change_set_annotation(&fx.db, &target_id, hash, Some("zh"))
        .unwrap()
        .unwrap();
    assert!(got_zh.fresh);
    assert_eq!(got_zh.id, zh.id);
    let got_en_after_zh = get_change_set_annotation(&fx.db, &target_id, hash, Some("en"))
        .unwrap()
        .unwrap();
    assert_eq!(got_en_after_zh.id, zh.id);
    assert!(!got_en_after_zh.fresh);

    // --- 3. force=true regenerates even when fresh ---
    fake.clear_capture();
    fake.use_events(&claude_stream_events(
        "sess-set-zh-2",
        &brief_json("再次解释整个修改集。"),
    ));
    let forced = explain_change_set(
        &fx.db,
        &fx.root,
        &target_id,
        hash,
        context_text,
        "claude",
        None,
        Some("zh"),
        true,
        "req-set-zh-2",
        &|_ev: ExplainEvent| {},
    )
    .unwrap();
    assert_eq!(fake.run_count(), 3);
    assert_ne!(forced.id, zh.id);
    assert_eq!(forced.content_hash, format!("{hash}:zh"));
    assert!(forced.fresh);
    let latest = get_change_set_annotation(&fx.db, &target_id, hash, Some("zh"))
        .unwrap()
        .unwrap();
    assert_eq!(latest.id, forced.id);
    assert!(latest.fresh);

    // No annotation for an unknown target.
    assert!(
        get_change_set_annotation(&fx.db, &format!("{target_id}::missing"), hash, None)
            .unwrap()
            .is_none()
    );
}
