//! Claude Code CLI adapter.
//!
//! Verified against `claude --help` (Claude Code 2.1.89):
//! - `-p, --print` non-interactive mode
//! - `--output-format stream-json` (requires `--verbose` in print mode)
//! - `--include-partial-messages` emits `stream_event` `content_block_delta` / `text_delta` chunks
//! - `-r, --resume [sessionId]` resumes a conversation; session id appears as `session_id`
//! - prompt is read from stdin when no positional prompt is given
//!
//! Read-only: no permission-bypass flags are passed; print mode's default permission mode denies
//! edits/non-approved tools.

use serde_json::Value;

use super::{effective_model, value_message, ParsedLine};

pub fn build_args(session_id: Option<&str>, model: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> = vec!["-p".to_string()];
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--resume".to_string());
        args.push(sid.to_string());
    }
    if let Some(model) = effective_model(model) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    for a in [
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
    ] {
        args.push(a.to_string());
    }
    args
}

fn extract_assistant_text(message: Option<&Value>) -> String {
    let Some(message) = message else {
        return String::new();
    };
    match message.get("content") {
        Some(Value::Array(items)) => items
            .iter()
            .filter(|item| {
                item.get("type").and_then(Value::as_str).map(|t| t == "text").unwrap_or(true)
            })
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(""),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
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
    if let Some(sid) = obj
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.session_id = Some(sid.to_string());
    }
    match obj.get("type").and_then(Value::as_str).unwrap_or("") {
        "stream_event" => {
            let Some(ev) = obj.get("event") else {
                return out;
            };
            match ev.get("type").and_then(Value::as_str).unwrap_or("") {
                "content_block_delta" => {
                    let delta = ev.get("delta");
                    let dtype = delta
                        .and_then(|d| d.get("type"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    // Only text deltas; thinking/tool-input deltas are ignored.
                    if dtype == "text_delta" {
                        if let Some(text) = delta
                            .and_then(|d| d.get("text"))
                            .and_then(Value::as_str)
                            .filter(|t| !t.is_empty())
                        {
                            out.delta = Some(text.to_string());
                        }
                    }
                }
                "content_block_start" => {
                    let block = ev.get("content_block");
                    if block.and_then(|b| b.get("type")).and_then(Value::as_str) == Some("text") {
                        if let Some(text) = block
                            .and_then(|b| b.get("text"))
                            .and_then(Value::as_str)
                            .filter(|t| !t.is_empty())
                        {
                            out.delta = Some(text.to_string());
                        }
                    }
                }
                _ => {}
            }
        }
        "assistant" => {
            let text = extract_assistant_text(obj.get("message"));
            if !text.trim().is_empty() {
                out.snapshot = Some(text);
            }
        }
        "result" => {
            let is_error = obj.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let subtype = obj.get("subtype").and_then(Value::as_str).unwrap_or("");
            let result_text = obj
                .get("result")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if is_error || subtype.starts_with("error") {
                let msg = if !result_text.is_empty() {
                    result_text
                } else {
                    obj.get("error")
                        .map(value_message)
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "agent reported an error".to_string())
                };
                out.error = Some(msg);
            } else if !result_text.is_empty() {
                out.final_result = Some(result_text);
            }
        }
        "error" => {
            let msg = obj
                .get("error")
                .map(value_message)
                .filter(|s| !s.is_empty())
                .or_else(|| obj.get("message").map(value_message).filter(|s| !s.is_empty()))
                .unwrap_or_else(|| "agent error".to_string());
            out.error = Some(msg);
        }
        _ => {}
    }
    out
}
