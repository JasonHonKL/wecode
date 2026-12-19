//! Review rules: wire models, per-project JSON storage (`<db_path>.rules.json`), default
//! presets, and save-time validation/normalization.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const RULE_NO_PATTERN: &str = "no_pattern";
pub const RULE_FORBID_PATH: &str = "forbid_path";
pub const RULE_REQUIRE_PATH: &str = "require_path";
pub const RULE_AGENT: &str = "agent";

const MAX_TITLE_CHARS: usize = 200;

fn default_true() -> bool {
    true
}

/// A rule checked against a worktree before a PR is created (`ReviewRule` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Rust regex (for `no_pattern`), matched against added lines of the diff.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    /// Glob patterns (for `forbid_path` / `require_path`), e.g. `src/**`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    /// Instruction for the local agent (for `agent` rules).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// True for the built-in presets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin: Option<bool>,
}

/// All configured rules for a project (`ReviewRules` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRules {
    #[serde(default)]
    pub rules: Vec<ReviewRule>,
}

/// One location matched by a rule (`RuleHit` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleHit {
    pub file: String,
    pub line: u32,
    pub text: String,
}

/// Outcome of one rule (`RuleResult` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleResult {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub status: String,
    pub message: String,
    pub hits: Vec<RuleHit>,
}

/// Outcome of running the enabled rules against one worktree (`ReviewValidation` in wire.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewValidation {
    pub worktree_path: String,
    pub base: String,
    pub head: String,
    pub passed: bool,
    pub run_at: i64,
    pub results: Vec<RuleResult>,
}

fn builtin_rule(id: &str, title: &str, pattern: &str) -> ReviewRule {
    ReviewRule {
        id: id.to_string(),
        title: title.to_string(),
        kind: RULE_NO_PATTERN.to_string(),
        enabled: true,
        pattern: Some(pattern.to_string()),
        paths: None,
        prompt: None,
        builtin: Some(true),
    }
}

/// Built-in default rules (used when a project has no rules file yet).
pub fn default_rules() -> ReviewRules {
    ReviewRules {
        rules: vec![
            builtin_rule(
                "builtin-conflict-markers",
                "No merge conflict markers",
                r"^(<{7}|={7}|>{7})",
            ),
            builtin_rule(
                "builtin-debug-leftovers",
                "No leftover debug statements",
                r"console\.log\(|\bdebugger\b|\bdbg!\(",
            ),
            builtin_rule(
                "builtin-secrets",
                "No obvious secrets",
                r"AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{36}|-----BEGIN [A-Z ]*PRIVATE KEY-----",
            ),
        ],
    }
}

/// Per-project rules file path: `<db_path>.rules.json` (next to the project DB).
pub fn rules_path_for_db(db_path: &Path) -> PathBuf {
    let mut path = db_path.as_os_str().to_os_string();
    path.push(".rules.json");
    PathBuf::from(path)
}

/// Load rules for a project. Missing, malformed, or invalid files fall back to the defaults.
pub fn load_rules(db_path: &Path) -> ReviewRules {
    let path = rules_path_for_db(db_path);
    let Ok(raw) = fs::read_to_string(&path) else {
        return default_rules();
    };
    let parsed = match serde_json::from_str::<ReviewRules>(&raw) {
        Ok(rules) => rules,
        Err(_) => return default_rules(),
    };
    normalize_rules(parsed).unwrap_or_else(|_| default_rules())
}

/// Validate + normalize rules, then write them as pretty JSON to `<db_path>.rules.json`.
pub fn save_rules(db_path: &Path, rules: &ReviewRules) -> Result<ReviewRules, String> {
    let normalized = normalize_rules(rules.clone())?;
    let path = rules_path_for_db(db_path);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create rules directory: {e}"))?;
        }
    }
    let raw = serde_json::to_string_pretty(&normalized)
        .map_err(|e| format!("Failed to serialize rules: {e}"))?;
    fs::write(&path, raw).map_err(|e| format!("Failed to write rules file: {e}"))?;
    Ok(normalized)
}

