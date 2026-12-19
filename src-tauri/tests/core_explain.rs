//! Cross-crate integration: index a real TS fixture with `wecode-core`, then run
//! `wecode-explain` briefs / Q&A against the same SQLite file using a fake agent CLI.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use wecode_explain::agents::set_command_override;
use wecode_explain::{
    ask_question, delete_thread, explain_target, get_annotation, get_thread, list_threads,
    AskEvent, ExplainEvent,
};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

fn write_events(dir: &Path, events: &[Value]) -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let path = dir.join(format!("events_{n}.jsonl"));
    let mut content = String::new();
    for ev in events {
        content.push_str(&serde_json::to_string(ev).unwrap());
        content.push('\n');
    }
    fs::write(&path, content).unwrap();
    path
}

/// Installs a fake `claude` CLI that drains stdin and prints the given JSONL events.
fn install_fake_claude(dir: &Path, events: &[Value]) -> PathBuf {
    let events_path = write_events(dir, events);
    let runs_path = dir.join(format!("runs_{}.log", COUNTER.fetch_add(1, Ordering::SeqCst)));
    let script_path = dir.join(format!("fake_claude_{}.sh", COUNTER.fetch_add(1, Ordering::SeqCst)));
    let body = format!(
        "#!/bin/sh\necho run >> '{runs}'\ncat > /dev/null\ncat '{events}'\n",
        runs = runs_path.display(),
        events = events_path.display()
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
    runs_path
}

fn claude_events(session: &str, text: &str) -> Vec<Value> {
    vec![
        json!({"type": "system", "subtype": "init", "session_id": session, "tools": []}),
        json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}}),
        json!({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}),
        json!({"type": "result", "subtype": "success", "is_error": false, "result": text, "session_id": session}),
    ]
}

fn brief_json(purpose: &str, file: &str, start: u32, end: u32) -> String {
    json!({
        "purpose": purpose,
        "inputs": [{"name": "a", "meaning": "first addend", "source": "number"}],
        "outputs": "A number.",
        "sideEffects": [],
        "steps": ["Call helper(a)", "Add b"],
        "caveats": ["None"],
        "citations": [{"file": file, "startLine": start, "endLine": end, "label": "source"}],
        "confidence": "high"
    })
    .to_string()
}

fn runs(path: &Path) -> usize {
    fs::read_to_string(path).map(|s| s.lines().count()).unwrap_or(0)
}

