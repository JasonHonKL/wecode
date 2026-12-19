//! OpenAI Codex CLI adapter.
//!
//! Flags follow `codex exec` (verified against the Codex CLI docs/source and cross-checked with
//! other codex exec integrations; the locally installed 0.118.0 npm wrapper is missing its native
//! binary so `codex exec --help` could not be run here):
//! - fresh: `codex exec --json --skip-git-repo-check --sandbox read-only -C <root> -`
//! - resume: `codex exec --json --skip-git-repo-check --sandbox read-only -C <root> resume <id> -`
//!   (shared exec flags go before the `resume` subcommand; the sandbox established on the first
//!   exec persists; `-` reads the prompt from stdin)
//! - JSONL events: `thread.started` (`thread_id`), `item.completed` (`item.type ==
//!   "agent_message"`, `item.text`), `turn.failed` / `error`; legacy `{"msg": {...}}` shapes are
//!   also understood.
//!
//! Read-only: `--sandbox read-only`, no approval-bypass flags.

use std::path::Path;

use serde_json::Value;

use super::{effective_model, value_message, ParsedLine};

pub fn build_args(root: &Path, session_id: Option<&str>, model: Option<&str>) -> Vec<String> {
    let root_str = root.to_string_lossy().to_string();
    let mut args: Vec<String> = vec![
        "exec".to_string(),
        "--json".to_string(),
        "--skip-git-repo-check".to_string(),
        "--sandbox".to_string(),
        "read-only".to_string(),
        "-C".to_string(),
        root_str,
    ];
    // Shared exec flags (including `--model`) go before the `resume` subcommand.
    if let Some(model) = effective_model(model) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("resume".to_string());
        args.push(sid.to_string());
    }
    // Read the prompt from stdin.
    args.push("-".to_string());
    args
}

fn parse_legacy_msg(msg: &Value, out: &mut ParsedLine) -> bool {
    if let Some(sid) = msg
        .get("session_id")
        .or_else(|| msg.get("conversation_id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.session_id = Some(sid.to_string());
    }
    match msg.get("type").and_then(Value::as_str).unwrap_or("") {
        "agent_message_delta" => {
            if let Some(d) = msg
                .get("delta")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.delta = Some(d.to_string());
            }
        }
        "agent_message" => {
            if let Some(t) = msg
                .get("message")
                .or_else(|| msg.get("text"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.snapshot = Some(t.to_string());
            }
        }
        "task_complete" => {
            if let Some(t) = msg
                .get("last_agent_message")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.final_result = Some(t.to_string());
            }
        }
        "error" | "task_failed" | "turn_failed" => {
            let text = msg
                .get("message")
                .map(value_message)
                .filter(|s| !s.is_empty())
                .or_else(|| msg.get("error").map(value_message).filter(|s| !s.is_empty()))
                .unwrap_or_else(|| "codex reported an error".to_string());
            out.error = Some(text);
        }
        _ => return false,
    }
    true
}

pub fn parse_line(line: &str) -> ParsedLine {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return ParsedLine::default();
    }
    let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
        return ParsedLine::raw_line(line);
    };
    let Some(obj) = v.as_object() else {
        return ParsedLine::raw_line(line);
    };
    let mut out = ParsedLine::default();
    for key in ["thread_id", "session_id", "conversation_id"] {
        if let Some(sid) = obj.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            out.session_id = Some(sid.to_string());
            break;
        }
    }
    // Legacy codex exec JSON events wrap the payload in `msg`.
    if let Some(msg) = obj.get("msg").filter(|m| m.is_object()) {
        if parse_legacy_msg(msg, &mut out) {
            return out;
        }
    }
    match obj.get("type").and_then(Value::as_str).unwrap_or("") {
        "thread.started" => {
            if let Some(sid) = obj
                .get("thread_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.session_id = Some(sid.to_string());
            }
        }
        "item.completed" => {
            if let Some(item) = obj.get("item") {
                match item.get("type").and_then(Value::as_str).unwrap_or("") {
                    "agent_message" => {
                        if let Some(t) = item
                            .get("text")
                            .or_else(|| item.get("message"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            out.snapshot = Some(t.to_string());
                        }
                    }
                    "error" => {
                        let msg = item
                            .get("message")
                            .or_else(|| item.get("text"))
                            .map(value_message)
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| "codex reported an error".to_string());
                        out.error = Some(msg);
                    }
                    _ => {}
                }
            }
        }
        "turn.failed" | "error" => {
            let msg = obj
                .get("error")
                .map(value_message)
                .filter(|s| !s.is_empty())
                .or_else(|| obj.get("message").map(value_message).filter(|s| !s.is_empty()))
                .unwrap_or_else(|| "codex reported an error".to_string());
            out.error = Some(msg);
        }
        _ => {}
    }
    out
}
