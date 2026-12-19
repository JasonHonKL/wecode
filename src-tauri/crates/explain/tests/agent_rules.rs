//! Tests for agent-judged review rules (`run_agent_rule_check`) using a fake agent CLI.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::json;
use wecode_explain::agents::{cancel_request, set_command_override};
use wecode_explain::run_agent_rule_check;

static TEST_LOCK: Mutex<()> = Mutex::new(());
static SCRIPT_COUNTER: AtomicUsize = AtomicUsize::new(0);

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
    }

    fn use_text(&self, text: &str) {
        let n = SCRIPT_COUNTER.fetch_add(1, Ordering::SeqCst);
        let events_path = self.dir.path().join(format!("events_{n}.jsonl"));
        let events = [
            json!({"type": "system", "subtype": "init", "session_id": format!("sess-{n}"), "tools": []}),
            json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}}),
            json!({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}),
            json!({"type": "result", "subtype": "success", "is_error": false, "result": text, "session_id": format!("sess-{n}")}),
        ];
        let mut content = String::new();
        for ev in &events {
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

    fn install_sleep_script(&self, body: &str) {
        let n = SCRIPT_COUNTER.fetch_add(1, Ordering::SeqCst);
        let script_path = self.dir.path().join(format!("fake_cli_{n}.sh"));
        fs::write(&script_path, format!("#!/bin/sh\n{body}\n")).unwrap();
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

fn rules() -> Vec<(String, String)> {
    vec![
        ("r1".to_string(), "No console.log statements".to_string()),
        ("r2".to_string(), "Require a test for new functions".to_string()),
    ]
}

const DIFF_CTX: &str = "Base: main\nBranch: agent/x\nChanged files (1):\n- [modified] src/a.ts (+1 -0)\n\n## Unified diff\n+console.log(1);\n";

#[test]
fn agent_rule_check_parses_verdicts_and_prompt() {
    let fake = FakeAgent::new();
    let root = tempfile::tempdir().unwrap();
    let rules = rules();

    // --- valid JSON verdicts ---
    fake.use_text(r#"{"results":[{"id":"r1","status":"fail","reason":"Adds console.log."},{"id":"r2","status":"pass","reason":"Includes a test."}]}"#);
    let verdicts = run_agent_rule_check(root.path(), &rules, DIFF_CTX, "claude", None, None, "req-rules-1")
        .unwrap();
    assert_eq!(verdicts.len(), 2);
    assert_eq!(verdicts[0].id, "r1");
    assert_eq!(verdicts[0].status, "fail");
    assert_eq!(verdicts[0].reason, "Adds console.log.");
    assert_eq!(verdicts[1].id, "r2");
    assert_eq!(verdicts[1].status, "pass");
    assert_eq!(fake.run_count(), 1);
    let prompt = fake.stdin();
    for needle in [
        "project rules",
        "- [r1] No console.log statements",
        "- [r2] Require a test for new functions",
        "pass",
        "fail",
        "warn",
        "\"results\"",
        "no markdown fences",
        "Changed files (1):",
        "+console.log(1);",
    ] {
        assert!(prompt.contains(needle), "agent rule prompt missing {needle:?}:\n{prompt}");
    }
    assert!(!prompt.contains("Simplified Chinese"));

    // --- missing verdict -> warn for that rule only ---
    fake.clear_capture();
    fake.use_text(r#"{"results":[{"id":"r1","status":"pass","reason":"Clean."}]}"#);
    let verdicts = run_agent_rule_check(root.path(), &rules, DIFF_CTX, "claude", Some("haiku"), None, "req-rules-2")
        .unwrap();
    assert_eq!(verdicts[0].status, "pass");
    assert_eq!(verdicts[1].status, "warn");
    assert_eq!(verdicts[1].reason, "The agent did not return a verdict for this rule.");

    // --- garbage output -> all warn, does not error ---
    fake.clear_capture();
    fake.use_text("Looks fine to me, ship it!");
    let verdicts = run_agent_rule_check(root.path(), &rules, DIFF_CTX, "claude", None, None, "req-rules-3")
        .unwrap();
    assert_eq!(verdicts.len(), 2);
    assert!(verdicts
        .iter()
        .all(|v| v.status == "warn" && v.reason == "Could not read the agent's verdict."));

    // --- zh language instruction ---
    fake.clear_capture();
    fake.use_text(r#"{"results":[{"id":"r1","status":"pass","reason":"没有 console.log。"},{"id":"r2","status":"warn","reason":"需要人工确认测试。"}]}"#);
    let verdicts = run_agent_rule_check(root.path(), &rules, DIFF_CTX, "claude", None, Some("zh-CN"), "req-rules-zh")
        .unwrap();
    assert_eq!(verdicts[0].status, "pass");
    assert_eq!(verdicts[0].reason, "没有 console.log。");
    assert_eq!(verdicts[1].status, "warn");
    let zh_prompt = fake.stdin();
    for needle in [
        "Simplified Chinese",
        "简体中文",
        "`reason`",
        "\"pass\" | \"fail\" | \"warn\"",
        "- [r1] No console.log statements",
        DIFF_CTX.trim(),
    ] {
        assert!(zh_prompt.contains(needle), "zh rule prompt missing {needle:?}:\n{zh_prompt}");
    }

    // --- empty rules -> no agent run ---
    let runs_before = fake.run_count();
    let empty = run_agent_rule_check(root.path(), &[], DIFF_CTX, "claude", None, None, "req-rules-empty")
        .unwrap();
    assert!(empty.is_empty());
    assert_eq!(fake.run_count(), runs_before);

    // --- unknown agent -> clear error ---
    let err = run_agent_rule_check(root.path(), &rules, DIFF_CTX, "bogus", None, None, "req-bad-agent")
        .unwrap_err()
        .to_string();
    assert!(err.contains("unknown agent"), "{err}");
}

#[test]
fn agent_rule_check_can_be_cancelled_by_request_id() {
    let fake = FakeAgent::new();
    let root = tempfile::tempdir().unwrap();
    let rules = rules();
    fake.install_sleep_script(
        "cat >/dev/null\necho '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"sess-sleep\"}'\nsleep 30",
    );
    let request_id = "req-rules-cancel";
    let canceller = std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(150));
        cancel_request("req-rules-cancel");
    });
    let started = Instant::now();
    let err = run_agent_rule_check(root.path(), &rules, DIFF_CTX, "claude", None, None, request_id)
        .unwrap_err()
        .to_string();
    let elapsed = started.elapsed();
    canceller.join().unwrap();
    assert!(err.contains("cancelled"), "{err}");
    assert!(elapsed < Duration::from_secs(10), "cancel took too long: {elapsed:?}");
}
