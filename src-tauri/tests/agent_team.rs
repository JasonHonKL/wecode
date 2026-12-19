//! End-to-end tests for the Agent team backend using fake worker scripts and a fake
//! explain-crate agent CLI override (no real CLIs or network).

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::json;
use wecode_explain::agents::set_command_override;
use wecode_lib::agents::{
    get_agent_run_log_core, is_worker_run_live, list_agent_runs_core, manager_chat_core,
    set_worker_command_override_for_tests, start_agent_run_core, stop_agent_run_core, AgentEvent,
    AgentRun, ManagerEvent, ManagerTurn,
};
use wecode_lib::rules::{save_rules, ReviewRule, ReviewRules};
use wecode_lib::worktree;

static TEST_LOCK: Mutex<()> = Mutex::new(());

struct Repo {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    db: PathBuf,
    data_dir: PathBuf,
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("git should run");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn setup_repo() -> Repo {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    fs::create_dir_all(root.join("src")).unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    git(&root, &["config", "user.email", "agent-team@example.com"]);
    git(&root, &["config", "user.name", "Agent Team Test"]);
    git(&root, &["config", "commit.gpgsign", "false"]);
    fs::write(
        root.join("src/lib.ts"),
        "export function hello(): string {\n  return \"hi\";\n}\n",
    )
    .unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "init"]);
    let db = tmp
        .path()
        .join("data")
        .join("projects")
        .join("project.db");
    fs::create_dir_all(db.parent().unwrap()).unwrap();
    let data_dir = tmp.path().join("app-data");
    Repo {
        _tmp: tmp,
        root,
        db,
        data_dir,
    }
}

