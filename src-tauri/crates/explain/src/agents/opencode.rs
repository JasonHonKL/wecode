//! opencode CLI adapter.
//!
//! Verified against `opencode run --help` (opencode v2.5.1):
//! - `opencode run --format json [--session <id>] <prompt>` (prompt passed as the message arg)
//! - `--session, -s <id>` continues a session (or creates it with that id)
//! - JSONL events: `step_start`, `text` (complete `part.text` per text part), `tool_use`,
//!   `step_finish`, `error`; `sessionID` (capital D) is present on events.
//!
//! Read-only: no `--auto` flag is passed.

use serde_json::Value;

use super::{effective_model, value_message, ParsedLine};

pub fn build_args(prompt: &str, session_id: Option<&str>, model: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "run".to_string(),
        "--format".to_string(),
        "json".to_string(),
    ];
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--session".to_string());
        args.push(sid.to_string());
    }
    if let Some(model) = effective_model(model) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    args.push(prompt.to_string());
    args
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
    let part = obj.get("part").filter(|p| p.is_object());

    for key in ["sessionID", "session_id", "sessionId"] {
        if let Some(sid) = obj.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            out.session_id = Some(sid.to_string());
            break;
        }
    }
    if out.session_id.is_none() {
        if let Some(sid) = part
            .and_then(|p| p.get("sessionID").or_else(|| p.get("session_id")))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            out.session_id = Some(sid.to_string());
        }
    }

    match obj.get("type").and_then(Value::as_str).unwrap_or("") {
        "text" => {
            let text = part
                .and_then(|p| p.get("text"))
                .and_then(Value::as_str)
                .or_else(|| obj.get("text").and_then(Value::as_str));
            if let Some(t) = text.filter(|t| !t.is_empty()) {
                out.snapshot = Some(t.to_string());
            }
        }
        "text_delta" | "message.part.delta" => {
            let is_delta_event = obj.get("type").and_then(Value::as_str) == Some("text_delta");
            let field = obj.get("field").and_then(Value::as_str).unwrap_or("text");
            let delta = obj
                .get("delta")
                .and_then(Value::as_str)
                .or_else(|| part.and_then(|p| p.get("delta")).and_then(Value::as_str))
                .or_else(|| obj.get("text").and_then(Value::as_str));
            if field == "text" || is_delta_event {
                if let Some(d) = delta.filter(|d| !d.is_empty()) {
                    out.delta = Some(d.to_string());
                }
            }
        }
        "error" => {
            let msg = obj
                .get("error")
                .map(|e| {
                    e.get("data")
                        .and_then(|d| d.get("message"))
                        .map(value_message)
                        .filter(|s| !s.is_empty())
                        .or_else(|| e.get("message").map(value_message).filter(|s| !s.is_empty()))
                        .or_else(|| {
                            e.get("name")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(|s| s.to_string())
                        })
                        .unwrap_or_else(|| value_message(e))
                })
                .filter(|s| !s.is_empty())
                .or_else(|| obj.get("message").map(value_message).filter(|s| !s.is_empty()))
                .unwrap_or_else(|| "opencode reported an error".to_string());
            out.error = Some(msg);
        }
        _ => {}
    }
    out
}
