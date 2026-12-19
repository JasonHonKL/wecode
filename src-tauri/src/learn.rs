//! Learn tab: agent-generated "Extend with agent" mini lessons (3–5 tiny steps, optionally a
//! standalone JavaScript TODO lab), streamed over `learn:event`.

use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

const MAX_TOPIC_CHARS: usize = 2_000;
const MAX_EXISTING_TITLES: usize = 30;
const MAX_EXISTING_TITLE_CHARS: usize = 140;
const MAX_CONTEXT_FILES: usize = 10;
const MAX_CONTEXT_ENTRY_LINES: usize = 10;
const MAX_CHUNK_CHARS: usize = 4_000;
const INVALID_MODULE_ERR: &str = "The agent did not return a valid lesson.";
const MAX_STEPS: usize = 8;
const MAX_STEP_HEADING_CHARS: usize = 120;
const MAX_STEP_BODY_CHARS: usize = 600;
const MAX_LAB_INTRO_CHARS: usize = 500;
const MAX_LAB_CODE_CHARS: usize = 12_000;
const MAX_LAB_TESTS: usize = 8;
const MAX_HINT_CHARS: usize = 400;
const DEFAULT_HINTS: [&str; 3] = [
    "Break the problem into smaller steps.",
    "Trace one small example by hand.",
    "Peek at the solution only after a real attempt.",
];

// ---------------------------------------------------------------------------
// Wire models
// ---------------------------------------------------------------------------

/// One tiny lesson step (`LearnModuleStep` in wire.ts).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnModuleStep {
    #[serde(default)]
    pub heading: String,
    #[serde(default)]
    pub body: String,
}

/// One lab test (`LearnLabTest` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnLabTest {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub args: Vec<Value>,
    #[serde(default)]
    pub expected: Value,
}

/// Hands-on JavaScript TODO lab (`LearnLabSpec` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnLabSpec {
    pub title: String,
    pub fn_name: String,
    pub intro: String,
    pub starter: String,
    pub tests: Vec<LearnLabTest>,
    pub hints: Vec<String>,
    pub solution: String,
}

/// A short generated lesson (`LearnModule` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnModule {
    #[serde(default)]
    pub id: Option<String>,
    pub title: String,
    pub goal: String,
    pub minutes: u32,
    pub steps: Vec<LearnModuleStep>,
    #[serde(default)]
    pub lab: Option<LearnLabSpec>,
}

/// Learn generation event (`LearnEvent` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnEvent {
    pub request_id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(default)]
    pub delta: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub module: Option<LearnModule>,
}

impl LearnEvent {
    pub fn status(request_id: &str, message: &str) -> Self {
        LearnEvent {
            request_id: request_id.to_string(),
            event_type: "status".to_string(),
            delta: None,
            message: Some(message.to_string()),
            module: None,
        }
    }

    pub fn chunk(request_id: &str, delta: &str) -> Self {
        LearnEvent {
            request_id: request_id.to_string(),
            event_type: "chunk".to_string(),
            delta: Some(delta.to_string()),
            message: None,
            module: None,
        }
    }

    pub fn done(request_id: &str, module: &LearnModule) -> Self {
        LearnEvent {
            request_id: request_id.to_string(),
            event_type: "done".to_string(),
            delta: None,
            message: None,
            module: Some(module.clone()),
        }
    }

    pub fn error(request_id: &str, message: &str) -> Self {
        LearnEvent {
            request_id: request_id.to_string(),
            event_type: "error".to_string(),
            delta: None,
            message: Some(message.to_string()),
            module: None,
        }
    }
}

pub type LearnEmit = Arc<dyn Fn(LearnEvent) + Send + Sync>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn cap_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn is_valid_js_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_' || first == '$') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn collect_indexed_files(nodes: &[wecode_core::FileTreeNode], out: &mut Vec<String>, limit: usize) {
    for node in nodes {
        if out.len() >= limit {
            return;
        }
        if node.is_dir {
            collect_indexed_files(&node.children, out, limit);
        } else if !node.path.trim().is_empty() {
            out.push(node.path.clone());
        }
    }
}