fn write_script(dir: &Path, name: &str, body: &str) -> String {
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

struct WorkerReset;
impl Drop for WorkerReset {
    fn drop(&mut self) {
        set_worker_command_override_for_tests(None);
    }
}

struct ExplainReset;
impl Drop for ExplainReset {
    fn drop(&mut self) {
        set_command_override(None);
    }
}

fn wait_for_status(
    db: &Path,
    run_id: &str,
    want: &[&str],
    timeout: Duration,
) -> AgentRun {
    let started = Instant::now();
    loop {
        if let Some(run) = list_agent_runs_core(db)
            .into_iter()
            .find(|r| r.id == run_id)
        {
            if want.contains(&run.status.as_str()) {
                return run;
            }
        }
        assert!(started.elapsed() < timeout, "timed out waiting for {want:?} on {run_id}");
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn worker_run_lifecycle_persists_logs_and_applies_rules() {
    let _lock: MutexGuard<'_, ()> = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _worker_reset = WorkerReset;
    let repo = setup_repo();
    let events: Arc<Mutex<Vec<AgentEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let emit: wecode_lib::agents::AgentEmit = Arc::new(move |ev| sink.lock().unwrap().push(ev));

    // --- Successful fake worker: stdout lines, cwd file creation, stderr log ---
    let script = write_script(
        repo._tmp.path(),
        "worker_ok.sh",
        "echo \"hello from fake worker\"\necho \"second line\"\nprintf 'made by worker\\n' > worker-created.txt\necho \"some warning\" >&2\n",
    );
    set_worker_command_override_for_tests(Some(vec![script]));

    let run = start_agent_run_core(
        &repo.root,
        &repo.db,
        &repo.data_dir,
        "Create hello file",
        "Write worker-created.txt",
        Some("hello-work"),
        None,
        None,
        "claude",
        Some(" sonnet "),
        None,
        emit.clone(),
    )
    .unwrap();
    assert_eq!(run.status, "running");
    assert_eq!(run.title, "Create hello file");
    assert_eq!(run.prompt, "Write worker-created.txt");
    assert_eq!(run.agent, "claude");
    assert_eq!(run.model.as_deref(), Some("sonnet"));
    assert_eq!(run.branch, "agent/hello-work");
    assert_eq!(run.slug, "hello-work");
    assert!(run.created_at > 0 && run.started_at.is_some());
    let wt_path = PathBuf::from(&run.worktree_path);
    assert!(wt_path.starts_with(fs::canonicalize(&repo.root).unwrap().join(".worktrees")));
    assert!(wt_path.is_dir());
    {
        let evs = events.lock().unwrap();
        let first = evs.first().expect("status event");
        assert_eq!(first.event_type, "status");
        assert_eq!(first.run_id, run.id);
        assert_eq!(first.run.as_ref().map(|r| r.status.as_str()), Some("running"));
    }

    let done = wait_for_status(&repo.db, &run.id, &["succeeded", "failed", "cancelled"], Duration::from_secs(10));
    assert_eq!(done.status, "succeeded", "{done:?}");
    assert_eq!(done.exit_code, Some(0));
    assert!(done.finished_at.is_some());
    assert_eq!(done.error, None);
    let created = wt_path.join("worker-created.txt");
    assert_eq!(fs::read_to_string(&created).unwrap(), "made by worker\n");

    let evs = events.lock().unwrap().clone();
    let joined: String = evs
        .iter()
        .filter(|e| e.event_type == "chunk")
        .filter_map(|e| e.delta.clone())
        .collect();
    assert!(joined.contains("hello from fake worker"), "{joined}");
    assert!(joined.contains("second line"), "{joined}");
    assert!(evs.iter().all(|e| e.event_type != "chunk" || !e.delta.as_deref().unwrap_or("").is_empty()));
    let last = evs.last().expect("final event");
    assert_eq!(last.event_type, "done");
    assert_eq!(last.run.as_ref().map(|r| r.status.as_str()), Some("succeeded"));

    // Persisted metadata + raw log (stdout and stderr lines).
    let persisted = fs::read_to_string(format!("{}.agents.json", repo.db.display())).unwrap();
    assert!(persisted.contains(&run.id) && persisted.contains("succeeded"));
    let log = get_agent_run_log_core(&repo.data_dir, &run.id, None).unwrap();
    for needle in ["hello from fake worker", "second line", "some warning"] {
        assert!(log.contains(needle), "log missing {needle:?}:\n{log}");
    }

    // --- Agent rules block is sent to the CLI prompt, original prompt stays persisted ---
    let capture = repo._tmp.path().join("captured_prompt.txt");
    save_rules(
        &repo.db,
        &ReviewRules {
            rules: vec![
                ReviewRule {
                    id: "agent-tests".into(),
                    title: "Tests rule".into(),
                    kind: "agent".into(),
                    enabled: true,
                    pattern: None,
                    paths: None,
                    prompt: Some("Always include unit tests for new functions.".into()),
                    builtin: None,
                },
                ReviewRule {
                    id: "agent-off".into(),
                    title: "Disabled".into(),
                    kind: "agent".into(),
                    enabled: false,
                    pattern: None,
                    paths: None,
                    prompt: Some("Never appears.".into()),
                    builtin: None,
                },
                ReviewRule {
                    id: "pattern".into(),
                    title: "Pattern".into(),
                    kind: "no_pattern".into(),
                    enabled: true,
                    pattern: Some("console".into()),
                    paths: None,
                    prompt: None,
                    builtin: None,
                },
            ],
        },
    )
    .unwrap();
    let script = write_script(
        repo._tmp.path(),
        "worker_capture.sh",
        &format!("cat > '{}'\necho done\n", capture.display()),
    );
    set_worker_command_override_for_tests(Some(vec![script]));
    let ruled = start_agent_run_core(
        &repo.root,
        &repo.db,
        &repo.data_dir,
        "Rules run",
        "Original task prompt",
        Some("rules-run"),
        Some("feature/rules-run"),
        None,
        "claude",
        None,
        None,
        emit.clone(),
    )
    .unwrap();
    assert_eq!(ruled.branch, "feature/rules-run");
    assert_eq!(ruled.prompt, "Original task prompt");
    let ruled_done = wait_for_status(&repo.db, &ruled.id, &["succeeded", "failed"], Duration::from_secs(10));
    assert_eq!(ruled_done.status, "succeeded", "{ruled_done:?}");
    let sent = fs::read_to_string(&capture).unwrap();
    assert!(sent.contains("## Project rules — you must follow these\n- Always include unit tests for new functions.\n"), "{sent}");
    assert!(sent.contains("Original task prompt"), "{sent}");
    assert!(!sent.contains("Never appears."));
    assert!(!sent.contains("Pattern"));
    assert_eq!(ruled_done.prompt, "Original task prompt", "stored prompt stays clean");

    // --- Failing fake worker: exit code, error from last stderr line, error event ---
    let script = write_script(
        repo._tmp.path(),
        "worker_fail.sh",
        "echo \"partial failure output\"\necho \"boom: fake worker failed\" >&2\nexit 3",
    );
    set_worker_command_override_for_tests(Some(vec![script]));
    let failed = start_agent_run_core(
        &repo.root,
        &repo.db,
        &repo.data_dir,
        "Failing run",
        "This will fail",
        Some("fail-run"),
        None,
        None,
        "claude",
        None,
        None,
        emit.clone(),
    )
    .unwrap();
    let failed_done = wait_for_status(&repo.db, &failed.id, &["failed", "succeeded"], Duration::from_secs(10));
    assert_eq!(failed_done.status, "failed", "{failed_done:?}");
    assert_eq!(failed_done.exit_code, Some(3));
    assert_eq!(failed_done.error.as_deref(), Some("boom: fake worker failed"));
    let failed_log = get_agent_run_log_core(&repo.data_dir, &failed.id, None).unwrap();
    assert!(failed_log.contains("partial failure output") && failed_log.contains("boom: fake worker failed"));
    let error_ev = events
        .lock()
        .unwrap()
        .iter()
        .find(|e| e.run_id == failed.id && e.event_type == "error")
        .cloned()
        .expect("error event");
    assert!(error_ev.message.unwrap_or_default().contains("boom: fake worker failed"));
    assert_eq!(error_ev.run.map(|r| r.status), Some("failed".to_string()));

    // --- Stop cancels a sleeping worker ---
    let script = write_script(
        repo._tmp.path(),
        "worker_sleep.sh",
        "echo \"worker started\"\nsleep 30",
    );
    set_worker_command_override_for_tests(Some(vec![script]));
    let sleeping = start_agent_run_core(
        &repo.root,
        &repo.db,
        &repo.data_dir,
        "Sleeping run",
        "Sleep forever",
        Some("sleep-run"),
        None,
        None,
        "claude",
        None,
        None,
        emit.clone(),
    )
    .unwrap();
    // Wait until the worker printed its first line.
    let started = Instant::now();
    loop {
        if let Ok(log) = get_agent_run_log_core(&repo.data_dir, &sleeping.id, None) {
            if log.contains("worker started") {
                break;
            }
        }
        assert!(started.elapsed() < Duration::from_secs(10), "worker never started");
        std::thread::sleep(Duration::from_millis(25));
    }
    stop_agent_run_core(&repo.db, &sleeping.id, emit.clone()).unwrap();
    let cancelled = list_agent_runs_core(&repo.db)
        .into_iter()
        .find(|r| r.id == sleeping.id)
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert_eq!(cancelled.error, None);
    assert!(cancelled.finished_at.is_some());
    let cancel_done = events
        .lock()
        .unwrap()
        .iter()
        .find(|e| e.run_id == sleeping.id && e.event_type == "done")
        .cloned()
        .expect("cancelled done event");
    assert_eq!(cancel_done.run.map(|r| r.status), Some("cancelled".to_string()));
    let wait_dead = Instant::now();
    while is_worker_run_live(&sleeping.id) {
        assert!(wait_dead.elapsed() < Duration::from_secs(5), "cancelled worker thread did not finish");
        std::thread::sleep(Duration::from_millis(25));
    }
    // Stop is idempotent / unknown ids are a no-op.
    stop_agent_run_core(&repo.db, &sleeping.id, emit.clone()).unwrap();
    stop_agent_run_core(&repo.db, "run_unknown", emit.clone()).unwrap();

    // --- Spawn failure is graceful: failed run persisted + error event, no Err ---
    set_worker_command_override_for_tests(Some(vec![
        "/nonexistent/wecode-worker-cli".to_string()
    ]));
    let spawn_failed = start_agent_run_core(
        &repo.root,
        &repo.db,
        &repo.data_dir,
        "Spawn failure",
        "Will not spawn",
        Some("spawn-fail"),
        None,
        None,
        "claude",
        None,
        None,
        emit.clone(),
    )
    .unwrap();
    assert_eq!(spawn_failed.status, "failed");
    assert!(spawn_failed
        .error
        .as_deref()
        .unwrap_or("")
        .contains("Failed to start"));
    assert_eq!(spawn_failed.exit_code, None);
    assert!(list_agent_runs_core(&repo.db)
        .iter()
        .any(|r| r.id == spawn_failed.id && r.status == "failed"));

    // --- Reuse an existing owned worktree; reject invalid ownership / inputs ---
    let existing = worktree::create_agent_worktree(&repo.root, "reuse", "feature/reuse", None).unwrap();
    let count_before = worktree::list_worktrees(&repo.root).unwrap().len();
    let script = write_script(repo._tmp.path(), "worker_ok2.sh", "echo ok");
    set_worker_command_override_for_tests(Some(vec![script.clone()]));
    let reused = start_agent_run_core(
        &repo.root,
        &repo.db,
        &repo.data_dir,
        "Reuse worktree",
        "Do work",
        None,
        None,
        Some(&existing.relative_path),
        "claude",
        None,
        None,
        emit.clone(),
    )
    .unwrap();
    assert_eq!(reused.branch, "feature/reuse");
    assert_eq!(reused.slug, "reuse");
    assert_eq!(reused.worktree_path, fs::canonicalize(&existing.path).unwrap().to_string_lossy());
    let reused_done = wait_for_status(&repo.db, &reused.id, &["succeeded", "failed"], Duration::from_secs(10));
    assert_eq!(reused_done.status, "succeeded", "{reused_done:?}");
    assert_eq!(worktree::list_worktrees(&repo.root).unwrap().len(), count_before);

    let runs_before_errors = list_agent_runs_core(&repo.db).len();
    assert!(start_agent_run_core(
        &repo.root, &repo.db, &repo.data_dir, " ", "p", None, None, None, "claude", None, None, emit.clone()
    ).is_err());
    assert!(start_agent_run_core(
        &repo.root, &repo.db, &repo.data_dir, "t", "  ", None, None, None, "claude", None, None, emit.clone()
    ).is_err());
    assert!(start_agent_run_core(
        &repo.root, &repo.db, &repo.data_dir, "t", "p", None, None, None, "bogus", None, None, emit.clone()
    ).is_err());
    assert!(start_agent_run_core(
        &repo.root, &repo.db, &repo.data_dir, "t", "p", None, None, Some(&repo.root.to_string_lossy()), "claude", None, None, emit.clone()
    ).is_err());
    assert!(start_agent_run_core(
        &repo.root, &repo.db, &repo.data_dir, "t", "p", None, None, Some("."), "claude", None, None, emit.clone()
    ).is_err());
    assert_eq!(list_agent_runs_core(&repo.db).len(), runs_before_errors);
}

#[test]
fn runs_list_reconciles_stale_and_log_tail_clamps() {
    let _lock: MutexGuard<'_, ()> = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("data").join("proj.db");
    fs::create_dir_all(db.parent().unwrap()).unwrap();

    // Missing file -> empty list, no error.
    assert!(list_agent_runs_core(&db).is_empty());

    // Corrupt file -> tolerantly empty.
    let runs_path = format!("{}.agents.json", db.display());
    fs::write(&runs_path, "{not json").unwrap();
    assert!(list_agent_runs_core(&db).is_empty());

    let stale = AgentRun {
        id: "run_stale_1".into(),
        title: "Stale".into(),
        prompt: "p".into(),
        agent: "claude".into(),
        model: None,
        worktree_path: "/x".into(),
        branch: "agent/stale".into(),
        slug: "stale".into(),
        status: "running".into(),
        created_at: 100,
        started_at: Some(100),
        finished_at: None,
        exit_code: None,
        error: None,
    };
    let done = AgentRun {
        id: "run_done_1".into(),
        title: "Done".into(),
        prompt: "p".into(),
        agent: "codex".into(),
        model: None,
        worktree_path: "/y".into(),
        branch: "agent/done".into(),
        slug: "done".into(),
        status: "succeeded".into(),
        created_at: 200,
        started_at: Some(200),
        finished_at: Some(250),
        exit_code: Some(0),
        error: None,
    };
    fs::write(&runs_path, serde_json::to_string_pretty(&vec![stale, done]).unwrap()).unwrap();
    let runs = list_agent_runs_core(&db);
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0].id, "run_done_1", "sorted created_at desc");
    let reconciled = runs.iter().find(|r| r.id == "run_stale_1").unwrap();
    assert_eq!(reconciled.status, "failed");
    assert_eq!(reconciled.error.as_deref(), Some("Interrupted (app restarted)"));
    assert!(reconciled.finished_at.is_some());
    let persisted = fs::read_to_string(&runs_path).unwrap();
    assert!(persisted.contains("Interrupted (app restarted)"));

    // Log tail + maxChars clamping (default 20k, clamp 1000..=200000).
    let data_dir = tmp.path().join("data");
    let logs_dir = data_dir.join("agent-logs");
    fs::create_dir_all(&logs_dir).unwrap();
    let content = format!("{}TAIL-END", "A".repeat(2500));
    fs::write(logs_dir.join("run_tail.log"), &content).unwrap();
    let head = get_agent_run_log_core(&data_dir, "run_tail", Some(5000)).unwrap();
    assert_eq!(head, content);
    let clamped = get_agent_run_log_core(&data_dir, "run_tail", Some(10)).unwrap();
    let clamped_chars: Vec<char> = clamped.chars().collect();
    assert_eq!(clamped_chars.len(), 1000, "maxChars below 1000 clamps to 1000");
    assert!(clamped.ends_with("TAIL-END"));
    let clamped_high = get_agent_run_log_core(&data_dir, "run_tail", Some(500_000)).unwrap();
    assert_eq!(clamped_high, content);
    assert_eq!(get_agent_run_log_core(&data_dir, "missing_run", None).unwrap(), "");
    assert!(get_agent_run_log_core(&data_dir, "../escape", None).is_err());
    // Serialization camelCase for AgentRun.
    let v = serde_json::to_value(&runs[0]).unwrap();
    assert_eq!(v["id"], "run_done_1");
    assert_eq!(v["exitCode"], 0);
    assert_eq!(v["model"], serde_json::Value::Null);
    assert!(v.get("createdAt").is_some());
}

#[test]
fn manager_chat_parses_reply_streams_events_and_includes_rules() {
    let _lock: MutexGuard<'_, ()> = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _explain_reset = ExplainReset;
    let _worker_reset = WorkerReset;
    set_command_override(None);
    let repo = setup_repo();
    save_rules(
        &repo.db,
        &ReviewRules {
            rules: vec![ReviewRule {
                id: "manager-rule".into(),
                title: "Rule".into(),
                kind: "agent".into(),
                enabled: true,
                pattern: None,
                paths: None,
                prompt: Some("Respect rule X in all worker tasks.".into()),
                builtin: None,
            }],
        },
    )
    .unwrap();

    let capture = repo._tmp.path().join("manager_prompt.txt");
    let reply_json = r#"{"reply":"Plan ready.","tasks":[{"title":"Add widget","prompt":"Create widget.ts and test it.","slug":"add-widget","agent":"claude"},{"title":"No agent","prompt":"Refactor helper."}]}"#;
    let (part1, part2) = reply_json.split_at(reply_json.len() / 2);
    let body = format!(
        "cat > '{capture}'\nprintf '%s\\n' '{sys}'\nprintf '%s\\n' '{d1}'\nprintf '%s\\n' '{d2}'\nprintf '%s\\n' '{assistant}'\nprintf '%s\\n' '{result}'\n",
        capture = capture.display(),
        sys = json!({"type":"system","subtype":"init","session_id":"sess-mgr"}),
        d1 = json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":part1}}}),
        d2 = json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":part2}}}),
        assistant = json!({"type":"assistant","message":{"content":[{"type":"text","text":reply_json}]}}),
        result = json!({"type":"result","subtype":"success","is_error":false,"result":reply_json}),
    );
    // Single-quoted JSON in shell has no single quotes? JSON contains quotes only (no apostrophes).
    let script = write_script(repo._tmp.path(), "manager_fake.sh", &body);
    set_command_override(Some(vec![script]));

    let events: Arc<Mutex<Vec<ManagerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let emit: wecode_lib::agents::ManagerEmit = Arc::new(move |ev| sink.lock().unwrap().push(ev));
    let history = vec![
        ManagerTurn {
            role: "user".into(),
            content: "Earlier question".into(),
        },
        ManagerTurn {
            role: "manager".into(),
            content: "Earlier answer".into(),
        },
    ];
    let reply = manager_chat_core(
        &repo.root,
        &repo.db,
        "req-mgr-1",
        "Add a widget to the app",
        &history,
        "claude",
        Some(" haiku "),
        None,
        emit.clone(),
    )
    .unwrap();
    assert_eq!(reply.reply, "Plan ready.");
    assert_eq!(reply.tasks.len(), 2);
    assert_eq!(reply.tasks[0].title, "Add widget");
    assert_eq!(reply.tasks[0].prompt, "Create widget.ts and test it.");
    assert_eq!(reply.tasks[0].slug.as_deref(), Some("add-widget"));
    assert_eq!(reply.tasks[0].agent.as_deref(), Some("claude"));
    assert_eq!(reply.tasks[1].title, "No agent");
    assert_eq!(reply.tasks[1].slug, None);
    assert_eq!(reply.tasks[1].agent, None);

    let evs = events.lock().unwrap().clone();
    assert_eq!(evs.first().map(|e| e.event_type.as_str()), Some("status"));
    assert_eq!(evs.first().and_then(|e| e.message.as_deref()), Some("running agent"));
    let streamed: String = evs
        .iter()
        .filter(|e| e.event_type == "chunk")
        .filter_map(|e| e.delta.clone())
        .collect();
    assert_eq!(streamed, reply_json);
    let last = evs.last().unwrap();
    assert_eq!(last.event_type, "done");
    assert_eq!(last.request_id, "req-mgr-1");
    assert_eq!(last.reply.as_ref(), Some(&reply));

    let prompt = fs::read_to_string(&capture).unwrap();
    for needle in [
        "You are the WeCode Manager agent. You help the user plan coding work on THIS repository and can delegate self-contained tasks to worker agents. Each worker runs a local coding CLI in its own git worktree branched from the base branch.",
        "Project name: repo",
        "## Project rules (everyone must follow)",
        "- Respect rule X in all worker tasks.",
        "User: Earlier question",
        "Manager: Earlier answer",
        "## Current user message\nAdd a widget to the app",
        "Reply with ONLY a single JSON object (no markdown fences",
        "0 to 4 independent units",
        "workers automatically receive the agent-rule block",
    ] {
        assert!(prompt.contains(needle), "manager prompt missing {needle:?}:\n{prompt}");
    }
    assert!(!prompt.contains("Simplified Chinese"));

    // --- Failure path emits error event + clear Err ---
    let fail_script = write_script(
        repo._tmp.path(),
        "manager_fail.sh",
        "cat >/dev/null\necho 'manager exploded' >&2\nexit 2",
    );
    set_command_override(Some(vec![fail_script]));
    let err_events: Arc<Mutex<Vec<ManagerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = err_events.clone();
    let emit_err: wecode_lib::agents::ManagerEmit =
        Arc::new(move |ev| sink.lock().unwrap().push(ev));
    let err = manager_chat_core(
        &repo.root,
        &repo.db,
        "req-mgr-err",
        "Do something",
        &[],
        "claude",
        None,
        None,
        emit_err,
    )
    .unwrap_err();
    assert!(err.contains("Manager agent failed"), "{err}");
    assert!(err.contains("manager exploded"), "{err}");
    let evs = err_events.lock().unwrap().clone();
    assert_eq!(evs.first().map(|e| e.event_type.as_str()), Some("status"));
    let last = evs.last().unwrap();
    assert_eq!(last.event_type, "error");
    assert!(last.message.as_deref().unwrap_or("").contains("manager exploded"));

    // --- Validation errors emit error event and clear Err ---
    let val_events: Arc<Mutex<Vec<ManagerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = val_events.clone();
    let emit_val: wecode_lib::agents::ManagerEmit =
        Arc::new(move |ev| sink.lock().unwrap().push(ev));
    assert!(manager_chat_core(&repo.root, &repo.db, "req-empty", "  ", &[], "claude", None, None, emit_val.clone()).is_err());
    assert!(manager_chat_core(&repo.root, &repo.db, "req-bad-agent", "Hi", &[], "bogus", None, None, emit_val).is_err());
    let evs = val_events.lock().unwrap().clone();
    assert!(evs.iter().any(|e| e.event_type == "error"));
}

#[test]
fn manager_chat_returns_plain_text_fallback_for_non_json_output() {
    let _lock: MutexGuard<'_, ()> = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _explain_reset = ExplainReset;
    set_command_override(None);
    let repo = setup_repo();
    let body = "cat >/dev/null\nprintf '%s\\n' 'Just plain manager advice.'\n";
    let script = write_script(repo._tmp.path(), "manager_plain.sh", body);
    set_command_override(Some(vec![script]));
    let emit: wecode_lib::agents::ManagerEmit = Arc::new(|_| {});
    let reply = manager_chat_core(
        &repo.root,
        &repo.db,
        "req-mgr-plain",
        "What should I do?",
        &[],
        "claude",
        None,
        Some("zh-CN"),
        emit,
    )
    .unwrap();
    assert_eq!(reply.reply, "Just plain manager advice.");
    assert!(reply.tasks.is_empty());
}
