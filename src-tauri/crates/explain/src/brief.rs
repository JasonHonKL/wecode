//! Brief prompt construction, tolerant Brief JSON parsing, citation validation, and simple
//! `path:line` citation extraction from free-form answers.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use rusqlite::Connection;
use serde_json::Value;

use crate::graph_context::{get_node_row, table_exists};
use crate::model::{Brief, BriefInput, Citation};
use crate::util::{one_line, truncate_chars};

pub const MAX_PURPOSE_CHARS: usize = 4_000;
pub const MAX_OUTPUTS_CHARS: usize = 3_000;
pub const MAX_INPUTS: usize = 20;
pub const MAX_INPUT_MEANING_CHARS: usize = 600;
pub const MAX_INPUT_NAME_CHARS: usize = 120;
pub const MAX_INPUT_SOURCE_CHARS: usize = 200;
pub const MAX_SIDE_EFFECTS: usize = 20;
pub const MAX_STEPS: usize = 30;
pub const MAX_CAVEATS: usize = 20;
pub const MAX_LIST_ITEM_CHARS: usize = 600;
pub const MAX_CITATIONS: usize = 25;
pub const MAX_CITATION_LABEL_CHARS: usize = 200;
const MAX_FALLBACK_CHARS: usize = 8_000;
const MAX_EXTRACTED_CITATIONS: usize = 30;

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/// Normalize a requested output language: Chinese variants map to `"zh"`, everything else
/// (including `None`) maps to `"en"`.
pub fn normalize_language(language: Option<&str>) -> &'static str {
    match language
        .map(|s| s.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("zh") | Some("zh-cn") | Some("zh-hans") | Some("chinese") => "zh",
        _ => "en",
    }
}

/// Instruction appended to brief prompts when the requested output language is Chinese.
pub const ZH_BRIEF_INSTRUCTION: &str = "## Output language (Simplified Chinese)\n\
Write every human-readable string value (purpose, inputs[].meaning, outputs, sideEffects, \
steps, caveats, citation labels) in Simplified Chinese (简体中文). Keep every JSON key, the \
exact JSON schema and enum values (such as confidence: \"high\" | \"medium\" | \"low\") in \
English as specified, and keep code identifiers, file paths and signatures verbatim.";

/// Shared speed/focus guidance appended to Brief prompts. `context_kind` is the context
/// section the prompt provides ("graph" or "diff").
fn speed_and_focus_instruction(context_kind: &str) -> String {
    format!(
        "## Speed & focus\n\
         - The provided {context_kind} context is already extracted from the indexed project. Use it first and answer from it whenever it is sufficient.\n\
         - Do not run builds, tests, package managers, git commands, or broad repository searches; only open a specific source file when an essential detail is missing or ambiguous.\n\
         - Never modify, create, or delete files.\n\
         - Keep the answer compact: purpose 2-4 sentences; concise strings; at most ~8 steps, ~3 caveats, ~8 citations; output the JSON as soon as you have enough information, with no commentary or narration outside it."
    )
}

/// Prompt asking the agent for a single JSON Brief describing the target, with graph context.
pub fn build_brief_prompt(root: &Path, target_summary: &str, graph_context: &str) -> String {
    format!(
        r#"You are explaining a piece of a codebase to a human software engineer who wants to understand it quickly and accurately.

Project root: {root}
You may read any files under this project root to verify details. Do not modify, create or delete anything.

{target_summary}

{speed_and_focus}

## What to explain
- purpose: what this target is for and why it exists, in plain language (2-4 sentences).
- inputs: every parameter, option or input field, with the *semantic meaning* of each (what it represents, units, invariants, allowed values) — not just its type. Put type/origin info in `source` (e.g. "param: string", "field of Options", "environment variable").
- outputs: what it returns, yields, throws/rejects with, including the return shape and error conditions.
- sideEffects: state mutations, I/O, network calls, logging, events, global writes. Use [] if none.
- steps: the key steps of the implementation in execution order, concise.
- caveats: edge cases, assumptions, gotchas, limitations, non-obvious behavior. Use [] if none.
- citations: exact code locations that support the explanation. Paths must be relative to the project root; line numbers are 1-based and inclusive. If you know the graph node id of a cited symbol, include it as "nodeId" (otherwise omit it).
- confidence: "high" if you verified everything in the source, "medium" for mostly grounded, "low" for guesses.

## Output format (strict)
Reply with ONLY a single JSON object — no markdown fences, no commentary before or after — with exactly this shape:
{{
  "purpose": string,
  "inputs": [{{"name": string, "meaning": string, "source": string}}],
  "outputs": string,
  "sideEffects": [string],
  "steps": [string],
  "caveats": [string],
  "citations": [{{"file": string, "startLine": number, "endLine": number, "label": string}}],
  "confidence": "high" | "medium" | "low"
}}

## Graph context
{graph_context}
"#,
        root = root.display(),
        target_summary = target_summary.trim(),
        speed_and_focus = speed_and_focus_instruction("graph"),
        graph_context = graph_context.trim(),
    )
}

/// Like [`build_brief_prompt`], with an optional output language: `"zh"` (and its variants)
/// appends a Simplified Chinese instruction before the strict output format; `"en"` / `None`
/// returns the exact same prompt as [`build_brief_prompt`].
pub fn build_brief_prompt_localized(
    root: &Path,
    target_summary: &str,
    graph_context: &str,
    language: Option<&str>,
) -> String {
    let base = build_brief_prompt(root, target_summary, graph_context);
    if normalize_language(language) != "zh" {
        return base;
    }
    let section = format!("{ZH_BRIEF_INSTRUCTION}\n\n");
    match base.find("## Output format (strict)") {
        Some(idx) => {
            let mut out = String::with_capacity(base.len() + section.len());
            out.push_str(&base[..idx]);
            out.push_str(&section);
            out.push_str(&base[idx..]);
            out
        }
        None => format!("{base}\n{section}"),
    }
}

/// Prompt asking the agent for a single JSON Brief explaining a code change (branch review).
pub fn build_change_prompt_localized(
    root: &Path,
    context_text: &str,
    language: Option<&str>,
) -> String {
    let base = format!(
        r#"You are explaining a code change to a human software engineer reviewing a branch, so they can understand what changed and why it matters quickly and accurately.

Project root: {root}
You may read any files under this project root to verify details. Do not modify, create or delete anything.

Explain this code change for a human reviewer.

{speed_and_focus}

## What to explain
- purpose: what changed and why it matters (2-4 sentences).
- inputs: REQUIRED — list the semantic meaning of every parameter, configuration value or data coming into the changed symbol: name, meaning (what it represents, units, invariants, allowed values) and source (e.g. "param: string", "config field", "from caller X"). If the function takes no parameters, explain what it reads instead; use an empty array only if there is truly no input.
- outputs: REQUIRED — what the symbol returns, produces, mutates or provides to callers, including return shape, thrown errors or emitted events when relevant. Do not leave blank unless there is truly no output.
- sideEffects: affected callers or behaviour changes (optional); use [] if none.
- steps: the key changes in execution/implementation order, concise.
- caveats: risks, behaviour changes, things to test; use [] if none.
- citations: exact code locations (file + line ranges from the diff context) that support the explanation. Paths must be relative to the project root; line numbers are 1-based and inclusive. If you know the graph node id of a cited symbol, include it as "nodeId" (otherwise omit it).
- confidence: "high" if you verified everything in the source, "medium" for mostly grounded, "low" for guesses.

## Output format (strict)
Reply with ONLY a single JSON object — no markdown fences, no commentary before or after — with exactly this shape:
{{
  "purpose": string,
  "inputs": [{{"name": string, "meaning": string, "source": string}}],
  "outputs": string,
  "sideEffects": [string],
  "steps": [string],
  "caveats": [string],
  "citations": [{{"file": string, "startLine": number, "endLine": number, "label": string}}],
  "confidence": "high" | "medium" | "low"
}}

## Change context
{context_text}
"#,
        root = root.display(),
        speed_and_focus = speed_and_focus_instruction("diff"),
        context_text = context_text.trim(),
    );
    if normalize_language(language) != "zh" {
        return base;
    }
    let section = format!("{ZH_BRIEF_INSTRUCTION}\n\n");
    match base.find("## Output format (strict)") {
        Some(idx) => {
            let mut out = String::with_capacity(base.len() + section.len());
            out.push_str(&base[..idx]);
            out.push_str(&section);
            out.push_str(&base[idx..]);
            out
        }
        None => format!("{base}\n{section}"),
    }
}

