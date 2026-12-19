//! End-to-end Learn module generation tests using a fake explain-crate CLI override.

use std::fs;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::json;
use wecode_explain::agents::{cancel_request, set_command_override};
use wecode_lib::learn::{generate_learn_module_core, LearnEvent, LearnEmit, LearnModule};

static TEST_LOCK: Mutex<()> = Mutex::new(());

struct ResetExplain;
impl Drop for ResetExplain {
    fn drop(&mut self) {
        set_command_override(None);
    }
}

fn write_script(dir: &std::path::Path, name: &str, body: &str) -> String {
    let path = dir.join(name);
    fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).unwrap();
    }
    path.to_string_lossy().to_string()
}

fn module_json() -> String {
    json!({
        "title": "Closures in JavaScript",
        "goal": "Build a small counter using a closure.",
        "minutes": 7,
        "steps": [
            {"heading": "Remember outer variables", "body": "Inner functions keep access to outer let bindings."},
            {"heading": "Return a function", "body": "The returned function can update the captured counter."},
            {"heading": "Test it", "body": "Call the returned function several times and observe the count."}
        ],
        "lab": {
            "title": "Counter lab",
            "fnName": "makeCounter",
            "intro": "Implement a counter that starts at zero.",
            "starter": "function makeCounter() {\n  // TODO: keep a count and return a function\n  return null;\n}",
            "tests": [
                {"name": "first call", "args": [], "expected": 1},
                {"name": "two counters independent", "args": [], "expected": 1}
            ],
            "hints": ["Use a variable in makeCounter.", "Return a function that increments it."],
            "solution": "function makeCounter() {\n  let n = 0;\n  return () => ++n;\n}"
        }
    })
    .to_string()
}

#[test]
fn learn_generation_streams_events_parses_module_and_prompts_agent() {
    let _lock: MutexGuard<'_, ()> = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _reset = ResetExplain;
    set_command_override(None);

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("learn-repo");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("src/counter.ts"),
        "export function makeCounter(): () => number {\n  let n = 0;\n  return () => ++n;\n}\n",
    )
    .unwrap();
    let db = tmp.path().join("graph.db");
    wecode_core::index_project(&root, &db, &|_| {}).unwrap();

    let capture = tmp.path().join("learn_prompt.txt");
    let reply = module_json();
    let (part1, part2) = reply.split_at(reply.len() / 2);
    let body = format!(
        "cat > '{capture}'\nprintf '%s\\n' '{sys}'\nprintf '%s\\n' '{d1}'\nprintf '%s\\n' '{d2}'\nprintf '%s\\n' '{assistant}'\nprintf '%s\\n' '{result}'\n",
        capture = capture.display(),
        sys = json!({"type": "system", "subtype": "init", "session_id": "sess-learn"}).to_string(),
        d1 = json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": part1}}}).to_string(),
        d2 = json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": part2}}}).to_string(),
        assistant = json!({"type": "assistant", "message": {"content": [{"type": "text", "text": reply}]}}).to_string(),
        result = json!({"type": "result", "subtype": "success", "is_error": false, "result": reply, "session_id": "sess-learn"}).to_string(),
    );
    let script = write_script(tmp.path(), "learn_fake.sh", &body);
    set_command_override(Some(vec![script]));

    let events: Arc<Mutex<Vec<LearnEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let emit: LearnEmit = Arc::new(move |ev| sink.lock().unwrap().push(ev));
    let module: LearnModule = generate_learn_module_core(
        &root,
        &db,
        "req-learn-1",
        "JavaScript closures",
        Some(&["Existing Lesson A".to_string(), "Existing Lesson B".to_string()]),
        "claude",
        Some(" haiku "),
        None,
        emit,
    )
    .unwrap();
    assert_eq!(module.title, "Closures in JavaScript");
    assert_eq!(module.goal, "Build a small counter using a closure.");
    assert_eq!(module.minutes, 7);
    assert_eq!(module.steps.len(), 3);
    let lab = module.lab.as_ref().expect("lab parsed");
    assert_eq!(lab.fn_name, "makeCounter");
    assert_eq!(lab.tests.len(), 2);
    assert_eq!(lab.hints.len(), 3);
    assert_eq!(lab.hints[2], "Break the problem into smaller steps.");

    let evs = events.lock().unwrap().clone();
    assert_eq!(evs.first().map(|e| e.event_type.as_str()), Some("status"));
    assert_eq!(evs.first().map(|e| e.request_id.as_str()), Some("req-learn-1"));
    assert_eq!(evs.first().and_then(|e| e.message.as_deref()), Some("planning lesson"));
    let streamed: String = evs
        .iter()
        .filter(|e| e.event_type == "chunk")
        .filter_map(|e| e.delta.clone())
        .collect();
    assert_eq!(streamed, reply);
    assert!(evs
        .iter()
        .filter(|e| e.event_type == "chunk")
        .all(|e| !e.delta.as_deref().unwrap_or("").is_empty()));
    let last = evs.last().unwrap();
    assert_eq!(last.event_type, "done");
    assert_eq!(last.request_id, "req-learn-1");
    assert_eq!(last.module.as_ref(), Some(&module));

    let prompt = fs::read_to_string(&capture).unwrap();
    for needle in [
        "You are a friendly tutor designing a very short, ADHD-friendly, interactive lesson for this app's Learn tab, grounded in the project above.",
        "Project: learn-repo",
        "Graph stats: 1 files, 2 nodes, 2 edges",
        "Indexed files (sample):",
        "- src/counter.ts",
        "- Existing Lesson A",
        "- Existing Lesson B",
        "Topic requested by the user: JavaScript closures",
        "\"fnName\"",
        "// TODO:",
        "exactly 3 progressive hints",
    ] {
        assert!(prompt.contains(needle), "learn prompt missing {needle:?}:\n{prompt}");
    }
    assert!(!prompt.contains("Simplified Chinese"));
}