fn build_learn_context(
    project_root: &Path,
    db_path: &Path,
    existing_titles: &[String],
) -> String {
    let project_name = project_root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| project_root.to_string_lossy().to_string());
    let mut ctx = String::new();
    ctx.push_str("## Project context\n");
    ctx.push_str(&format!("Project: {project_name}\n"));
    ctx.push_str(&format!("Project root: {}\n", project_root.display()));

    if let Ok(stats) = wecode_core::get_stats(db_path) {
        ctx.push_str(&format!(
            "Graph stats: {} files, {} nodes, {} edges\n",
            stats.files, stats.nodes, stats.edges
        ));
    }

    if let Ok(payload) = wecode_core::get_entry_points(db_path, 5) {
        let mut lines: Vec<String> = Vec::new();
        for item in &payload.top_level {
            if lines.len() >= MAX_CONTEXT_ENTRY_LINES {
                break;
            }
            lines.push(format!(
                "- top-level file `{}` (calls: {}, reaches: {})",
                item.node.file_path, item.call_count, item.reaches
            ));
        }
        for item in &payload.tests {
            if lines.len() >= MAX_CONTEXT_ENTRY_LINES {
                break;
            }
            lines.push(format!(
                "- test file `{}` (reaches: {})",
                item.node.file_path, item.reaches
            ));
        }
        for hub in &payload.hubs {
            if lines.len() >= MAX_CONTEXT_ENTRY_LINES {
                break;
            }
            lines.push(format!(
                "- hub `{}` ({}:{}, dependents: {})",
                hub.node.name, hub.node.file_path, hub.node.start_line, hub.dependents
            ));
        }
        if lines.is_empty() {
            ctx.push_str("Entry points & hubs:\n- (none detected)\n");
        } else {
            ctx.push_str("Entry points & hubs:\n");
            for line in lines {
                ctx.push_str(&line);
                ctx.push('\n');
            }
        }
    } else {
        ctx.push_str("Entry points & hubs:\n- (graph not available yet)\n");
    }

    if let Ok(tree) = wecode_core::get_file_tree(db_path) {
        let mut files: Vec<String> = Vec::new();
        collect_indexed_files(&tree, &mut files, MAX_CONTEXT_FILES);
        if !files.is_empty() {
            ctx.push_str("Indexed files (sample):\n");
            for file in files {
                ctx.push_str(&format!("- {file}\n"));
            }
        }
    }

    ctx.push_str("Existing lesson/lab titles (avoid duplicates and overlapping topics):\n");
    let titles: Vec<String> = existing_titles
        .iter()
        .filter_map(|t| {
            let trimmed = t.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(cap_chars(trimmed, MAX_EXISTING_TITLE_CHARS))
            }
        })
        .take(MAX_EXISTING_TITLES)
        .collect();
    if titles.is_empty() {
        ctx.push_str("- (none)\n");
    } else {
        for title in titles {
            ctx.push_str(&format!("- {title}\n"));
        }
    }

    let installed: Vec<String> = ["claude", "opencode", "codex"]
        .iter()
        .map(|id| {
            format!(
                "{id}: {}",
                if crate::agents::executable_on_path(id) {
                    "available"
                } else {
                    "not installed"
                }
            )
        })
        .collect();
    ctx.push_str(&format!("Installed agent CLIs: {}\n", installed.join(", ")));
    ctx
}