/// Prompt asking the agent for a single JSON Brief explaining a whole PR / change set.
pub fn build_change_set_prompt_localized(
    root: &Path,
    context_text: &str,
    language: Option<&str>,
) -> String {
    let base = format!(
        r#"You are explaining a pull request / change set to a human software engineer reviewing it, so they can understand the overall purpose and main changes quickly and accurately.

Project root: {root}
You may read any files under this project root to verify details. Do not modify, create or delete anything.

Explain this pull request / change set for a human reviewer.

{speed_and_focus}

## What to explain
- purpose: the overall purpose — what this PR does and why (2-4 plain sentences at a level a reviewer can hold in their head).
- inputs: high-level inputs if useful; otherwise [].
- outputs: high-level outputs or outcomes if useful; otherwise blank.
- sideEffects: user-visible or behavioural impact (optional); use [] if none.
- steps: the main changes in logical order, grouped by area, not every tiny symbol.
- caveats: risks, things to double-check, suggested testing; use [] if none.
- citations: key files + line ranges from the diff context that support the explanation. Cite files relative to the worktree root (the project root above); line numbers are 1-based and inclusive. If you know the graph node id of a cited symbol, include it as "nodeId" (otherwise omit it).
- confidence: "high" if you verified everything in the source, "medium" for mostly grounded, "low" for guesses.

## Output format (strict)
Reply with ONLY a single JSON object — no markdown fences, no commentary before or after — with exactly this shape:
{{
  "purpose": string,
  "inputs": [{{"name": string, "meaning": string, "source": string}}],
  "outputs": string,
  "sideEffects": [string],
  "steps": [string],
  "caveats": [string],
  "citations": [{{"file": string, "startLine": number, "endLine": number, "label": string}}],
  "confidence": "high" | "medium" | "low"
}}

## Change set context
{context_text}
"#,
        root = root.display(),
        speed_and_focus = speed_and_focus_instruction("diff"),
        context_text = context_text.trim(),
    );
    if normalize_language(language) != "zh" {
        return base;
    }
    let section = format!("{ZH_BRIEF_INSTRUCTION}\n\n");
    match base.find("## Output format (strict)") {
        Some(idx) => {
            let mut out = String::with_capacity(base.len() + section.len());
            out.push_str(&base[..idx]);
            out.push_str(&section);
            out.push_str(&base[idx..]);
            out
        }
        None => format!("{base}\n{section}"),
    }
}

/// Language instruction appended to agent rule-check prompts for Chinese output.
pub const ZH_RULE_INSTRUCTION: &str = "## Output language (Simplified Chinese)\n\
Write every `reason` value in Simplified Chinese (简体中文). Keep JSON keys and the `status` \
values (\"pass\" | \"fail\" | \"warn\") in English exactly as specified, and keep code \
identifiers, file paths and rule ids verbatim.";

/// Prompt asking the agent to judge a branch diff against project rules.
pub fn build_agent_rule_prompt(
    root: &Path,
    rules: &[(String, String)],
    diff_context: &str,
    language: Option<&str>,
) -> String {
    let mut out = String::new();
    out.push_str("You are checking a code change against project rules.\n\n");
    out.push_str(&format!("Project root: {}\n", root.display()));
    out.push_str("You may read files under this project root to verify details. Do not modify, create or delete anything.\n\n");
    out.push_str("## Rules\n");
    for (id, instruction) in rules {
        out.push_str(&format!("- [{}] {}\n", id, instruction.trim()));
    }
    out.push_str(
        "\n## How to decide\n\
         - \"pass\": the change clearly complies with the rule.\n\
         - \"fail\": the rule is clearly violated by the change.\n\
         - \"warn\": human judgment is needed or there is not enough evidence.\n\
         Give a one-sentence grounded reason for each rule (refer to files or lines when possible).\n\n",
    );
    if normalize_language(language) == "zh" {
        out.push_str(ZH_RULE_INSTRUCTION);
        out.push_str("\n\n");
    }
    out.push_str(
        "## Output format (strict)\n\
         Reply with ONLY a single JSON object — no markdown fences, no commentary before or after — with exactly this shape:\n\
         {\"results\":[{\"id\":\"<rule id>\",\"status\":\"pass\"|\"fail\"|\"warn\",\"reason\":\"<one sentence>\"}]}\n\
         Include every rule id exactly once.\n\n",
    );
    out.push_str("## Change context\n");
    out.push_str(diff_context.trim());
    out.push('\n');
    out
}

// ---------------------------------------------------------------------------
// Tolerant Brief parsing
// ---------------------------------------------------------------------------

fn normalize_key(key: &str) -> String {
    key.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Look up the first present, non-null, non-empty-string field matching one of `names`.
/// Matching is tolerant of snake_case / kebab-case / case differences.
fn lookup<'a>(obj: &'a serde_json::Map<String, Value>, names: &[&str]) -> Option<&'a Value> {
    let is_blank = |v: &Value| match v {
        Value::Null => true,
        Value::String(s) => s.trim().is_empty(),
        _ => false,
    };
    for name in names {
        if let Some(v) = obj.get(*name) {
            if !is_blank(v) {
                return Some(v);
            }
        }
    }
    let targets: Vec<String> = names.iter().map(|n| normalize_key(n)).collect();
    for (key, v) in obj {
        if is_blank(v) {
            continue;
        }
        let nk = normalize_key(key);
        if targets.contains(&nk) {
            return Some(v);
        }
    }
    None
}

fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Array(items) => items
            .iter()
            .map(value_to_string)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(map) => {
            for key in ["text", "value", "description", "content", "meaning", "summary"] {
                if let Some(inner) = map.get(key) {
                    let s = value_to_string(inner);
                    if !s.is_empty() {
                        return s;
                    }
                }
            }
            serde_json::to_string(v).unwrap_or_default()
        }
        Value::Null => String::new(),
    }
}

fn strip_bullet(s: &str) -> &str {
    let t = s.trim();
    for prefix in ["- ", "* ", "• ", "– "] {
        if let Some(rest) = t.strip_prefix(prefix) {
            return rest.trim();
        }
    }
    t
}

