//! Wire models. These serialize to the exact camelCase JSON shapes in `src/types/wire.ts`.

use serde::{Deserialize, Serialize};

pub const TARGET_NODE: &str = "node";
pub const TARGET_FOLDER: &str = "folder";
pub const TARGET_CHANGE: &str = "change";
pub const TARGET_CHANGE_SET: &str = "change_set";
pub const KIND_BRIEF: &str = "brief";
pub const KIND_FOLDER_SUMMARY: &str = "folder_summary";
pub const KIND_CHANGE_BRIEF: &str = "change_brief";
pub const KIND_CHANGE_SET_BRIEF: &str = "change_set_brief";

/// Annotation kind for a target kind (`node` -> `brief`, `folder` -> `folder_summary`).
pub fn kind_for_target(target_kind: &str) -> Option<&'static str> {
    match target_kind {
        TARGET_NODE => Some(KIND_BRIEF),
        TARGET_FOLDER => Some(KIND_FOLDER_SUMMARY),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    pub installed: bool,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefInput {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub meaning: String,
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Citation {
    #[serde(default)]
    pub node_id: Option<String>,
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub start_line: Option<u32>,
    #[serde(default)]
    pub end_line: Option<u32>,
    #[serde(default)]
    pub label: Option<String>,
}

impl Citation {
    pub fn file(file: &str, start_line: Option<u32>, end_line: Option<u32>, label: Option<&str>) -> Self {
        Citation {
            node_id: None,
            file: Some(file.to_string()),
            start_line,
            end_line,
            label: label.map(|s| s.to_string()),
        }
    }
}

fn default_confidence() -> String {
    "medium".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Brief {
    #[serde(default)]
    pub purpose: String,
    #[serde(default)]
    pub inputs: Vec<BriefInput>,
    #[serde(default)]
    pub outputs: String,
    #[serde(default)]
    pub side_effects: Vec<String>,
    #[serde(default)]
    pub steps: Vec<String>,
    #[serde(default)]
    pub caveats: Vec<String>,
    #[serde(default)]
    pub citations: Vec<Citation>,
    #[serde(default = "default_confidence")]
    pub confidence: String,
}

impl Default for Brief {
    fn default() -> Self {
        Brief {
            purpose: String::new(),
            inputs: Vec::new(),
            outputs: String::new(),
            side_effects: Vec::new(),
            steps: Vec::new(),
            caveats: Vec::new(),
            citations: Vec::new(),
            confidence: default_confidence(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationRecord {
    pub id: String,
    pub target_kind: String,
    pub target_id: String,
    pub kind: String,
    pub content_hash: String,
    pub payload: Brief,
    pub agent: String,
    #[serde(default)]
    pub model: Option<String>,
    pub created_at: i64,
    #[serde(default)]
    pub fresh: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainEvent {
    pub request_id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(default)]
    pub delta: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub record: Option<AnnotationRecord>,
}

impl ExplainEvent {
    pub fn status(request_id: &str, message: &str) -> Self {
        ExplainEvent {
            request_id: request_id.to_string(),
            event_type: "status".to_string(),
            delta: None,
            message: Some(message.to_string()),
            record: None,
        }
    }

    pub fn chunk(request_id: &str, delta: &str) -> Self {
        ExplainEvent {
            request_id: request_id.to_string(),
            event_type: "chunk".to_string(),
            delta: Some(delta.to_string()),
            message: None,
            record: None,
        }
    }

    pub fn done(request_id: &str, record: AnnotationRecord) -> Self {
        ExplainEvent {
            request_id: request_id.to_string(),
            event_type: "done".to_string(),
            delta: None,
            message: None,
            record: Some(record),
        }
    }

    pub fn error(request_id: &str, message: &str) -> Self {
        ExplainEvent {
            request_id: request_id.to_string(),
            event_type: "error".to_string(),
            delta: None,
            message: Some(message.to_string()),
            record: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadInfo {
    pub id: String,
    pub target_kind: String,
    pub target_id: String,
    pub title: String,
    pub agent: String,
    #[serde(default)]
    pub session_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMessage {
    pub id: String,
    pub thread_id: String,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub citations: Vec<Citation>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskEvent {
    pub request_id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(default)]
    pub delta: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub thread: Option<ThreadInfo>,
    #[serde(default)]
    pub reply: Option<ThreadMessage>,
}

impl AskEvent {
    pub fn status(request_id: &str, message: &str) -> Self {
        AskEvent {
            request_id: request_id.to_string(),
            event_type: "status".to_string(),
            delta: None,
            message: Some(message.to_string()),
            thread: None,
            reply: None,
        }
    }

    pub fn chunk(request_id: &str, delta: &str) -> Self {
        AskEvent {
            request_id: request_id.to_string(),
            event_type: "chunk".to_string(),
            delta: Some(delta.to_string()),
            message: None,
            thread: None,
            reply: None,
        }
    }

    pub fn done(request_id: &str, thread: ThreadInfo, reply: ThreadMessage) -> Self {
        AskEvent {
            request_id: request_id.to_string(),
            event_type: "done".to_string(),
            delta: None,
            message: None,
            thread: Some(thread),
            reply: Some(reply),
        }
    }

    pub fn error(request_id: &str, message: &str) -> Self {
        AskEvent {
            request_id: request_id.to_string(),
            event_type: "error".to_string(),
            delta: None,
            message: Some(message.to_string()),
            thread: None,
            reply: None,
        }
    }
}

/// Verdict returned by an agent-judged review rule (`run_agent_rule_check`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRuleVerdict {
    pub id: String,
    /// `"pass"` | `"fail"` | `"warn"`.
    pub status: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskResult {
    pub thread: ThreadInfo,
    pub reply: ThreadMessage,
}

/// A symbol that still needs a brief, used by the one-click batch explain job
/// (`BriefCandidate` in wire.ts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefCandidate {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub qualified_name: String,
    pub file_path: String,
    pub start_line: u32,
    pub end_line: u32,
    #[serde(default)]
    pub signature: Option<String>,
    pub is_exported: bool,
}

/// Coverage of stored briefs plus the next unexplained symbols (`BriefCoverage` in wire.ts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefCoverage {
    /// Explainable symbols (function / method / class / interface) in the graph.
    pub total: usize,
    /// Symbols that already have at least one stored brief.
    pub explained: usize,
    /// Unexplained symbols, in explain order (functions first, then by file/line).
    pub candidates: Vec<BriefCandidate>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn event_type_renames_and_nulls() {
        let ev = ExplainEvent::chunk("r1", "hi");
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(
            v,
            json!({
                "requestId": "r1",
                "type": "chunk",
                "delta": "hi",
                "message": null,
                "record": null
            })
        );

        let ask = AskEvent::error("r2", "boom");
        let v = serde_json::to_value(&ask).unwrap();
        assert_eq!(
            v,
            json!({
                "requestId": "r2",
                "type": "error",
                "delta": null,
                "message": "boom",
                "thread": null,
                "reply": null
            })
        );
    }

    #[test]
    fn brief_and_citation_shapes() {
        let brief = Brief {
            purpose: "p".into(),
            inputs: vec![BriefInput {
                name: "a".into(),
                meaning: "m".into(),
                source: None,
            }],
            outputs: "o".into(),
            side_effects: vec![],
            steps: vec!["s".into()],
            caveats: vec![],
            citations: vec![Citation {
                node_id: None,
                file: Some("src/a.ts".into()),
                start_line: Some(1),
                end_line: Some(2),
                label: Some("l".into()),
            }],
            confidence: "high".into(),
        };
        let v = serde_json::to_value(&brief).unwrap();
        assert_eq!(
            v,
            json!({
                "purpose": "p",
                "inputs": [{"name": "a", "meaning": "m", "source": null}],
                "outputs": "o",
                "sideEffects": [],
                "steps": ["s"],
                "caveats": [],
                "citations": [{"nodeId": null, "file": "src/a.ts", "startLine": 1, "endLine": 2, "label": "l"}],
                "confidence": "high"
            })
        );
        let back: Brief = serde_json::from_value(v).unwrap();
        assert_eq!(back, brief);
    }

    #[test]
    fn annotation_and_agent_shapes() {
        let rec = AnnotationRecord {
            id: "ann_1".into(),
            target_kind: "node".into(),
            target_id: "n1".into(),
            kind: "brief".into(),
            content_hash: "abc".into(),
            payload: Brief::default(),
            agent: "claude".into(),
            model: None,
            created_at: 42,
            fresh: true,
        };
        let v = serde_json::to_value(&rec).unwrap();
        assert_eq!(v["targetKind"], "node");
        assert_eq!(v["targetId"], "n1");
        assert_eq!(v["contentHash"], "abc");
        assert_eq!(v["createdAt"], 42);
        assert_eq!(v["model"], serde_json::Value::Null);
        assert_eq!(v["fresh"], true);

        let info = AgentInfo {
            id: "codex".into(),
            name: "Codex".into(),
            installed: false,
            version: None,
            path: None,
        };
        let v = serde_json::to_value(&info).unwrap();
        assert_eq!(v["installed"], false);
        assert_eq!(v["version"], serde_json::Value::Null);
        assert_eq!(v["path"], serde_json::Value::Null);
    }
}