/// Build the lesson-generation prompt with compact project context, existing titles (to avoid
/// duplicates), strict JSON schema, and teaching/lab constraints. zh adds a Simplified Chinese
/// instruction for human-readable strings while keeping code identifiers/code in English.
pub fn build_learn_prompt(
    project_root: &Path,
    db_path: &Path,
    topic: &str,
    existing_titles: &[String],
    language: Option<&str>,
) -> String {
    let zh = wecode_explain::brief::normalize_language(language) == "zh";
    let mut out = String::new();
    out.push_str(&build_learn_context(project_root, db_path, existing_titles));
    out.push('\n');
    out.push_str("You are a friendly tutor designing a very short, ADHD-friendly, interactive lesson for this app's Learn tab, grounded in the project above.\n\n");
    out.push_str(&format!("Topic requested by the user: {}\n\n", topic.trim()));
    out.push_str(
        "## Lesson requirements\n\
         - Reply with ONLY a single JSON object (no markdown fences, no prose before or after) with exactly this schema:\n\
         {\"title\": string, \"goal\": string, \"minutes\": number, \"steps\": [{\"heading\": string, \"body\": string}], \"lab\": {\"title\": string, \"fnName\": string, \"intro\": string, \"starter\": string, \"tests\": [{\"name\": string, \"args\": [any], \"expected\": any}], \"hints\": [string, string, string], \"solution\": string} | null}\n\
         - title: short, at most 80 characters.\n\
         - goal: one sentence describing what the learner will be able to do.\n\
         - minutes: integer between 3 and 30 (aim for one 5–10 minute sitting).\n\
         - steps: 3 to 5 items; each heading is short; each body is at most 2 short sentences in plain language, no walls of text. You may mention real symbols or files from the project context.\n\
         - lab: optional but strongly preferred when the topic suits coding. If no meaningful coding lab fits the topic, set \"lab\": null.\n\
           - fnName: a valid camelCase JavaScript identifier for a standalone pure JavaScript function with no imports/require, DOM, network or Node APIs.\n\
           - starter: a complete runnable function declaration with `// TODO:` comments and a placeholder return so most tests fail (at most 40 lines).\n\
           - tests: 4 to 6 deterministic tests with name, JSON-serializable args (array) and expected (number/string/boolean/array/plain object/null — no undefined/NaN/functions), covering normal and edge cases.\n\
           - hints: exactly 3 progressive hints (nudge → approach → almost-there, never the full code).\n\
           - solution: a complete function that passes every test (at most 40 lines).\n\
         - Avoid duplicating the existing titles above; do not invent unrelated work; keep the whole lesson short enough for one 5–10 minute sitting.\n",
    );
    if zh {
        out.push_str(
            "\n## Language\n\
             All human-readable text — title, goal, step headings and bodies, lab title/intro, test names and hints — must be written in Simplified Chinese (简体中文). Keep code identifiers, fnName, starter and solution code in English.\n",
        );
    }
    out
}

// ---------------------------------------------------------------------------
// Tolerant parsing + normalization
// ---------------------------------------------------------------------------

fn strip_code_fences(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let body = match rest.find('\n') {
            Some(idx) => &rest[idx + 1..],
            None => rest,
        };
        let body = body.trim_end();
        return body.strip_suffix("```").unwrap_or(body).trim();
    }
    trimmed
}

fn normalize_lab(value: &Value) -> Option<LearnLabSpec> {
    let obj = value.as_object()?;
    let fn_name = obj
        .get("fnName")
        .or_else(|| obj.get("fn_name"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !is_valid_js_identifier(fn_name) {
        return None;
    }
    let starter = obj
        .get("starter")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let solution = obj
        .get("solution")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if starter.is_empty() || solution.is_empty() {
        return None;
    }
    let starter = cap_chars(starter, MAX_LAB_CODE_CHARS);
    let solution = cap_chars(solution, MAX_LAB_CODE_CHARS);

    let intro = obj
        .get("intro")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let intro = cap_chars(intro, MAX_LAB_INTRO_CHARS);

    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fn_name)
        .to_string();

    let mut tests: Vec<LearnLabTest> = Vec::new();
    if let Some(items) = obj.get("tests").and_then(Value::as_array) {
        for (idx, item) in items.iter().enumerate() {
            if tests.len() >= MAX_LAB_TESTS {
                break;
            }
            let Some(test) = item.as_object() else {
                continue;
            };
            // `expected` must exist as a key (any JSON value including null).
            let Some(expected) = test.get("expected").cloned() else {
                continue;
            };
            let name = test
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("Test {}", idx + 1));
            let args = test
                .get("args")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            tests.push(LearnLabTest {
                name,
                args,
                expected,
            });
        }
    }
    if tests.is_empty() {
        return None;
    }

    let mut hints: Vec<String> = Vec::new();
    if let Some(items) = obj.get("hints").and_then(Value::as_array) {
        for item in items {
            let Some(text) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            hints.push(cap_chars(text, MAX_HINT_CHARS));
            if hints.len() >= 3 {
                break;
            }
        }
    }
    for hint in DEFAULT_HINTS {
        if hints.len() >= 3 {
            break;
        }
        hints.push(hint.to_string());
    }
    hints.truncate(3);

    Some(LearnLabSpec {
        title,
        fn_name: fn_name.to_string(),
        intro,
        starter,
        tests,
        hints,
        solution,
    })
}