#[test]
fn index_then_explain_cache_staleness_and_threads() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("proj");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("src/math.ts"),
        "import { helper } from './util';\n\nexport function add(a: number, b: number): number {\n  return helper(a) + b;\n}\n",
    )
    .unwrap();
    fs::write(
        root.join("src/util.ts"),
        "export function helper(x: number): number {\n  return x * 2;\n}\n",
    )
    .unwrap();

    let db = tmp.path().join("graph.db");

    // --- 1. Index with the real core engine ---
    let progress_count = Arc::new(AtomicUsize::new(0));
    let pc = progress_count.clone();
    let summary = wecode_core::index_project(&root, &db, &move |_p| {
        pc.fetch_add(1, Ordering::SeqCst);
    })
    .expect("index_project");
    assert!(progress_count.load(Ordering::SeqCst) >= 3);
    assert_eq!(summary.files_indexed, 2, "summary: {summary:?}");
    assert!(summary.nodes >= 4, "summary: {summary:?}");
    assert!(wecode_core::has_index(&db));

    // Core graph sanity: add -> helper call edge across files.
    let add_hit = wecode_core::search_nodes(&db, "add", 10)
        .unwrap()
        .into_iter()
        .find(|h| h.node.name == "add" && h.node.kind == "function")
        .expect("function add indexed");
    let add_id = add_hit.node.id.clone();
    let detail = wecode_core::get_node(&db, &root, &add_id).unwrap();
    assert!(detail.code.contains("helper(a) + b"));
    let helper_id = detail
        .outgoing
        .iter()
        .find(|r| r.edge.kind == "calls" && r.node.name == "helper")
        .expect("add calls helper across files")
        .node
        .id
        .clone();

    let helper_hit = wecode_core::search_nodes(&db, "helper", 10)
        .unwrap()
        .into_iter()
        .find(|h| h.node.name == "helper")
        .expect("helper indexed");
    assert_eq!(helper_hit.node.id, helper_id);

    // --- 2. Explain the `add` node with a fake claude CLI ---
    let fake_dir = tmp.path().join("fake");
    fs::create_dir_all(&fake_dir).unwrap();
    let brief_add = brief_json("Adds a doubled a to b.", "src/math.ts", 3, 99);
    let runs_path = install_fake_claude(&fake_dir, &claude_events("sess-1", &brief_add));

    let events: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let record = explain_target(
        &db,
        &root,
        "node",
        &add_id,
        "claude",
        false,
        "req-1",
        &move |ev: ExplainEvent| sink.lock().unwrap().push(ev),
    )
    .expect("explain_target");
    let events = events.lock().unwrap().clone();
    assert_eq!(events.first().map(|e| e.event_type.as_str()), Some("status"));
    assert_eq!(events.last().map(|e| e.event_type.as_str()), Some("done"));
    assert_eq!(events.last().unwrap().record.as_ref().map(|r| &r.id), Some(&record.id));

    assert!(record.fresh);
    assert_eq!(record.kind, "brief");
    assert_eq!(record.target_kind, "node");
    assert_eq!(record.agent, "claude");
    assert_eq!(record.payload.purpose, "Adds a doubled a to b.");
    assert_eq!(record.payload.confidence, "high");
    assert_eq!(record.payload.citations.len(), 1);
    // Citation lines are clamped to the file's length (5 lines).
    assert_eq!(record.payload.citations[0].file.as_deref(), Some("src/math.ts"));
    assert_eq!(record.payload.citations[0].end_line, Some(5));
    assert_eq!(runs(&runs_path), 1);

    // --- 3. Second call is served from cache (agent not invoked again) ---
    let events2: Arc<Mutex<Vec<ExplainEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink2 = events2.clone();
    let cached = explain_target(
        &db,
        &root,
        "node",
        &add_id,
        "claude",
        false,
        "req-2",
        &move |ev: ExplainEvent| sink2.lock().unwrap().push(ev),
    )
    .unwrap();
    assert_eq!(cached.id, record.id);
    assert_eq!(runs(&runs_path), 1, "cache hit must not run the agent");
    let events2 = events2.lock().unwrap().clone();
    assert_eq!(events2.len(), 2);
    assert_eq!(events2[0].message.as_deref(), Some("cached"));
    assert_eq!(events2[1].event_type, "done");

    let fetched = get_annotation(&db, &root, "node", &add_id).unwrap().unwrap();
    assert!(fetched.fresh);
    assert_eq!(fetched.id, record.id);

    // --- 4. Explain helper + the `src` folder ---
    let brief_helper = brief_json("Doubles its argument.", "src/util.ts", 1, 3);
    install_fake_claude(&fake_dir, &claude_events("sess-2", &brief_helper));
    let helper_record = explain_target(
        &db, &root, "node", &helper_id, "claude", false, "req-3", &|_| {},
    )
    .unwrap();
    assert!(helper_record.fresh);

    let brief_folder = brief_json("Math helpers.", "src/math.ts", 1, 5);
    install_fake_claude(&fake_dir, &claude_events("sess-3", &brief_folder));
    let folder_record = explain_target(
        &db, &root, "folder", "src", "claude", false, "req-4", &|_| {},
    )
    .unwrap();
    assert_eq!(folder_record.kind, "folder_summary");
    assert_eq!(folder_record.target_id, "src");
    assert!(folder_record.fresh);

    // --- 5. Edit util.ts, reindex: helper + folder become stale, add stays fresh ---
    fs::write(
        root.join("src/util.ts"),
        "export function helper(x: number): number {\n  return x * 3;\n}\n",
    )
    .unwrap();
    wecode_core::index_project(&root, &db, &|_| {}).expect("reindex");

    let add_after = get_annotation(&db, &root, "node", &add_id).unwrap().unwrap();
    assert!(add_after.fresh, "add's own source did not change");
    let helper_after = get_annotation(&db, &root, "node", &helper_id).unwrap().unwrap();
    assert!(!helper_after.fresh, "helper's source changed -> stale");
    let folder_after = get_annotation(&db, &root, "folder", "src").unwrap().unwrap();
    assert!(!folder_after.fresh, "folder content changed -> stale");

    // --- 6. Ask a follow-up question (new thread) ---
    let answer = "add doubles a through helper, then adds b [src/math.ts:4].";
    install_fake_claude(&fake_dir, &claude_events("sess-ask-1", answer));
    let ask_events: Arc<Mutex<Vec<AskEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink3 = ask_events.clone();
    let answer_text = answer.to_string();
    let result = ask_question(
        &db,
        &root,
        None,
        "node",
        &add_id,
        "What does add actually compute?",
        "claude",
        "req-ask-1",
        &move |ev: AskEvent| sink3.lock().unwrap().push(ev),
    )
    .expect("ask_question");
    assert_eq!(result.reply.role, "assistant");
    assert_eq!(result.reply.content, answer_text);
    assert_eq!(result.reply.citations.len(), 1);
    assert_eq!(result.reply.citations[0].file.as_deref(), Some("src/math.ts"));
    assert_eq!(result.thread.target_id, add_id);
    let ask_events = ask_events.lock().unwrap().clone();
    assert_eq!(ask_events.last().map(|e| e.event_type.as_str()), Some("done"));

    let threads = list_threads(&db, "node", &add_id).unwrap();
    assert_eq!(threads.len(), 1);
    let (thread, messages) = get_thread(&db, &result.thread.id).unwrap();
    assert_eq!(thread.id, result.thread.id);
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].role, "user");
    assert_eq!(messages[1].role, "assistant");

    delete_thread(&db, &result.thread.id).unwrap();
    assert!(list_threads(&db, "node", &add_id).unwrap().is_empty());

    // Cleanup the global test hook.
    set_command_override(None);
}