fn is_none_marker(s: &str) -> bool {
    matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "none" | "n/a" | "na" | "nothing" | "null" | "[]" | "-" | "no side effects" | "no caveats"
    )
}

fn value_to_string_list(v: &Value) -> Vec<String> {
    let clean_lines = |s: &str| -> Vec<String> {
        s.lines()
            .map(strip_bullet)
            .filter(|l| !l.is_empty() && !is_none_marker(l))
            .map(|l| l.to_string())
            .collect()
    };
    match v {
        Value::Array(items) => items
            .iter()
            .flat_map(|item| match item {
                Value::String(s) => clean_lines(s),
                Value::Null => Vec::new(),
                other => {
                    let s = value_to_string(other);
                    if s.is_empty() || is_none_marker(&s) {
                        Vec::new()
                    } else {
                        vec![s]
                    }
                }
            })
            .collect(),
        Value::String(s) => clean_lines(s),
        Value::Null => Vec::new(),
        other => {
            let s = value_to_string(other);
            if s.is_empty() || is_none_marker(&s) {
                Vec::new()
            } else {
                vec![s]
            }
        }
    }
}

fn as_u32(v: &Value) -> Option<u32> {
    fn from_f64(f: f64) -> Option<u32> {
        if f.is_finite() && f >= 0.0 {
            Some(f.min(u32::MAX as f64) as u32)
        } else {
            None
        }
    }
    match v {
        Value::Number(n) => n
            .as_u64()
            .map(|x| x.min(u32::MAX as u64) as u32)
            .or_else(|| n.as_f64().and_then(from_f64)),
        Value::String(s) => {
            let t = s.trim();
            t.parse::<u64>()
                .ok()
                .map(|x| x.min(u32::MAX as u64) as u32)
                .or_else(|| t.parse::<f64>().ok().and_then(from_f64))
        }
        _ => None,
    }
}

fn parse_confidence(v: Option<&Value>) -> String {
    let Some(v) = v else {
        return "medium".to_string();
    };
    let s = value_to_string(v).to_lowercase();
    let s = s.trim();
    if s.starts_with("high") || s.contains("very high") || s.contains("certain") {
        "high".to_string()
    } else if s.starts_with("low") || s.contains("very low") {
        "low".to_string()
    } else {
        "medium".to_string()
    }
}

fn split_name_meaning(s: &str) -> (String, String) {
    for sep in [": ", ":", " — ", " – ", " - "] {
        if let Some((left, right)) = s.split_once(sep) {
            let left = left.trim();
            let right = right.trim();
            if !left.is_empty() && !right.is_empty() && left.chars().count() <= 60 {
                return (left.to_string(), right.to_string());
            }
        }
    }
    (String::new(), s.trim().to_string())
}

fn parse_input(v: &Value) -> Option<BriefInput> {
    match v {
        Value::Object(obj) => {
            let name = lookup(obj, &["name", "key", "param", "parameter", "field", "input"])
                .map(value_to_string)
                .unwrap_or_default();
            let meaning = lookup(
                obj,
                &["meaning", "description", "semantic", "role", "purpose", "what", "explanation"],
            )
            .map(value_to_string)
            .unwrap_or_default();
            let source = lookup(obj, &["source", "type", "origin", "from", "kind"])
                .map(value_to_string)
                .unwrap_or_default();
            let mut name = truncate_chars(&one_line(&name), MAX_INPUT_NAME_CHARS);
            let mut meaning = truncate_chars(&meaning, MAX_INPUT_MEANING_CHARS);
            if name.is_empty() && meaning.is_empty() {
                return None;
            }
            if meaning.is_empty() {
                meaning = name.clone();
            }
            if name.is_empty() {
                name = "input".to_string();
            }
            let source = if source.trim().is_empty() {
                None
            } else {
                Some(truncate_chars(&one_line(&source), MAX_INPUT_SOURCE_CHARS))
            };
            Some(BriefInput { name, meaning, source })
        }
        Value::String(s) => {
            let s = s.trim();
            if s.is_empty() {
                return None;
            }
            let (name, meaning) = split_name_meaning(s);
            Some(BriefInput {
                name: truncate_chars(&one_line(&name), MAX_INPUT_NAME_CHARS),
                meaning: truncate_chars(&meaning, MAX_INPUT_MEANING_CHARS),
                source: None,
            })
        }
        _ => None,
    }
}

fn strip_dot_slash(s: &str) -> &str {
    let mut t = s;
    while let Some(rest) = t.strip_prefix("./") {
        t = rest;
    }
    t
}