/// Parse the agent's lesson JSON tolerantly (strip fences, take first `{`..last `}`) and
/// normalize every field to the wire schema bounds. Invalid/missing title or no usable steps
/// returns `"The agent did not return a valid lesson."`.
pub fn parse_learn_module(raw: &str) -> Result<LearnModule, String> {
    let unfenced = strip_code_fences(raw);
    let (Some(start), Some(end)) = (unfenced.find('{'), unfenced.rfind('}')) else {
        return Err(INVALID_MODULE_ERR.to_string());
    };
    if end <= start {
        return Err(INVALID_MODULE_ERR.to_string());
    }
    let parsed: Value = serde_json::from_str(&unfenced[start..=end])
        .map_err(|_| INVALID_MODULE_ERR.to_string())?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| INVALID_MODULE_ERR.to_string())?;

    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| INVALID_MODULE_ERR.to_string())?
        .to_string();
    let goal = obj
        .get("goal")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let minutes = obj
        .get("minutes")
        .and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_f64().map(|f| f.round() as i64))
        })
        .unwrap_or(8)
        .clamp(3, 30) as u32;

    let mut steps: Vec<LearnModuleStep> = Vec::new();
    if let Some(items) = obj.get("steps").and_then(Value::as_array) {
        for item in items {
            if steps.len() >= MAX_STEPS {
                break;
            }
            let Some(step) = item.as_object() else {
                continue;
            };
            let heading = step
                .get("heading")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let body = step
                .get("body")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if heading.is_empty() || body.is_empty() {
                continue;
            }
            steps.push(LearnModuleStep {
                heading: cap_chars(heading, MAX_STEP_HEADING_CHARS),
                body: cap_chars(body, MAX_STEP_BODY_CHARS),
            });
        }
    }
    if steps.is_empty() {
        return Err(INVALID_MODULE_ERR.to_string());
    }

    let lab = match obj.get("lab") {
        Some(Value::Object(_)) => normalize_lab(&obj["lab"]),
        _ => None,
    };

    Ok(LearnModule {
        id: None,
        title,
        goal,
        minutes,
        steps,
        lab,
    })
}

// ---------------------------------------------------------------------------
// Generation (streaming via explain runner)
// ---------------------------------------------------------------------------

fn split_chunks(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let chars: Vec<char> = text.chars().collect();
    chars
        .chunks(MAX_CHUNK_CHARS)
        .map(|chunk| chunk.iter().collect())
        .filter(|s: &String| !s.is_empty())
        .collect()
}