#[test]
fn learn_generation_errors_on_invalid_output_and_supports_cancel() {
    let _lock: MutexGuard<'_, ()> = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _reset = ResetExplain;
    set_command_override(None);
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("proj");
    fs::create_dir_all(&root).unwrap();
    let db = tmp.path().join("graph.db");

    // Agent replies with plain text (non-JSON) -> invalid lesson error event + Err.
    let script = write_script(tmp.path(), "learn_garbage.sh", "cat >/dev/null\necho 'Sorry, no lesson JSON here.'");
    set_command_override(Some(vec![script]));
    let events: Arc<Mutex<Vec<LearnEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let emit: LearnEmit = Arc::new(move |ev| sink.lock().unwrap().push(ev));
    let err = generate_learn_module_core(
        &root,
        &db,
        "req-learn-bad",
        "Topic",
        None,
        "claude",
        None,
        None,
        emit,
    )
    .unwrap_err();
    assert_eq!(err, "The agent did not return a valid lesson.");
    let evs = events.lock().unwrap().clone();
    assert_eq!(evs.first().map(|e| e.event_type.as_str()), Some("status"));
    let last = evs.last().unwrap();
    assert_eq!(last.event_type, "error");
    assert_eq!(last.message.as_deref(), Some("The agent did not return a valid lesson."));

    // Cancellation via requestId (the same request_id passed to explain runner).
    let sleep_script = write_script(
        tmp.path(),
        "learn_sleep.sh",
        "cat >/dev/null\necho '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"s\"}'\nsleep 30",
    );
    set_command_override(Some(vec![sleep_script]));
    let request_id = "req-learn-cancel";
    let canceller = std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(150));
        wecode_lib::cancel_learn_generation("req-learn-cancel".to_string());
    });
    let started = Instant::now();
    let err = generate_learn_module_core(
        &root,
        &db,
        request_id,
        "Topic",
        None,
        "claude",
        None,
        None,
        Arc::new(|_| {}),
    )
    .unwrap_err();
    let elapsed = started.elapsed();
    canceller.join().unwrap();
    cancel_request("req-learn-cancel");
    assert!(err.contains("cancelled"), "{err}");
    assert!(elapsed < Duration::from_secs(10), "cancel took too long: {elapsed:?}");
}