fn looks_like_path_value(s: &str) -> bool {
    if s.is_empty() || s.len() > 300 || s.chars().any(char::is_whitespace) {
        return false;
    }
    let has_slash = s.contains('/');
    let has_ext = s
        .rsplit_once('.')
        .map(|(_, ext)| !ext.is_empty() && ext.len() <= 12 && ext.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or(false);
    (has_slash || has_ext) && s.chars().any(|c| c.is_ascii_alphabetic())
}

/// Parse a leading line reference like `12`, `12-20`, `12–20`, `12 — 20` from `rest`.
/// Returns `(start, end, bytes_consumed)`.
fn parse_leading_line_range(rest: &str) -> Option<(u32, u32, usize)> {
    let bytes = rest.as_bytes();
    let mut j = 0usize;
    while j < bytes.len() && bytes[j].is_ascii_digit() {
        j += 1;
    }
    if j == 0 || j > 9 {
        return None;
    }
    let start: u32 = rest[..j].parse().ok()?;
    let mut end = start;
    let mut consumed = j;
    let after = &rest[j..];
    let dash_len = if after.starts_with('-') {
        Some(1)
    } else if after.starts_with('–') {
        Some('–'.len_utf8())
    } else if after.starts_with('—') {
        Some('—'.len_utf8())
    } else {
        None
    };
    if let Some(dl) = dash_len {
        let tail = &after[dl..];
        let tb = tail.as_bytes();
        let mut k = 0usize;
        while k < tb.len() && tb[k].is_ascii_digit() {
            k += 1;
        }
        if k > 0 && k <= 9 {
            if let Ok(e) = tail[..k].parse::<u32>() {
                end = e;
                consumed = j + dl + k;
            }
        }
    }
    Some((start, end, consumed))
}

/// Parse a string citation like `src/a.ts:10-20` or `src/a.ts`.
fn parse_file_line_ref(s: &str) -> Option<(String, Option<u32>, Option<u32>)> {
    let s = s.trim().trim_matches('`').trim();
    if s.is_empty() {
        return None;
    }
    for (idx, _) in s.match_indices(':') {
        let rest = &s[idx + 1..];
        if let Some((start, end, _)) = parse_leading_line_range(rest) {
            let file = s[..idx].trim().trim_matches('`').trim();
            if !file.is_empty() && !file.chars().any(char::is_whitespace) {
                return Some((strip_dot_slash(file).to_string(), Some(start), Some(end)));
            }
        }
    }
    if looks_like_path_value(s) {
        Some((strip_dot_slash(s).to_string(), None, None))
    } else {
        None
    }
}

fn parse_citation(v: &Value) -> Option<Citation> {
    match v {
        Value::Object(obj) => {
            let file = lookup(obj, &["file", "path", "filePath"])
                .map(value_to_string)
                .map(|s| s.trim().trim_matches('`').trim().to_string())
                .filter(|s| !s.is_empty());
            let node_id = lookup(obj, &["nodeId", "node", "symbolId"])
                .map(value_to_string)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let mut start = lookup(obj, &["startLine", "line", "start", "from"]).and_then(as_u32);
            let mut end = lookup(obj, &["endLine", "end", "to"]).and_then(as_u32);
            if start.is_none() && end.is_some() {
                start = end;
            }
            if end.is_none() && start.is_some() {
                end = start;
            }
            if let (Some(s), Some(e)) = (start, end) {
                if s > e {
                    start = Some(e);
                    end = Some(s);
                }
            }
            let label = lookup(obj, &["label", "description", "title", "reason", "note"])
                .map(value_to_string)
                .map(|s| truncate_chars(&one_line(&s), MAX_CITATION_LABEL_CHARS))
                .filter(|s| !s.is_empty());
            if file.is_none() && node_id.is_none() {
                return None;
            }
            Some(Citation {
                node_id,
                file,
                start_line: start,
                end_line: end,
                label,
            })
        }
        Value::String(s) => {
            let (file, start, end) = parse_file_line_ref(s)?;
            Some(Citation {
                node_id: None,
                file: Some(file),
                start_line: start,
                end_line: end,
                label: None,
            })
        }
        _ => None,
    }
}

fn brief_is_empty(b: &Brief) -> bool {
    b.purpose.is_empty()
        && b.inputs.is_empty()
        && b.outputs.is_empty()
        && b.side_effects.is_empty()
        && b.steps.is_empty()
        && b.caveats.is_empty()
        && b.citations.is_empty()
}

fn brief_from_object(obj: &serde_json::Map<String, Value>) -> Brief {
    let purpose = truncate_chars(
        &lookup(obj, &["purpose", "summary", "description", "whatItDoes"])
            .map(value_to_string)
            .unwrap_or_default(),
        MAX_PURPOSE_CHARS,
    );

    let inputs: Vec<BriefInput> = match lookup(
        obj,
        &["inputs", "input", "parameters", "params", "args", "arguments"],
    ) {
        Some(Value::Array(items)) => items.iter().filter_map(parse_input).take(MAX_INPUTS).collect(),
        Some(Value::Object(map)) => map
            .iter()
            .filter_map(|(k, v)| {
                let meaning = value_to_string(v);
                if meaning.trim().is_empty() {
                    None
                } else {
                    Some(BriefInput {
                        name: truncate_chars(&one_line(k), MAX_INPUT_NAME_CHARS),
                        meaning: truncate_chars(&meaning, MAX_INPUT_MEANING_CHARS),
                        source: None,
                    })
                }
            })
            .take(MAX_INPUTS)
            .collect(),
        Some(Value::String(s)) => s
            .lines()
            .filter_map(|line| parse_input(&Value::String(line.to_string())))
            .take(MAX_INPUTS)
            .collect(),
        _ => Vec::new(),
    };

    let outputs = truncate_chars(
        &lookup(obj, &["outputs", "output", "returns", "return", "returnValue", "result"])
            .map(value_to_string)
            .unwrap_or_default(),
        MAX_OUTPUTS_CHARS,
    );

    let clamp_list = |items: Vec<String>, max_items: usize| -> Vec<String> {
        items
            .into_iter()
            .map(|s| truncate_chars(&s, MAX_LIST_ITEM_CHARS))
            .filter(|s| !s.is_empty())
            .take(max_items)
            .collect()
    };

    let side_effects = clamp_list(
        lookup(obj, &["sideEffects", "effects", "sideEffect", "mutations"])
            .map(value_to_string_list)
            .unwrap_or_default(),
        MAX_SIDE_EFFECTS,
    );
    let steps = clamp_list(
        lookup(obj, &["steps", "step", "howItWorks", "walkthrough", "flow"])
            .map(value_to_string_list)
            .unwrap_or_default(),
        MAX_STEPS,
    );
    let caveats = clamp_list(
        lookup(
            obj,
            &["caveats", "caveat", "edgeCases", "edgeCase", "gotchas", "limitations", "notes"],
        )
        .map(value_to_string_list)
        .unwrap_or_default(),
        MAX_CAVEATS,
    );

    let citations: Vec<Citation> = match lookup(
        obj,
        &["citations", "citation", "references", "evidence", "sources"],
    ) {
        Some(Value::Array(items)) => items.iter().filter_map(parse_citation).take(MAX_CITATIONS).collect(),
        Some(other) => parse_citation(other).into_iter().collect(),
        None => Vec::new(),
    };

    let confidence = parse_confidence(lookup(obj, &["confidence", "certainty"]));

    Brief {
        purpose,
        inputs,
        outputs,
        side_effects,
        steps,
        caveats,
        citations,
        confidence,
    }
}

fn fallback_brief(raw: &str) -> Brief {
    Brief {
        purpose: truncate_chars(raw.trim(), MAX_FALLBACK_CHARS),
        confidence: "low".to_string(),
        ..Brief::default()
    }
}

/// Robustly parse an agent's reply into a `Brief`.
///
/// 1. Try to parse the whole text as a JSON object.
/// 2. Otherwise take the first `{` through the last `}` and parse that.
/// 3. Tolerate missing fields, snake_case / alternate key names, and scalar-vs-array slips.
/// 4. If nothing usable is found, fall back to `purpose = raw.trim()`, empty arrays, confidence `low`.
pub fn parse_brief(raw: &str) -> Brief {
    let trimmed = raw.trim();
    let candidate = serde_json::from_str::<Value>(trimmed).ok().or_else(|| {
        let start = trimmed.find('{')?;
        let end = trimmed.rfind('}')?;
        if end <= start {
            return None;
        }
        serde_json::from_str::<Value>(&trimmed[start..=end]).ok()
    });
    let Some(Value::Object(obj)) = candidate else {
        return fallback_brief(trimmed);
    };
    let brief = brief_from_object(&obj);
    if brief_is_empty(&brief) {
        return fallback_brief(trimmed);
    }
    brief
}

// ---------------------------------------------------------------------------
// Citation validation
// ---------------------------------------------------------------------------

fn safe_relative_file(root_canon: &Path, raw: &str) -> Option<(String, PathBuf)> {
    let mut cleaned = raw.trim().trim_matches('`').trim().replace('\\', "/");
    while let Some(rest) = cleaned.strip_prefix("./") {
        cleaned = rest.to_string();
    }
    if cleaned.is_empty() || cleaned.starts_with('/') || cleaned.contains('\0') {
        return None;
    }
    // Reject Windows drive-letter style absolute paths up front.
    if cleaned.len() >= 2 && cleaned.as_bytes()[1] == b':' {
        return None;
    }
    let path = Path::new(&cleaned);
    let mut parts: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(p) => parts.push(p.to_string_lossy().to_string()),
            Component::CurDir => {}
            // ParentDir / RootDir / Prefix: traversal or absolute -> reject.
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    let rel = parts.join("/");
    let joined = root_canon.join(&rel);
    let canon = std::fs::canonicalize(&joined).ok()?;
    if !canon.starts_with(root_canon) || !canon.is_file() {
        return None;
    }
    Some((rel, canon))
}

fn validate_one(
    root_canon: &Path,
    db: &Connection,
    nodes_available: bool,
    c: &Citation,
) -> Option<Citation> {
    // nodeId: keep only if it exists in the graph (dropped when the nodes table is unavailable).
    let node_id = c
        .node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|id| {
            if nodes_available && get_node_row(db, id).is_some() {
                Some(id.to_string())
            } else {
                None
            }
        });

    // Resolve the file: explicit `file`, or derived from a valid nodeId.
    let (raw_file, start, end) = match c.file.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(f) => (f.to_string(), c.start_line, c.end_line),
        None => {
            let node = get_node_row(db, node_id.as_deref()?)?;
            let start = if node.start_line == 0 { None } else { Some(node.start_line) };
            let end = if node.end_line == 0 { None } else { Some(node.end_line) };
            (node.file_path, start, end)
        }
    };
    let (rel, canon) = safe_relative_file(root_canon, &raw_file)?;

    // Clamp line numbers to the real file length.
    let bytes = std::fs::read(&canon).ok()?;
    let content = String::from_utf8_lossy(&bytes);
    let total = content.lines().count().min(u32::MAX as usize) as u32;
    let (start_line, end_line) = if total == 0 {
        (None, None)
    } else {
        match start {
            Some(s) => {
                let s = s.clamp(1, total);
                let e = end.unwrap_or(s).clamp(s, total);
                (Some(s), Some(e))
            }
            None => (None, None),
        }
    };

    let label = c
        .label
        .as_deref()
        .map(one_line)
        .map(|s| truncate_chars(&s, MAX_CITATION_LABEL_CHARS))
        .filter(|s| !s.is_empty());

    Some(Citation {
        node_id,
        file: Some(rel),
        start_line,
        end_line,
        label,
    })
}