/// Validate inputs, build context/prompt, run the local agent read-only from the project root
/// (cancellable via `wecode_explain::cancel_request(request_id)`), stream `LearnEvent`s, and
/// return the parsed lesson. Emits `status ("planning lesson")` → chunks → `done(module)`, or
/// `error` on any failure.
#[allow(clippy::too_many_arguments)]
pub fn generate_learn_module_core(
    project_root: &Path,
    db_path: &Path,
    request_id: &str,
    topic: &str,
    existing_titles: Option<&[String]>,
    agent: &str,
    model: Option<&str>,
    language: Option<&str>,
    emit: LearnEmit,
) -> Result<LearnModule, String> {
    let result = generate_learn_module_inner(
        project_root,
        db_path,
        request_id,
        topic,
        existing_titles,
        agent,
        model,
        language,
        &emit,
    );
    if let Err(err) = &result {
        emit(LearnEvent::error(request_id, err));
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn generate_learn_module_inner(
    project_root: &Path,
    db_path: &Path,
    request_id: &str,
    topic: &str,
    existing_titles: Option<&[String]>,
    agent: &str,
    model: Option<&str>,
    language: Option<&str>,
    emit: &LearnEmit,
) -> Result<LearnModule, String> {
    if request_id.trim().is_empty() {
        return Err("requestId is required".to_string());
    }
    let topic = topic.trim();
    if topic.is_empty() {
        return Err("Topic is required".to_string());
    }
    if topic.chars().count() > MAX_TOPIC_CHARS {
        return Err(format!(
            "Topic is too long (max {MAX_TOPIC_CHARS} characters)"
        ));
    }
    let kind = wecode_explain::agents::AgentKind::from_id(agent)
        .ok_or_else(|| format!("unknown agent `{agent}` (expected claude, opencode or codex)"))?;
    let model = crate::agents::normalize_worker_model(model);
    let existing_titles = existing_titles.unwrap_or(&[]);
    let prompt = build_learn_prompt(project_root, db_path, topic, existing_titles, language);

    emit(LearnEvent::status(request_id, "planning lesson"));
    let req = request_id.to_string();
    let emit_delta = emit.clone();
    let delta_cb = move |text: &str| {
        for chunk in split_chunks(text) {
            emit_delta(LearnEvent::chunk(&req, &chunk));
        }
    };
    let out = wecode_explain::agents::run_agent(
        kind,
        project_root,
        &prompt,
        None,
        model.as_deref(),
        request_id,
        wecode_explain::agents::DEFAULT_TIMEOUT,
        &delta_cb,
    )
    .map_err(|e| format!("Learn agent failed: {e}"))?;

    let module = parse_learn_module(&out.text)?;
    emit(LearnEvent::done(request_id, &module));
    Ok(module)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_module_json() -> String {
        json!({
            "title": "  Closure Counter  ",
            "goal": "  Write a counter factory.  ",
            "minutes": 8,
            "steps": [
                {"heading": "  What is a closure?  ", "body": "  A function keeps access to its outer scope.  "},
                {"heading": "Return a function", "body": "The inner function remembers the count."},
                {"heading": "Test it", "body": "Call the returned function twice."}
            ],
            "lab": {
                "title": "  Counter lab  ",
                "fnName": "makeCounter",
                "intro": "  Implement a counter.  ",
                "starter": "function makeCounter() {\n  // TODO: implement\n  return null;\n}",
                "tests": [
                    {"name": "starts at zero", "args": [], "expected": 0},
                    {"name": "increments", "args": [1], "expected": 1},
                    {"name": "accepts null", "args": [null], "expected": null}
                ],
                "hints": ["Think about a variable in the outer function.", "Return an inner function.", "Increment before returning."],
                "solution": "function makeCounter() {\n  let n = 0;\n  return () => ++n;\n}"
            }
        })
        .to_string()
    }

    #[test]
    fn parses_valid_module_and_serializes_camel_case() {
        let module = parse_learn_module(&sample_module_json()).unwrap();
        assert_eq!(module.title, "Closure Counter");
        assert_eq!(module.goal, "Write a counter factory.");
        assert_eq!(module.minutes, 8);
        assert_eq!(module.steps.len(), 3);
        assert_eq!(module.steps[0].heading, "What is a closure?");
        assert_eq!(module.steps[0].body, "A function keeps access to its outer scope.");
        let lab = module.lab.as_ref().unwrap();
        assert_eq!(lab.title, "Counter lab");
        assert_eq!(lab.fn_name, "makeCounter");
        assert_eq!(lab.intro, "Implement a counter.");
        assert_eq!(lab.tests.len(), 3);
        assert_eq!(lab.tests[0].name, "starts at zero");
        assert_eq!(lab.tests[0].expected, json!(0));
        assert_eq!(lab.tests[2].expected, Value::Null);
        assert_eq!(lab.hints.len(), 3);
        assert_eq!(lab.hints[0], "Think about a variable in the outer function.");

        let v = serde_json::to_value(&module).unwrap();
        assert_eq!(v["title"], "Closure Counter");
        assert_eq!(v["minutes"], 8);
        assert_eq!(v["id"], Value::Null);
        assert_eq!(v["lab"]["fnName"], "makeCounter");
        assert_eq!(v["lab"]["tests"][0]["args"], json!([]));
        assert_eq!(v["lab"]["tests"][0]["expected"], json!(0));
        assert!(v["steps"][0]["heading"].is_string());
    }

    #[test]
    fn parses_fenced_and_noisy_json() {
        let raw = format!("```json\n{}\n```", sample_module_json());
        let module = parse_learn_module(&raw).unwrap();
        assert_eq!(module.title, "Closure Counter");

        let noisy = format!(
            "Sure! Here is your lesson:\n```json\n{}\n```\nHope it helps!",
            sample_module_json()
        );
        let module = parse_learn_module(&noisy).unwrap();
        assert_eq!(module.title, "Closure Counter");
        assert!(module.lab.is_some());
    }

    #[test]
    fn missing_lab_and_invalid_lab_fields_drop_lab() {
        let no_lab = json!({
            "title": "Git basics",
            "goal": "Understand commits",
            "minutes": 6,
            "steps": [{"heading": "Commit", "body": "Save a snapshot."}]
        });
        let module = parse_learn_module(&no_lab.to_string()).unwrap();
        assert!(module.lab.is_none());
        let v = serde_json::to_value(&module).unwrap();
        assert_eq!(v["lab"], Value::Null);

        let null_lab = json!({
            "title": "Git basics",
            "steps": [{"heading": "Commit", "body": "Save a snapshot."}],
            "lab": null
        });
        assert!(parse_learn_module(&null_lab.to_string()).unwrap().lab.is_none());

        for bad_fn in ["", "1bad", "foo-bar", "has space", "a.b"] {
            let mut value: Value = serde_json::from_str(&sample_module_json()).unwrap();
            value["lab"]["fnName"] = json!(bad_fn);
            let module = parse_learn_module(&value.to_string()).unwrap();
            assert!(module.lab.is_none(), "fnName {bad_fn:?} should drop lab");
        }
        let mut value: Value = serde_json::from_str(&sample_module_json()).unwrap();
        value["lab"]["starter"] = json!("   ");
        assert!(parse_learn_module(&value.to_string()).unwrap().lab.is_none());
        let mut value: Value = serde_json::from_str(&sample_module_json()).unwrap();
        value["lab"]["solution"] = json!("");
        assert!(parse_learn_module(&value.to_string()).unwrap().lab.is_none());
    }

    #[test]
    fn lab_tests_hints_and_length_caps_are_normalized() {
        let tests = vec![
            json!({"name": "good", "args": [1], "expected": 2}),
            json!({"name": "missing expected", "args": [1]}),
            json!({"args": [2, 3], "expected": [5]}),
            json!({"name": "null expected", "expected": null}),
            json!("not an object"),
            json!({"name": "bad args", "args": "nope", "expected": true}),
            json!({"expected": 1}),
            json!({"expected": 2}),
            json!({"expected": 3}),
            json!({"expected": 4}),
            json!({"expected": 5}),
            json!({"expected": 6}),
        ];
        let raw = json!({
            "title": "Tests cap",
            "minutes": 8,
            "steps": [{"heading": "Step", "body": "Body"}],
            "lab": {
                "fnName": "_sum$1",
                "starter": "s".repeat(13_000),
                "solution": "x".repeat(13_000),
                "intro": "i".repeat(700),
                "tests": tests,
                "hints": ["  h1  ", "", "h2", "h3", "h4"]
            }
        });
        let module = parse_learn_module(&raw.to_string()).unwrap();
        let lab = module.lab.as_ref().unwrap();
        assert_eq!(lab.fn_name, "_sum$1");
        assert_eq!(lab.starter.chars().count(), MAX_LAB_CODE_CHARS);
        assert_eq!(lab.solution.chars().count(), MAX_LAB_CODE_CHARS);
        assert_eq!(lab.intro.chars().count(), MAX_LAB_INTRO_CHARS);
        assert_eq!(lab.title, "_sum$1", "title defaults to fnName");
        assert_eq!(lab.tests.len(), MAX_LAB_TESTS);
        assert_eq!(lab.tests[0].name, "good");
        assert_eq!(lab.tests[1].name, "Test 3", "default name uses 1-based position");
        assert_eq!(lab.tests[1].args, vec![json!(2), json!(3)]);
        assert_eq!(lab.tests[1].expected, json!([5]));
        assert_eq!(lab.tests[2].expected, Value::Null);
        assert!(lab.tests[3].args.is_empty(), "non-array args default to []");
        assert_eq!(lab.hints, vec!["h1", "h2", "h3"]);

        // Fewer hints padded to exactly 3 with generic hints.
        let mut value: Value = serde_json::from_str(&sample_module_json()).unwrap();
        value["lab"]["hints"] = json!(["Only hint"]);
        let module = parse_learn_module(&value.to_string()).unwrap();
        let hints = &module.lab.unwrap().hints;
        assert_eq!(hints.len(), 3);
        assert_eq!(hints[0], "Only hint");
        assert_eq!(hints[1], DEFAULT_HINTS[0]);
        assert_eq!(hints[2], DEFAULT_HINTS[1]);

        // No valid tests -> lab dropped.
        let mut value: Value = serde_json::from_str(&sample_module_json()).unwrap();
        value["lab"]["tests"] = json!([{"name": "no expected"}, "junk"]);
        assert!(parse_learn_module(&value.to_string()).unwrap().lab.is_none());

        // Long hints capped at 400 chars.
        let mut value: Value = serde_json::from_str(&sample_module_json()).unwrap();
        value["lab"]["hints"] = json!(["x".repeat(500), "y".repeat(500), "z".repeat(500)]);
        let module = parse_learn_module(&value.to_string()).unwrap();
        assert!(module
            .lab
            .unwrap()
            .hints
            .iter()
            .all(|h| h.chars().count() == MAX_HINT_CHARS));
    }

    #[test]
    fn steps_minutes_and_invalid_output_bounds() {
        let raw = json!({
            "title": "Tiny steps",
            "minutes": 999,
            "steps": [
                {"heading": "h".repeat(200), "body": "b".repeat(800)},
                {"heading": "Good", "body": "Body"},
                {"heading": "", "body": "skipped"},
                {"heading": "skip body", "body": "   "}
            ]
        });
        let module = parse_learn_module(&raw.to_string()).unwrap();
        assert_eq!(module.minutes, 30);
        assert_eq!(module.steps.len(), 2);
        assert_eq!(module.steps[0].heading.chars().count(), MAX_STEP_HEADING_CHARS);
        assert_eq!(module.steps[0].body.chars().count(), MAX_STEP_BODY_CHARS);

        let mut value: Value = serde_json::from_str(&sample_module_json()).unwrap();
        value["minutes"] = json!(1);
        assert_eq!(parse_learn_module(&value.to_string()).unwrap().minutes, 3);
        value.as_object_mut().unwrap().remove("minutes");
        assert_eq!(parse_learn_module(&value.to_string()).unwrap().minutes, 8);

        // Steps capped at 8.
        let many_steps: Vec<Value> = (0..12)
            .map(|i| json!({"heading": format!("H{i}"), "body": format!("B{i}")}))
            .collect();
        let raw = json!({"title": "Many steps", "steps": many_steps});
        assert_eq!(parse_learn_module(&raw.to_string()).unwrap().steps.len(), 8);

        for bad in [
            "not json at all",
            "{}",
            "{\"title\":\"\"}",
            "{\"title\":\"   \",\"steps\":[{\"heading\":\"H\",\"body\":\"B\"}]}",
            "{\"title\":\"No steps\",\"steps\":[]}",
            "{\"title\":\"Bad steps\",\"steps\":[{\"heading\":\"\",\"body\":\"x\"}]}",
        ] {
            let err = parse_learn_module(bad).unwrap_err();
            assert_eq!(err, INVALID_MODULE_ERR, "input {bad}");
        }
    }

    #[test]
    fn prompt_includes_project_context_titles_schema_and_zh_instruction() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("learning-project");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(
            root.join("src/math.ts"),
            "export function doubleValue(n: number): number {\n  return n * 2;\n}\n",
        )
        .unwrap();
        let db = tmp.path().join("graph.db");
        wecode_core::index_project(&root, &db, &|_| {}).unwrap();

        let titles: Vec<String> = (0..35)
            .map(|i| format!("Existing Lesson {i} {}", "x".repeat(200)))
            .collect();
        let prompt = build_learn_prompt(&root, &db, "Closures", &titles, None);
        for needle in [
            "You are a friendly tutor designing a very short, ADHD-friendly, interactive lesson for this app's Learn tab, grounded in the project above.",
            "Project: learning-project",
            "Graph stats:",
            "Entry points & hubs:",
            "Indexed files (sample):",
            "- src/math.ts",
            "Existing lesson/lab titles (avoid duplicates and overlapping topics):",
            "Topic requested by the user: Closures",
            "Reply with ONLY a single JSON object (no markdown fences, no prose before or after)",
            "\"fnName\"",
            "\"expected\"",
            "\"hints\"",
            "\"solution\"",
            "\"lab\": null",
            "// TODO:",
            "3 to 5 items",
            "4 to 6 deterministic tests",
            "exactly 3 progressive hints",
            "5–10 minute sitting",
        ] {
            assert!(prompt.contains(needle), "learn prompt missing {needle:?}:\n{prompt}");
        }
        let expected_29: String = format!("Existing Lesson 29 {}", "x".repeat(200))
            .chars()
            .take(140)
            .collect();
        assert_eq!(expected_29.chars().count(), 140);
        assert!(prompt.contains(&format!("- {expected_29}\n")));
        assert!(!prompt.contains("Existing Lesson 30"));
        assert!(prompt.chars().count() < 50_000);
        assert!(!prompt.contains("Simplified Chinese"));

        let zh = build_learn_prompt(&root, &db, "闭包", &["已有课程".into()], Some("zh-CN"));
        for needle in [
            "Simplified Chinese",
            "简体中文",
            "All human-readable text",
            "Keep code identifiers, fnName, starter and solution code in English",
            "- 已有课程",
        ] {
            assert!(zh.contains(needle), "zh learn prompt missing {needle:?}:\n{zh}");
        }

        // Unindexed/missing DB is tolerated (no error; context simply omits graph sections).
        let prompt = build_learn_prompt(&root, &tmp.path().join("missing.db"), "Basics", &[], None);
        assert!(prompt.contains("Project: learning-project"));
        assert!(!prompt.contains("Graph stats:"));
    }

    #[test]
    fn validation_errors_before_spawning_agent() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        std::fs::create_dir_all(&root).unwrap();
        let db = tmp.path().join("graph.db");
        let events: Arc<std::sync::Mutex<Vec<LearnEvent>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let emit: LearnEmit = Arc::new(move |ev| sink.lock().unwrap().push(ev));

        let err = generate_learn_module_core(&root, &db, "", "Topic", None, "claude", None, None, emit.clone())
            .unwrap_err();
        assert!(err.contains("requestId"), "{err}");
        let err = generate_learn_module_core(&root, &db, "req-1", "   ", None, "claude", None, None, emit.clone())
            .unwrap_err();
        assert!(err.contains("Topic"), "{err}");
        let long_topic = "x".repeat(2001);
        let err = generate_learn_module_core(&root, &db, "req-2", &long_topic, None, "claude", None, None, emit.clone())
            .unwrap_err();
        assert!(err.contains("too long"), "{err}");
        let err = generate_learn_module_core(&root, &db, "req-3", "Topic", None, "bogus", None, None, emit.clone())
            .unwrap_err();
        assert!(err.contains("unknown agent"), "{err}");
        let evs = events.lock().unwrap().clone();
        assert_eq!(evs.len(), 4);
        assert!(evs.iter().all(|e| e.event_type == "error" && e.module.is_none()));
    }
}