fn next_generated_id(used: &mut HashSet<String>) -> String {
    let mut n = 1usize;
    loop {
        let candidate = format!("rule-{n}");
        if !used.contains(&candidate) {
            used.insert(candidate.clone());
            return candidate;
        }
        n += 1;
    }
}

fn normalize_title(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_TITLE_CHARS).collect())
}

/// Validate and normalize a rule list:
/// - trims titles (required, max 200 chars) and truncates;
/// - trims ids, generating unique `rule-<n>` ids when missing or duplicated;
/// - validates kind-specific fields and strips fields unused by that kind;
/// - validates `no_pattern` regexes and glob patterns for path rules;
/// - falls back to the title when an `agent` rule has no prompt.
pub fn normalize_rules(rules: ReviewRules) -> Result<ReviewRules, String> {
    let mut used_ids: HashSet<String> = HashSet::new();
    let mut out: Vec<ReviewRule> = Vec::with_capacity(rules.rules.len());

    for (idx, rule) in rules.rules.into_iter().enumerate() {
        let title = normalize_title(&rule.title)
            .ok_or_else(|| format!("Rule title is required (rule {}).", idx + 1))?;

        let kind = rule.kind.trim().to_ascii_lowercase();
        if !matches!(
            kind.as_str(),
            RULE_NO_PATTERN | RULE_FORBID_PATH | RULE_REQUIRE_PATH | RULE_AGENT
        ) {
            return Err(format!(
                "Invalid rule kind `{}` for rule `{title}` (expected no_pattern, forbid_path, require_path or agent).",
                rule.kind.trim()
            ));
        }

        let desired_id = rule.id.trim();
        let id = if !desired_id.is_empty() && !used_ids.contains(desired_id) {
            used_ids.insert(desired_id.to_string());
            desired_id.to_string()
        } else {
            next_generated_id(&mut used_ids)
        };

        let builtin = if rule.builtin == Some(true) {
            Some(true)
        } else {
            None
        };

        let normalized = match kind.as_str() {
            RULE_NO_PATTERN => {
                let pattern = rule
                    .pattern
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string();
                if pattern.is_empty() {
                    return Err(format!(
                        "Invalid pattern: pattern is required for rule `{title}`."
                    ));
                }
                regex::Regex::new(&pattern)
                    .map_err(|e| format!("Invalid pattern: {e}"))?;
                ReviewRule {
                    id,
                    title,
                    kind,
                    enabled: rule.enabled,
                    pattern: Some(pattern),
                    paths: None,
                    prompt: None,
                    builtin,
                }
            }
            RULE_FORBID_PATH | RULE_REQUIRE_PATH => {
                let raw_paths = rule.paths.unwrap_or_default();
                if raw_paths.is_empty() {
                    return Err(format!(
                        "Paths are required for rule `{title}` (non-empty glob patterns)."
                    ));
                }
                let mut paths: Vec<String> = Vec::with_capacity(raw_paths.len());
                for raw in raw_paths {
                    let glob = raw.trim();
                    if glob.is_empty() {
                        return Err(format!(
                            "Paths must be non-empty glob patterns (rule `{title}`)."
                        ));
                    }
                    globset::Glob::new(glob)
                        .map_err(|e| format!("Invalid glob pattern `{glob}`: {e}"))?;
                    paths.push(glob.to_string());
                }
                ReviewRule {
                    id,
                    title,
                    kind,
                    enabled: rule.enabled,
                    pattern: None,
                    paths: Some(paths),
                    prompt: None,
                    builtin,
                }
            }
            RULE_AGENT => {
                let prompt = rule
                    .prompt
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| title.clone());
                ReviewRule {
                    id,
                    title,
                    kind,
                    enabled: rule.enabled,
                    pattern: None,
                    paths: None,
                    prompt: Some(prompt),
                    builtin,
                }
            }
            _ => unreachable!("kind validated above"),
        };
        out.push(normalized);
    }

    Ok(ReviewRules { rules: out })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(kind: &str) -> ReviewRule {
        ReviewRule {
            id: "r".into(),
            title: "T".into(),
            kind: kind.into(),
            enabled: true,
            pattern: None,
            paths: None,
            prompt: None,
            builtin: None,
        }
    }

    #[test]
    fn defaults_and_missing_or_malformed_file_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("projects").join("project.db");
        let rules = load_rules(&db);
        assert_eq!(rules, default_rules());
        assert_eq!(rules.rules.len(), 3);
        for r in &rules.rules {
            assert_eq!(r.kind, "no_pattern");
            assert!(r.enabled);
            assert_eq!(r.builtin, Some(true));
            assert!(r.pattern.is_some());
            assert!(r.paths.is_none() && r.prompt.is_none());
        }
        let by_id = |id: &str| rules.rules.iter().find(|r| r.id == id).unwrap();
        assert_eq!(
            by_id("builtin-conflict-markers").pattern.as_deref(),
            Some(r"^(<{7}|={7}|>{7})")
        );
        assert_eq!(
            by_id("builtin-debug-leftovers").pattern.as_deref(),
            Some(r"console\.log\(|\bdebugger\b|\bdbg!\(")
        );
        assert_eq!(
            by_id("builtin-secrets").pattern.as_deref(),
            Some(r"AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{36}|-----BEGIN [A-Z ]*PRIVATE KEY-----")
        );

        // Malformed JSON falls back to defaults.
        let path = rules_path_for_db(&db);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "{not json").unwrap();
        assert_eq!(load_rules(&db), default_rules());
        // Valid JSON with semantically invalid rules also falls back to defaults.
        fs::write(
            &path,
            r#"{"rules":[{"id":"x","title":"Bad","kind":"no_pattern","enabled":true,"pattern":"("}]}"#,
        )
        .unwrap();
        assert_eq!(load_rules(&db), default_rules());
    }

    #[test]
    fn save_normalizes_validates_and_roundtrips() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("projects").join("p.db");
        let input = ReviewRules {
            rules: vec![
                ReviewRule {
                    id: "  ".into(),
                    title: "  No TODO  ".into(),
                    kind: "no_pattern".into(),
                    enabled: true,
                    pattern: Some(r"TODO|FIXME".into()),
                    paths: Some(vec!["src/**".into()]),
                    prompt: Some("unused".into()),
                    builtin: None,
                },
                ReviewRule {
                    id: "custom".into(),
                    title: "x".repeat(300),
                    kind: "agent".into(),
                    enabled: false,
                    pattern: None,
                    paths: None,
                    prompt: Some("   ".into()),
                    builtin: Some(false),
                },
                ReviewRule {
                    id: "path-rule".into(),
                    title: "Forbid dist".into(),
                    kind: "forbid_path".into(),
                    enabled: true,
                    pattern: Some("unused".into()),
                    paths: Some(vec![" dist/** ".into(), "build/**".into()]),
                    prompt: None,
                    builtin: None,
                },
                ReviewRule {
                    id: "agent-rule".into(),
                    title: "Check API use".into(),
                    kind: "agent".into(),
                    enabled: true,
                    pattern: None,
                    paths: None,
                    prompt: Some("  Prefer stable APIs  ".into()),
                    builtin: Some(true),
                },
                ReviewRule {
                    id: "agent-rule".into(),
                    title: "Require docs".into(),
                    kind: "require_path".into(),
                    enabled: true,
                    pattern: None,
                    paths: Some(vec!["docs/**".into()]),
                    prompt: None,
                    builtin: None,
                },
            ],
        };
        let saved = save_rules(&db, &input).unwrap();
        let ids: Vec<&str> = saved.rules.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids[0], "rule-1");
        assert_eq!(ids[1], "custom");
        assert_eq!(ids[2], "path-rule");
        assert_eq!(ids[3], "agent-rule");
        assert!(ids[4].starts_with("rule-"));
        let unique: HashSet<&str> = ids.iter().copied().collect();
        assert_eq!(unique.len(), ids.len(), "ids must be unique");

        assert_eq!(saved.rules[0].title, "No TODO");
        assert_eq!(saved.rules[0].pattern.as_deref(), Some("TODO|FIXME"));
        assert!(saved.rules[0].paths.is_none());
        assert!(saved.rules[0].prompt.is_none());
        assert_eq!(saved.rules[1].title.chars().count(), 200);
        assert_eq!(
            saved.rules[1].prompt.as_deref(),
            Some(saved.rules[1].title.as_str()),
            "agent prompt falls back to the title"
        );
        assert_eq!(saved.rules[1].builtin, None);
        assert_eq!(
            saved.rules[2].paths.as_deref(),
            Some(&["dist/**".to_string(), "build/**".to_string()][..])
        );
        assert!(saved.rules[2].pattern.is_none() && saved.rules[2].prompt.is_none());
        assert_eq!(saved.rules[3].prompt.as_deref(), Some("Prefer stable APIs"));
        assert_eq!(saved.rules[3].builtin, Some(true));
        assert_eq!(saved.rules[4].kind, "require_path");
        assert_eq!(saved.rules[4].paths.as_deref(), Some(&["docs/**".to_string()][..]));

        // Persisted as pretty JSON in <db>.rules.json and loads back identically.
        let path = rules_path_for_db(&db);
        assert_eq!(path, PathBuf::from(format!("{}.rules.json", db.display())));
        assert!(path.exists());
        let disk = fs::read_to_string(&path).unwrap();
        assert!(disk.contains('\n') && disk.contains("\"No TODO\""), "{disk}");
        assert!(path.to_string_lossy().ends_with("p.db.rules.json"));
        assert_eq!(load_rules(&db), saved);

        // Unused optional fields are stripped from serialization.
        let json = serde_json::to_value(&saved).unwrap();
        assert!(json["rules"][0].get("paths").is_none());
        assert!(json["rules"][0].get("prompt").is_none());
        assert!(json["rules"][1].get("builtin").is_none());
        assert_eq!(json["rules"][0]["enabled"], true);
    }

    #[test]
    fn invalid_rules_are_rejected_without_writing() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("p.db");
        let one = |r: ReviewRule| ReviewRules { rules: vec![r] };

        // Invalid regex.
        let mut r = rule("no_pattern");
        r.pattern = Some("(".into());
        let err = save_rules(&db, &one(r)).unwrap_err();
        assert!(err.starts_with("Invalid pattern:"), "{err}");
        // Missing pattern.
        let err = save_rules(&db, &one(rule("no_pattern"))).unwrap_err();
        assert!(err.to_lowercase().contains("pattern"), "{err}");
        // Invalid glob.
        let mut r = rule("forbid_path");
        r.paths = Some(vec!["[".into()]);
        let err = save_rules(&db, &one(r)).unwrap_err();
        assert!(err.to_lowercase().contains("glob"), "{err}");
        // Empty paths / blank glob entry.
        let mut r = rule("require_path");
        r.paths = Some(vec![]);
        assert!(save_rules(&db, &one(r)).is_err());
        let mut r = rule("require_path");
        r.paths = Some(vec!["  ".into()]);
        assert!(save_rules(&db, &one(r)).is_err());
        // Unknown kind.
        assert!(save_rules(&db, &one(rule("bogus"))).is_err());
        // Empty title.
        let mut r = rule("no_pattern");
        r.title = "   ".into();
        r.pattern = Some("x".into());
        let err = save_rules(&db, &one(r)).unwrap_err();
        assert!(err.to_lowercase().contains("title"), "{err}");

        assert!(!rules_path_for_db(&db).exists(), "failed saves must not write a file");
    }

    #[test]
    fn empty_rule_list_roundtrips() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("p.db");
        let saved = save_rules(&db, &ReviewRules::default()).unwrap();
        assert!(saved.rules.is_empty());
        assert!(load_rules(&db).rules.is_empty(), "an explicitly empty list is valid");
    }
}