/// Validate and normalize citations against the project on disk and the graph DB.
///
/// - `file` must be a relative path that exists under `root` (no absolute paths, no `..`
///   traversal, no symlink escape).
/// - `startLine` / `endLine` are clamped to the file's line count (missing `startLine` keeps the
///   citation as a file-level reference with null lines).
/// - `nodeId`, when present, must exist in `nodes`; otherwise it is nulled (and `file`/lines are
///   derived from the node when no file was given).
/// - Any entry that cannot be resolved to a real file is dropped.
pub fn validate_citations(root: &Path, db: &Connection, citations: &[Citation]) -> Vec<Citation> {
    let root_canon = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let nodes_available = table_exists(db, "nodes");
    let mut out: Vec<Citation> = Vec::new();
    for citation in citations {
        if let Some(valid) = validate_one(&root_canon, db, nodes_available, citation) {
            if !out.contains(&valid) {
                out.push(valid);
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Citation extraction from free-form answers
// ---------------------------------------------------------------------------

fn is_path_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b'\\' | b'-' | b'@' | b'~' | b'+')
}

fn is_candidate_path(c: &str) -> bool {
    if c.is_empty() || c.len() > 300 {
        return false;
    }
    if c.starts_with('/') || c.contains("//") || c.contains("..") {
        return false;
    }
    let has_slash = c.contains('/');
    let has_ext = c
        .rsplit_once('.')
        .map(|(_, ext)| !ext.is_empty() && ext.len() <= 12 && ext.chars().all(|ch| ch.is_ascii_alphanumeric()))
        .unwrap_or(false);
    (has_slash || has_ext) && c.chars().any(|ch| ch.is_ascii_alphabetic())
}

/// Find simple `path:line` / `path:start-end` references in a markdown answer and validate them
/// against the project (invalid files are dropped, lines clamped, duplicates removed).
pub fn extract_citations_from_answer(root: &Path, db: &Connection, answer: &str) -> Vec<Citation> {
    let bytes = answer.as_bytes();
    let mut raw: Vec<Citation> = Vec::new();
    let mut seen: HashSet<(String, u32, u32)> = HashSet::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b':' {
            let rest = &answer[i + 1..];
            if let Some((start, end, consumed)) = parse_leading_line_range(rest) {
                let mut k = i;
                while k > 0 && is_path_byte(bytes[k - 1]) {
                    k -= 1;
                }
                let candidate = answer[k..i].trim_start_matches("./");
                if is_candidate_path(candidate)
                    && seen.insert((candidate.to_string(), start, end))
                {
                    raw.push(Citation {
                        node_id: None,
                        file: Some(candidate.to_string()),
                        start_line: Some(start),
                        end_line: Some(end),
                        label: None,
                    });
                }
                i += 1 + consumed;
                continue;
            }
        }
        i += 1;
    }
    raw.truncate(MAX_EXTRACTED_CITATIONS);
    validate_citations(root, db, &raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::open_db;
    use serde_json::json;

    #[test]
    fn prompt_contains_schema_and_context() {
        let p = build_brief_prompt(Path::new("/tmp/proj"), "Explain the function `add`.", "## Graph context\nhello");
        for needle in [
            "/tmp/proj",
            "Explain the function `add`.",
            "no markdown fences",
            "\"sideEffects\"",
            "\"citations\"",
            "\"confidence\"",
            "## Graph context\nhello",
            "relative to the project root",
        ] {
            assert!(p.contains(needle), "prompt missing {needle:?}:\n{p}");
        }
    }

    #[test]
    fn prompts_include_speed_and_focus_guidance_once_before_output_format() {
        let root = Path::new("/tmp/proj");
        let cases = [
            (
                "brief",
                build_brief_prompt(root, "Summary", "CTX"),
                "graph",
                false,
            ),
            (
                "brief zh",
                build_brief_prompt_localized(root, "Summary", "CTX", Some("zh")),
                "graph",
                true,
            ),
            (
                "change",
                build_change_prompt_localized(root, "CTX", None),
                "diff",
                false,
            ),
            (
                "change zh",
                build_change_prompt_localized(root, "CTX", Some("zh-CN")),
                "diff",
                true,
            ),
            (
                "change set",
                build_change_set_prompt_localized(root, "CTX", None),
                "diff",
                false,
            ),
            (
                "change set zh",
                build_change_set_prompt_localized(root, "CTX", Some("zh")),
                "diff",
                true,
            ),
        ];
        for (label, prompt, context_kind, is_zh) in cases {
            assert_eq!(
                prompt.matches("## Speed & focus").count(),
                1,
                "{label} prompt should contain the Speed & focus block once:\n{prompt}"
            );
            for needle in [
                format!(
                    "The provided {context_kind} context is already extracted from the indexed project. Use it first and answer from it whenever it is sufficient."
                ),
                "Do not run builds, tests, package managers, git commands, or broad repository searches; only open a specific source file when an essential detail is missing or ambiguous."
                    .to_string(),
                "Never modify, create, or delete files.".to_string(),
                "Keep the answer compact: purpose 2-4 sentences; concise strings".to_string(),
                "at most ~8 steps, ~3 caveats, ~8 citations".to_string(),
                "output the JSON as soon as you have enough information, with no commentary or narration outside it"
                    .to_string(),
            ] {
                assert!(
                    prompt.contains(&needle),
                    "{label} prompt missing {needle:?}:\n{prompt}"
                );
            }
            let speed_at = prompt.find("## Speed & focus").unwrap();
            let format_at = prompt.find("## Output format (strict)").unwrap();
            assert!(
                speed_at < format_at,
                "{label}: Speed & focus must precede output format"
            );
            assert!(prompt.contains("Reply with ONLY a single JSON object"));
            if is_zh {
                let lang_at = prompt.find("Simplified Chinese").unwrap();
                assert!(
                    lang_at < format_at,
                    "{label}: language instruction must precede output format"
                );
            } else {
                assert!(
                    !prompt.contains("Simplified Chinese"),
                    "{label}: unexpected zh instruction"
                );
            }
        }
    }

    #[test]
    fn language_normalization_and_localized_prompt() {
        for zh in ["zh", "ZH", "zh-cn", "zh-CN", "zh-hans", "zh-Hans", "chinese", " Chinese "] {
            assert_eq!(normalize_language(Some(zh)), "zh", "input {zh:?}");
        }
        for en in [None, Some(""), Some("en"), Some("EN"), Some("fr"), Some("zh-tw"), Some(" bogus ")] {
            assert_eq!(normalize_language(en), "en", "input {en:?}");
        }

        let root = Path::new("/tmp/proj");
        let base = build_brief_prompt(root, "Summary", "CTX");
        // en / None / unknown languages are byte-identical to the original prompt.
        assert_eq!(build_brief_prompt_localized(root, "Summary", "CTX", None), base);
        assert_eq!(build_brief_prompt_localized(root, "Summary", "CTX", Some("en")), base);
        assert_eq!(build_brief_prompt_localized(root, "Summary", "CTX", Some("fr")), base);
        assert!(!base.contains("Simplified Chinese"));

        for zh in ["zh", "zh-CN", "zh-hans", "chinese"] {
            let p = build_brief_prompt_localized(root, "Summary", "CTX", Some(zh));
            for needle in [
                "Simplified Chinese",
                "简体中文",
                "Keep every JSON key",
                "code identifiers, file paths and signatures verbatim",
                "## Output format (strict)",
                "\"sideEffects\"",
                "## Graph context\nCTX",
            ] {
                assert!(p.contains(needle), "zh prompt missing {needle:?}:\n{p}");
            }
            // Instruction sits before the strict output format, not inside the graph context.
            let instr_at = p.find("Simplified Chinese").unwrap();
            let fmt_at = p.find("## Output format (strict)").unwrap();
            assert!(instr_at < fmt_at, "instruction must precede output format");
            // The original base prompt is preserved byte-for-byte around the insertion.
            assert!(p.ends_with("## Graph context\nCTX\n"));
        }
    }

    #[test]
    fn change_prompt_requires_inputs_and_outputs_and_change_set_prompt() {
        let root = Path::new("/tmp/proj");
        let ctx = "Pull request context\n- [modified] src/a.ts (+1 -1)";
        let en = build_change_prompt_localized(root, ctx, None);
        for needle in [
            "Explain this code change for a human reviewer",
            "inputs: REQUIRED",
            "semantic meaning of every parameter, configuration value or data",
            "\"param: string\"",
            "\"config field\"",
            "If the function takes no parameters, explain what it reads instead",
            "outputs: REQUIRED",
            "returns, produces, mutates or provides to callers",
            "thrown errors or emitted events",
            "## Output format (strict)",
            "\"inputs\"",
            "\"outputs\"",
            ctx,
        ] {
            assert!(en.contains(needle), "en change prompt missing {needle:?}:\n{en}");
        }
        assert!(!en.contains("Simplified Chinese"));
        for zh in ["zh", "zh-CN", "chinese"] {
            let zh_prompt = build_change_prompt_localized(root, ctx, Some(zh));
            for needle in [
                "inputs: REQUIRED",
                "outputs: REQUIRED",
                "returns, produces, mutates or provides to callers",
                "Simplified Chinese",
                "简体中文",
                "\"outputs\"",
                ctx,
            ] {
                assert!(
                    zh_prompt.contains(needle),
                    "zh change prompt ({zh}) missing {needle:?}:\n{zh_prompt}"
                );
            }
            assert!(
                zh_prompt.find("Simplified Chinese").unwrap()
                    < zh_prompt.find("## Output format (strict)").unwrap()
            );
        }

        let set_en = build_change_set_prompt_localized(root, ctx, None);
        for needle in [
            "Explain this pull request / change set for a human reviewer",
            "overall purpose — what this PR does and why",
            "at a level a reviewer can hold in their head",
            "main changes in logical order, grouped by area, not every tiny symbol",
            "risks, things to double-check, suggested testing",
            "user-visible or behavioural impact",
            "Cite files relative to the worktree root",
            "## Output format (strict)",
            "\"purpose\"",
            "\"steps\"",
            "\"caveats\"",
            "\"citations\"",
            "\"confidence\"",
            ctx,
        ] {
            assert!(set_en.contains(needle), "change-set prompt missing {needle:?}:\n{set_en}");
        }
        assert!(!set_en.contains("Simplified Chinese"));
        let set_zh = build_change_set_prompt_localized(root, ctx, Some("zh-CN"));
        for needle in [
            "Explain this pull request / change set for a human reviewer",
            "Simplified Chinese",
            "简体中文",
            "\"outputs\"",
            ctx,
        ] {
            assert!(set_zh.contains(needle), "zh change-set prompt missing {needle:?}:\n{set_zh}");
        }
        assert!(
            set_zh.find("Simplified Chinese").unwrap()
                < set_zh.find("## Output format (strict)").unwrap()
        );
    }

    #[test]
    fn agent_rule_prompt_lists_rules_context_and_language() {
        let root = Path::new("/tmp/proj");
        let rules = vec![
            ("r1".to_string(), "No console.log".to_string()),
            ("r2".to_string(), "Require tests".to_string()),
        ];
        let diff = "Changed files (1):\n- [modified] src/a.ts (+1 -0)";
        let en = build_agent_rule_prompt(root, &rules, diff, None);
        for needle in [
            "/tmp/proj",
            "- [r1] No console.log",
            "- [r2] Require tests",
            "\"pass\"",
            "\"fail\"",
            "\"warn\"",
            "no markdown fences",
            "\"results\"",
            "Include every rule id exactly once.",
            diff,
        ] {
            assert!(en.contains(needle), "prompt missing {needle:?}:\n{en}");
        }
        assert!(!en.contains("Simplified Chinese"));

        let zh = build_agent_rule_prompt(root, &rules, diff, Some("zh-CN"));
        for needle in [
            "Simplified Chinese",
            "简体中文",
            "`reason`",
            "\"pass\" | \"fail\" | \"warn\"",
            "- [r1] No console.log",
            diff,
        ] {
            assert!(zh.contains(needle), "zh prompt missing {needle:?}:\n{zh}");
        }
        assert!(
            zh.find("Simplified Chinese").unwrap() < zh.find("## Output format (strict)").unwrap()
        );
    }

    #[test]
    fn parses_clean_json() {
        let raw = r#"{
            "purpose": "Adds two numbers.",
            "inputs": [
                {"name": "a", "meaning": "left operand", "source": "param: number"},
                {"name": "b", "meaning": "right operand", "source": "param: number"}
            ],
            "outputs": "The sum of a and b.",
            "sideEffects": ["none"],
            "steps": ["Compute a + b", "Return result"],
            "caveats": ["Overflows beyond Number.MAX_SAFE_INTEGER"],
            "citations": [
                {"file": "src/math.ts", "startLine": 3, "endLine": 5, "label": "add implementation"}
            ],
            "confidence": "high"
        }"#;
        let b = parse_brief(raw);
        assert_eq!(b.purpose, "Adds two numbers.");
        assert_eq!(b.inputs.len(), 2);
        assert_eq!(b.inputs[0].name, "a");
        assert_eq!(b.inputs[0].meaning, "left operand");
        assert_eq!(b.inputs[0].source.as_deref(), Some("param: number"));
        assert_eq!(b.outputs, "The sum of a and b.");
        assert!(b.side_effects.is_empty(), "none marker should be dropped");
        assert_eq!(b.steps, vec!["Compute a + b", "Return result"]);
        assert_eq!(b.caveats.len(), 1);
        assert_eq!(b.citations.len(), 1);
        assert_eq!(b.citations[0].file.as_deref(), Some("src/math.ts"));
        assert_eq!(b.citations[0].start_line, Some(3));
        assert_eq!(b.citations[0].end_line, Some(5));
        assert_eq!(b.citations[0].label.as_deref(), Some("add implementation"));
        assert_eq!(b.confidence, "high");
    }

    #[test]
    fn parses_json_inside_markdown_fence_and_prose() {
        let raw = "Sure! Here is the brief:\n```json\n{\"purpose\": \"Does X\", \"outputs\": \"Y\", \"confidence\": \"low\"}\n```\nHope that helps.";
        let b = parse_brief(raw);
        assert_eq!(b.purpose, "Does X");
        assert_eq!(b.outputs, "Y");
        assert_eq!(b.confidence, "low");
        assert!(b.inputs.is_empty());
        assert!(b.steps.is_empty());
    }

    #[test]
    fn tolerates_snake_case_missing_fields_and_type_slips() {
        let raw = json!({
            "summary": "Snake case brief",
            "inputs": [{"name": "opts", "description": "options object"}, "retries: how many times to retry"],
            "return": ["value on success", "throws on failure"],
            "side_effects": "Writes to disk\nEmits an event",
            "steps": [{"text": "step object"}, 42],
            "edge_cases": ["empty input"],
            "citations": [
                {"path": "src/a.ts", "line": "12", "end_line": 20, "description": "here"},
                "src/b.ts:3-4"
            ]
        })
        .to_string();
        let b = parse_brief(&raw);
        assert_eq!(b.purpose, "Snake case brief");
        assert_eq!(b.inputs.len(), 2);
        assert_eq!(b.inputs[0].meaning, "options object");
        assert_eq!(b.inputs[1].name, "retries");
        assert_eq!(b.inputs[1].meaning, "how many times to retry");
        assert!(b.outputs.contains("value on success"));
        assert!(b.outputs.contains("throws on failure"));
        assert_eq!(b.side_effects, vec!["Writes to disk", "Emits an event"]);
        assert_eq!(b.steps, vec!["step object", "42"]);
        assert_eq!(b.caveats, vec!["empty input"]);
        assert_eq!(b.citations.len(), 2);
        assert_eq!(b.citations[0].file.as_deref(), Some("src/a.ts"));
        assert_eq!(b.citations[0].start_line, Some(12));
        assert_eq!(b.citations[0].end_line, Some(20));
        assert_eq!(b.citations[1].file.as_deref(), Some("src/b.ts"));
        assert_eq!(b.citations[1].start_line, Some(3));
        assert_eq!(b.citations[1].end_line, Some(4));
        // confidence missing -> medium
        assert_eq!(b.confidence, "medium");
    }

    #[test]
    fn confidence_defaults_and_normalizes() {
        assert_eq!(parse_brief(r#"{"purpose":"x","confidence":"HIGH"}"#).confidence, "high");
        assert_eq!(parse_brief(r#"{"purpose":"x","confidence":"very low"}"#).confidence, "low");
        assert_eq!(parse_brief(r#"{"purpose":"x","confidence":"banana"}"#).confidence, "medium");
        assert_eq!(parse_brief(r#"{"purpose":"x"}"#).confidence, "medium");
    }

    #[test]
    fn missing_fields_default_and_arrays_are_clamped() {
        let long = "x".repeat(2000);
        let big_steps: Vec<String> = (0..100).map(|i| format!("step {i}")).collect();
        let big_inputs: Vec<Value> = (0..50)
            .map(|i| json!({"name": format!("p{i}"), "meaning": long.clone()}))
            .collect();
        let raw = json!({
            "purpose": "p",
            "inputs": big_inputs,
            "steps": big_steps,
            "outputs": long,
            "caveats": [long, ""],
            "confidence": "medium"
        })
        .to_string();
        let b = parse_brief(&raw);
        assert_eq!(b.inputs.len(), MAX_INPUTS);
        assert!(b.inputs[0].meaning.chars().count() <= MAX_INPUT_MEANING_CHARS);
        assert_eq!(b.steps.len(), MAX_STEPS);
        assert!(b.outputs.chars().count() <= MAX_OUTPUTS_CHARS);
        assert_eq!(b.caveats.len(), 1);
        assert!(b.caveats[0].chars().count() <= MAX_LIST_ITEM_CHARS);
        assert!(b.side_effects.is_empty());
    }

    #[test]
    fn unparseable_input_falls_back_to_raw_text_with_low_confidence() {
        let raw = "  I think this function adds numbers, but I could not produce JSON.  ";
        let b = parse_brief(raw);
        assert_eq!(b.purpose, "I think this function adds numbers, but I could not produce JSON.");
        assert!(b.inputs.is_empty());
        assert!(b.outputs.is_empty());
        assert!(b.side_effects.is_empty());
        assert!(b.steps.is_empty());
        assert!(b.caveats.is_empty());
        assert!(b.citations.is_empty());
        assert_eq!(b.confidence, "low");

        // Truncated JSON -> fallback.
        let b2 = parse_brief("{\"purpose\": \"unterminated");
        assert_eq!(b2.confidence, "low");
        assert!(b2.purpose.starts_with("{\"purpose\""));

        // Empty object -> fallback (not an empty medium-confidence brief).
        let b3 = parse_brief("{}");
        assert_eq!(b3.confidence, "low");
        assert_eq!(b3.purpose, "{}");
    }

    #[test]
    fn handles_json_with_braces_in_strings_and_trailing_text() {
        let raw = "prefix {\"purpose\": \"uses {braces} inside\", \"outputs\": \"ok\"} trailing }";
        let b = parse_brief(raw);
        // first '{' .. last '}' is not valid JSON because of the trailing '}', so fallback is fine,
        // but the cleaner variant must parse.
        assert!(!b.purpose.is_empty());
        let clean = "prefix {\"purpose\": \"uses {braces} inside\", \"outputs\": \"ok\"}";
        let b2 = parse_brief(clean);
        assert_eq!(b2.purpose, "uses {braces} inside");
        assert_eq!(b2.outputs, "ok");
    }

    fn setup_project() -> (tempfile::TempDir, PathBuf, Connection) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/a.ts"), "line1\nline2\nline3\nline4\nline5\n").unwrap();
        std::fs::write(root.join("src/b.ts"), "one\ntwo\n").unwrap();
        std::fs::write(root.join("empty.ts"), "").unwrap();
        // Symlink escaping the root.
        #[cfg(unix)]
        {
            let outside = tmp.path().join("secret.txt");
            std::fs::write(&outside, "secret\nsecret2\n").unwrap();
            std::os::unix::fs::symlink(&outside, root.join("src/escape.ts")).unwrap();
        }
        let db = tmp.path().join("proj.db");
        let conn = open_db(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT,
                language TEXT, start_line INTEGER, end_line INTEGER, start_col INTEGER, end_col INTEGER,
                signature TEXT, docstring TEXT, visibility TEXT, is_exported INTEGER, is_async INTEGER, updated_at INTEGER);
             INSERT INTO nodes VALUES ('n1','function','fn','fn','src/a.ts','typescript',2,4,1,1,NULL,NULL,NULL,1,0,1);",
        )
        .unwrap();
        (tmp, root, conn)
    }

    #[test]
    fn validation_checks_files_lines_and_nodes() {
        let (_tmp, root, conn) = setup_project();
        let cited = vec![
            // valid, within range
            Citation { node_id: Some("n1".into()), file: Some("src/a.ts".into()), start_line: Some(2), end_line: Some(4), label: Some("ok".into()) },
            // lines clamped to file length (2 lines)
            Citation::file("src/b.ts", Some(1), Some(999), None),
            // endLine before startLine -> end clamps up to startLine -> (2, 2)
            Citation::file("src/b.ts", Some(2), Some(1), None),
            // missing startLine -> kept as file-level citation with nulls
            Citation::file("src/b.ts", None, None, Some("whole file".into())),
            // line 0 clamps to 1
            Citation::file("./src/b.ts", Some(0), Some(0), None),
            // nonexistent file -> dropped
            Citation::file("src/missing.ts", Some(1), Some(2), None),
            // traversal -> dropped
            Citation::file("../secret.txt", Some(1), Some(1), None),
            Citation::file("src/../../secret.txt", Some(1), Some(1), None),
            // absolute path -> dropped
            Citation::file("/etc/passwd", Some(1), Some(1), None),
            // directory -> dropped
            Citation::file("src", None, None, None),
            // empty file -> lines become null
            Citation::file("empty.ts", Some(5), Some(9), None),
            // invalid nodeId gets nulled, file citation survives; identical to the (2, 1) entry
            // above after validation, so it is deduped
            Citation { node_id: Some("does-not-exist".into()), file: Some("src/b.ts".into()), start_line: Some(2), end_line: None, label: None },
            // invalid nodeId gets nulled, distinct line range survives
            Citation { node_id: Some("does-not-exist".into()), file: Some("src/b.ts".into()), start_line: Some(3), end_line: None, label: None },
            // nodeId only -> derived file + lines from node
            Citation { node_id: Some("n1".into()), file: None, start_line: None, end_line: None, label: Some("node".into()) },
            // bogus nodeId only -> dropped
            Citation { node_id: Some("nope".into()), file: None, start_line: None, end_line: None, label: None },
            // no file and no node -> dropped
            Citation { node_id: None, file: None, start_line: None, end_line: None, label: None },
            // exact duplicate of the first -> deduped
            Citation { node_id: Some("n1".into()), file: Some("src/a.ts".into()), start_line: Some(2), end_line: Some(4), label: Some("ok".into()) },
        ];
        let out = validate_citations(&root, &conn, &cited);
        let summary: Vec<(Option<&str>, Option<u32>, Option<u32>, Option<&str>, Option<&str>)> = out
            .iter()
            .map(|c| {
                (
                    c.file.as_deref(),
                    c.start_line,
                    c.end_line,
                    c.node_id.as_deref(),
                    c.label.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (Some("src/a.ts"), Some(2), Some(4), Some("n1"), Some("ok")),
                // clamped 1..=999 -> 1..=2
                (Some("src/b.ts"), Some(1), Some(2), None, None),
                // endLine (1) clamps up to startLine (2); the invalid-nodeId (3, None) entry
                // collapses into this one after nodeId is nulled and endLine defaults to startLine
                (Some("src/b.ts"), Some(2), Some(2), None, None),
                // missing startLine -> kept with null lines
                (Some("src/b.ts"), None, None, None, Some("whole file")),
                // ./ normalized away, line 0 clamps to 1
                (Some("src/b.ts"), Some(1), Some(1), None, None),
                // empty file -> null lines
                (Some("empty.ts"), None, None, None, None),
                // node-only citation resolved from the graph (distinct label keeps it separate)
                (Some("src/a.ts"), Some(2), Some(4), Some("n1"), Some("node")),
            ]
        );
        #[cfg(unix)]
        {
            // Symlink escape is rejected.
            assert!(validate_citations(&root, &conn, &[Citation::file("src/escape.ts", Some(1), Some(1), None)]).is_empty());
        }
    }

    #[test]
    fn validation_without_nodes_table_nulls_node_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.ts"), "x\ny\n").unwrap();
        let conn = open_db(&tmp.path().join("proj.db")).unwrap();
        // No nodes table at all.
        let out = validate_citations(
            &root,
            &conn,
            &[
                Citation { node_id: Some("n1".into()), file: Some("a.ts".into()), start_line: Some(1), end_line: Some(2), label: None },
                Citation { node_id: Some("n1".into()), file: None, start_line: None, end_line: None, label: None },
            ],
        );
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].node_id, None);
        assert_eq!(out[0].file.as_deref(), Some("a.ts"));
    }

    #[test]
    fn extracts_path_line_citations_from_answers() {
        let (_tmp, root, conn) = setup_project();
        let answer = "The function `fn` (see `src/a.ts:2-4`) calls into b (`src/b.ts:2`).\n\
                      Also relevant: (src/a.ts:99) and src/a.ts:3:7 and ./src/b.ts:1.\n\
                      Bogus: src/nope.ts:10, ../outside.ts:1, http://example.com/a.ts:5, and Math.max:3.\n\
                      Timestamps like 12:30 and ratios 3:1 should not match.";
        let out = extract_citations_from_answer(&root, &conn, answer);
        let pairs: Vec<(String, Option<u32>, Option<u32>)> = out
            .iter()
            .map(|c| (c.file.clone().unwrap(), c.start_line, c.end_line))
            .collect();
        assert!(pairs.contains(&("src/a.ts".into(), Some(2), Some(4))));
        assert!(pairs.contains(&("src/b.ts".into(), Some(2), Some(2))));
        // line 99 is clamped to the 5-line file
        assert!(pairs.contains(&("src/a.ts".into(), Some(5), Some(5))));
        assert!(pairs.contains(&("src/a.ts".into(), Some(3), Some(3))));
        assert!(pairs.contains(&("src/b.ts".into(), Some(1), Some(1))));
        assert!(out.iter().all(|c| c.file.as_deref() != Some("src/nope.ts")));
        assert!(out.iter().all(|c| !c.file.as_deref().unwrap_or("").contains("..")));
        assert!(out.iter().all(|c| !c.file.as_deref().unwrap_or("").contains("example.com")));
        // "src/a.ts:3:7" yields only the start line 3 (the "7" is not treated as a second citation)
        assert_eq!(out.iter().filter(|c| c.file.as_deref() == Some("src/a.ts") && c.start_line == Some(3)).count(), 1);
        // no duplicates
        let mut dedup = out.clone();
        dedup.dedup();
        assert_eq!(dedup.len(), out.len());
        assert!(extract_citations_from_answer(&root, &conn, "no citations here 12:30").is_empty());
    }
}