/// Manual smoke test against a real installed coding-agent CLI (ignored by default).
/// Run with: `WECODE_REAL_AGENT=claude cargo test -p wecode --test core_explain real_agent_smoke -- --ignored --nocapture`
#[test]
#[ignore]
fn real_agent_smoke() {
    let agent = match std::env::var("WECODE_REAL_AGENT") {
        Ok(a) if !a.trim().is_empty() => a,
        _ => {
            eprintln!("WECODE_REAL_AGENT not set; skipping");
            return;
        }
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("proj");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("src/math.ts"),
        "import { helper } from './util';\n\nexport function add(a: number, b: number): number {\n  return helper(a) + b;\n}\n",
    )
    .unwrap();
    fs::write(
        root.join("src/util.ts"),
        "export function helper(x: number): number {\n  return x * 2;\n}\n",
    )
    .unwrap();
    let db = tmp.path().join("graph.db");
    wecode_core::index_project(&root, &db, &|_| {}).expect("index");
    let add_id = wecode_core::search_nodes(&db, "add", 10)
        .unwrap()
        .into_iter()
        .find(|h| h.node.name == "add" && h.node.kind == "function")
        .expect("add indexed")
        .node
        .id;

    let record = explain_target(&db, &root, "node", &add_id, &agent, false, "req-smoke", &|ev| {
        if ev.event_type == "status" {
            eprintln!("[status] {:?}", ev.message);
        }
    })
    .expect("real agent explain_target");
    eprintln!("=== BRIEF ({}) ===", agent);
    eprintln!("{}", serde_json::to_string_pretty(&record.payload).unwrap());
    assert!(!record.payload.purpose.trim().is_empty());
    assert!(record.fresh);
}
