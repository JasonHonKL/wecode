//! High-level orchestration: cached Briefs, streaming explanations, and follow-up Q&A threads.

use std::collections::HashMap;
use std::path::Path;

use anyhow::{anyhow, bail, Result};
use rusqlite::Connection;

use crate::agents::{self, AgentErrorKind, AgentKind};
use crate::brief::{
    build_agent_rule_prompt, build_brief_prompt_localized, build_change_prompt_localized,
    build_change_set_prompt_localized, extract_citations_from_answer, normalize_language,
    parse_brief, validate_citations,
};
use crate::graph_context::{
    build_folder_context, build_node_context, build_other_node_context, folder_content_hash,
    folder_exists, get_node_row, node_content_hash, normalize_folder, table_exists,
};
use crate::model::{
    kind_for_target, AgentRuleVerdict, AnnotationRecord, AskEvent, AskResult, BriefCandidate,
    BriefCoverage, ExplainEvent, ThreadInfo, ThreadMessage, KIND_CHANGE_BRIEF,
    KIND_CHANGE_SET_BRIEF, TARGET_CHANGE, TARGET_CHANGE_SET, TARGET_FOLDER, TARGET_NODE,
};
use crate::store;
use crate::util::{now_ms, one_line, truncate_chars};

const ASK_NODE_CONTEXT_CHARS: usize = 12_000;
const ASK_FOLDER_CONTEXT_CHARS: usize = 8_000;
const ASK_HISTORY_MESSAGES: usize = 12;
const ASK_HISTORY_CHARS: usize = 12_000;
const ASK_MESSAGE_CHARS: usize = 2_500;
const TITLE_MAX_CHARS: usize = 60;

fn validate_target_kind(target_kind: &str) -> Result<()> {
    if kind_for_target(target_kind).is_none() {
        bail!("invalid target kind `{target_kind}` (expected \"node\" or \"folder\")");
    }
    Ok(())
}

fn parse_agent(agent_id: &str) -> Result<AgentKind> {
    AgentKind::from_id(agent_id).ok_or_else(|| {
        anyhow!("unknown agent `{agent_id}` (expected one of: claude, codex, opencode)")
    })
}

fn target_exists(conn: &Connection, target_kind: &str, target_id: &str) -> bool {
    match target_kind {
        TARGET_NODE => get_node_row(conn, target_id).is_some(),
        TARGET_FOLDER => folder_exists(conn, target_id),
        _ => false,
    }
}

/// Current content hash for freshness checks: node source slice, or folder `(path, hash)` set.
fn current_hash(
    conn: &Connection,
    root: &Path,
    target_kind: &str,
    target_id: &str,
) -> Result<String> {
    match target_kind {
        TARGET_NODE => node_content_hash(conn, root, target_id),
        TARGET_FOLDER => folder_content_hash(conn, target_id),
        other => bail!("invalid target kind `{other}`"),
    }
}

/// Language-qualified cache key: English keeps the plain content hash (so existing annotations
/// stay valid), Chinese stores `"<base>:zh"`. `lang` must already be normalized.
fn language_hash(base: String, lang: &str) -> String {
    if lang == "en" {
        base
    } else {
        format!("{base}:{lang}")
    }
}

// ---------------------------------------------------------------------------
// Annotations
// ---------------------------------------------------------------------------

/// Latest annotation for a target in the default (English) language. See
/// [`get_annotation_localized`].
pub fn get_annotation(
    db_path: &Path,
    root: &Path,
    target_kind: &str,
    target_id: &str,
) -> Result<Option<AnnotationRecord>> {
    get_annotation_localized(db_path, root, target_kind, target_id, None)
}

/// Latest annotation for a target, with `fresh` telling whether its stored content hash still
/// matches the current source (node slice / folder file hashes) for the requested language
/// (`"zh"`/`"zh-cn"`/... → Chinese cache key, everything else → English). `None` when never
/// annotated.
pub fn get_annotation_localized(
    db_path: &Path,
    root: &Path,
    target_kind: &str,
    target_id: &str,
    language: Option<&str>,
) -> Result<Option<AnnotationRecord>> {
    validate_target_kind(target_kind)?;
    let lang = normalize_language(language);
    let conn = store::open_db(db_path)?;
    let Some(row) = store::latest_annotation(&conn, target_kind, target_id)? else {
        return Ok(None);
    };
    let current = language_hash(current_hash(&conn, root, target_kind, target_id)?, lang);
    let fresh = row.content_hash == current;
    Ok(Some(row.into_record(fresh)))
}

// ---------------------------------------------------------------------------
// Batch brief coverage ("Explain all functions")
// ---------------------------------------------------------------------------

const BRIEF_KINDS_SQL: &str = "('function','method','class','interface')";

fn empty_brief_coverage() -> BriefCoverage {
    BriefCoverage {
        total: 0,
        explained: 0,
        candidates: Vec::new(),
    }
}

fn brief_candidate_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BriefCandidate> {
    Ok(BriefCandidate {
        id: row.get(0)?,
        kind: row.get(1)?,
        name: row.get(2)?,
        qualified_name: row.get(3)?,
        file_path: row.get(4)?,
        start_line: row.get::<_, i64>(5)?.max(0) as u32,
        end_line: row.get::<_, i64>(6)?.max(0) as u32,
        signature: row.get(7)?,
        is_exported: row.get::<_, i64>(8)? != 0,
    })
}

/// Coverage of stored node briefs plus the next unexplained symbols for the one-click batch
/// explain job.
///
/// Explainable kinds are `function`, `method`, `class`, `interface`. `explained` counts those
/// nodes that have at least one annotation row with `target_kind = 'node'` and
/// `kind = 'brief'` (any content hash, including language-suffixed `:zh` hashes; freshness is
/// ignored for coverage). `candidates` are the remaining unexplained nodes ordered by kind
/// priority (function, method, class, interface), then `file_path`, `start_line`, `id`.
/// `limit == 0` defaults to 200 and is clamped to `1..=1000`; `total`/`explained` always cover
/// the whole graph. Missing/empty databases or missing graph/annotation tables yield zeros and
/// no candidates rather than an error.
pub fn brief_coverage(db_path: &Path, limit: usize) -> Result<BriefCoverage> {
    let limit = if limit == 0 {
        200
    } else {
        limit.clamp(1, 1000)
    };
    if !db_path.exists() {
        return Ok(empty_brief_coverage());
    }
    let conn = Connection::open(db_path)?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(5_000));
    if !table_exists(&conn, "nodes") {
        return Ok(empty_brief_coverage());
    }
    let has_annotations = table_exists(&conn, "annotations");

    let total: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM nodes WHERE kind IN {BRIEF_KINDS_SQL}"),
        [],
        |row| row.get(0),
    )?;
    let explained: i64 = if has_annotations {
        conn.query_row(
            &format!(
                "SELECT COUNT(*) FROM nodes n
                 WHERE n.kind IN {BRIEF_KINDS_SQL}
                   AND EXISTS (
                     SELECT 1 FROM annotations a
                     WHERE a.target_kind = 'node' AND a.kind = 'brief' AND a.target_id = n.id
                   )"
            ),
            [],
            |row| row.get(0),
        )?
    } else {
        0
    };

    let not_explained_clause = if has_annotations {
        "AND NOT EXISTS (
            SELECT 1 FROM annotations a
            WHERE a.target_kind = 'node' AND a.kind = 'brief' AND a.target_id = n.id
        )"
    } else {
        ""
    };
    let sql = format!(
        "SELECT n.id, n.kind, n.name, COALESCE(n.qualified_name, ''), COALESCE(n.file_path, ''),
                COALESCE(n.start_line, 0), COALESCE(n.end_line, 0), n.signature,
                COALESCE(n.is_exported, 0)
         FROM nodes n
         WHERE n.kind IN {BRIEF_KINDS_SQL}
           {not_explained_clause}
         ORDER BY CASE n.kind
                    WHEN 'function' THEN 0
                    WHEN 'method' THEN 1
                    WHEN 'class' THEN 2
                    WHEN 'interface' THEN 3
                    ELSE 4
                  END,
                  n.file_path ASC, n.start_line ASC, n.id ASC
         LIMIT ?1"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([limit as i64], brief_candidate_from_row)?;
    let mut candidates: Vec<BriefCandidate> = Vec::new();
    for row in rows {
        candidates.push(row?);
    }

    Ok(BriefCoverage {
        total: total.max(0) as usize,
        explained: explained.max(0) as usize,
        candidates,
    })
}

// ---------------------------------------------------------------------------
// Change explanations (branch review)
// ---------------------------------------------------------------------------

/// Latest cached change explanation for `target_id` at `content_hash`, with freshness computed
/// against the language-qualified hash (plain for `en`, `"<hash>:zh"` for `zh`).
pub fn get_change_annotation(
    db_path: &Path,
    target_id: &str,
    content_hash: &str,
    language: Option<&str>,
) -> Result<Option<AnnotationRecord>> {
    let lang = normalize_language(language);
    let conn = store::open_db(db_path)?;
    let Some(row) = store::latest_annotation(&conn, TARGET_CHANGE, target_id)? else {
        return Ok(None);
    };
    let effective = language_hash(content_hash.to_string(), lang);
    let fresh = row.content_hash == effective;
    Ok(Some(row.into_record(fresh)))
}

/// Explain a code change for a reviewer, streaming `ExplainEvent`s like
/// [`explain_target_localized`]. `root` is the project/worktree root used both as the agent's
/// working directory and to validate citations against files on disk. `context_text` is the
/// review context (old/new source, condensed diff, direct callers/callees).
#[allow(clippy::too_many_arguments)]
pub fn explain_change(
    db_path: &Path,
    root: &Path,
    target_id: &str,
    content_hash: &str,
    context_text: &str,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    force: bool,
    request_id: &str,
    on_event: &(dyn Fn(ExplainEvent) + Send + Sync),
) -> Result<AnnotationRecord> {
    match explain_change_inner(
        db_path,
        root,
        target_id,
        content_hash,
        context_text,
        agent_id,
        model,
        language,
        force,
        request_id,
        on_event,
    ) {
        Ok(record) => Ok(record),
        Err(err) => {
            on_event(ExplainEvent::error(request_id, &err.to_string()));
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn explain_change_inner(
    db_path: &Path,
    root: &Path,
    target_id: &str,
    content_hash: &str,
    context_text: &str,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    force: bool,
    request_id: &str,
    on_event: &(dyn Fn(ExplainEvent) + Send + Sync),
) -> Result<AnnotationRecord> {
    let agent = parse_agent(agent_id)?;
    let lang = normalize_language(language);
    let effective_hash = language_hash(content_hash.to_string(), lang);
    let conn = store::open_db(db_path)?;

    if !force {
        if let Some(row) = store::latest_annotation(&conn, TARGET_CHANGE, target_id)? {
            if row.content_hash == effective_hash {
                let record = row.into_record(true);
                on_event(ExplainEvent::status(request_id, "cached"));
                on_event(ExplainEvent::done(request_id, record.clone()));
                return Ok(record);
            }
        }
    }

    on_event(ExplainEvent::status(request_id, "running agent"));
    let prompt = build_change_prompt_localized(root, context_text, Some(lang));
    let effective_model = agents::effective_model(model);
    let req = request_id.to_string();
    let out = {
        let delta = |text: &str| on_event(ExplainEvent::chunk(&req, text));
        agents::run_agent(
            agent,
            root,
            &prompt,
            None,
            effective_model,
            request_id,
            agents::DEFAULT_TIMEOUT,
            &delta,
        )?
    };

    let mut brief = parse_brief(&out.text);
    brief.citations = validate_citations(root, &conn, &brief.citations);
    let record = store::insert_annotation(
        &conn,
        TARGET_CHANGE,
        target_id,
        KIND_CHANGE_BRIEF,
        &effective_hash,
        &brief,
        agent.id(),
        effective_model.map(str::to_string),
    )?;
    on_event(ExplainEvent::done(request_id, record.clone()));
    Ok(record)
}

// ---------------------------------------------------------------------------
// PR / change-set overview explanations
// ---------------------------------------------------------------------------

/// Latest cached PR / change-set overview for `target_id` at `content_hash`, with freshness
/// computed against the language-qualified hash (plain for `en`, `"<hash>:zh"` for `zh`).
pub fn get_change_set_annotation(
    db_path: &Path,
    target_id: &str,
    content_hash: &str,
    language: Option<&str>,
) -> Result<Option<AnnotationRecord>> {
    let lang = normalize_language(language);
    let conn = store::open_db(db_path)?;
    let Some(row) = store::latest_annotation(&conn, TARGET_CHANGE_SET, target_id)? else {
        return Ok(None);
    };
    let effective = language_hash(content_hash.to_string(), lang);
    let fresh = row.content_hash == effective;
    Ok(Some(row.into_record(fresh)))
}

/// Explain a whole PR / change set for a reviewer, streaming `ExplainEvent`s like
/// [`explain_change`]. Stores annotations as `target_kind = "change_set"`,
/// `kind = "change_set_brief"`. `root` is the worktree root used as the agent's working
/// directory and for citation validation.
#[allow(clippy::too_many_arguments)]
pub fn explain_change_set(
    db_path: &Path,
    root: &Path,
    target_id: &str,
    content_hash: &str,
    context_text: &str,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    force: bool,
    request_id: &str,
    on_event: &(dyn Fn(ExplainEvent) + Send + Sync),
) -> Result<AnnotationRecord> {
    match explain_change_set_inner(
        db_path,
        root,
        target_id,
        content_hash,
        context_text,
        agent_id,
        model,
        language,
        force,
        request_id,
        on_event,
    ) {
        Ok(record) => Ok(record),
        Err(err) => {
            on_event(ExplainEvent::error(request_id, &err.to_string()));
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn explain_change_set_inner(
    db_path: &Path,
    root: &Path,
    target_id: &str,
    content_hash: &str,
    context_text: &str,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    force: bool,
    request_id: &str,
    on_event: &(dyn Fn(ExplainEvent) + Send + Sync),
) -> Result<AnnotationRecord> {
    let agent = parse_agent(agent_id)?;
    let lang = normalize_language(language);
    let effective_hash = language_hash(content_hash.to_string(), lang);
    let conn = store::open_db(db_path)?;

    if !force {
        if let Some(row) = store::latest_annotation(&conn, TARGET_CHANGE_SET, target_id)? {
            if row.content_hash == effective_hash {
                let record = row.into_record(true);
                on_event(ExplainEvent::status(request_id, "cached"));
                on_event(ExplainEvent::done(request_id, record.clone()));
                return Ok(record);
            }
        }
    }

    on_event(ExplainEvent::status(request_id, "running agent"));
    let prompt = build_change_set_prompt_localized(root, context_text, Some(lang));
    let effective_model = agents::effective_model(model);
    let req = request_id.to_string();
    let out = {
        let delta = |text: &str| on_event(ExplainEvent::chunk(&req, text));
        agents::run_agent(
            agent,
            root,
            &prompt,
            None,
            effective_model,
            request_id,
            agents::DEFAULT_TIMEOUT,
            &delta,
        )?
    };

    let mut brief = parse_brief(&out.text);
    brief.citations = validate_citations(root, &conn, &brief.citations);
    let record = store::insert_annotation(
        &conn,
        TARGET_CHANGE_SET,
        target_id,
        KIND_CHANGE_SET_BRIEF,
        &effective_hash,
        &brief,
        agent.id(),
        effective_model.map(str::to_string),
    )?;
    on_event(ExplainEvent::done(request_id, record.clone()));
    Ok(record)
}

// ---------------------------------------------------------------------------
// Agent-judged review rules
// ---------------------------------------------------------------------------

const AGENT_RULE_REASON_MAX_CHARS: usize = 500;

/// Parse the agent's JSON verdicts for `rules` tolerantly: locate the first `{` through the last
/// `}`, map results by id, clamp unknown statuses to `"warn"`, and fill missing verdicts with a
/// per-rule warning. Unreadable output makes every rule a warning (never a hard failure).
pub(crate) fn parse_agent_rule_verdicts(
    rules: &[(String, String)],
    raw: &str,
) -> Vec<AgentRuleVerdict> {
    if rules.is_empty() {
        return Vec::new();
    }
    let unreadable = || -> Vec<AgentRuleVerdict> {
        rules
            .iter()
            .map(|(id, _)| AgentRuleVerdict {
                id: id.clone(),
                status: "warn".to_string(),
                reason: "Could not read the agent's verdict.".to_string(),
            })
            .collect()
    };

    let Some(start) = raw.find('{') else {
        return unreadable();
    };
    let Some(end) = raw.rfind('}') else {
        return unreadable();
    };
    if end <= start {
        return unreadable();
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw[start..=end]) else {
        return unreadable();
    };
    let Some(items) = value.get("results").and_then(|v| v.as_array()) else {
        return unreadable();
    };

    let mut by_id: HashMap<String, (String, String)> = HashMap::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if id.is_empty() {
            continue;
        }
        let raw_status = obj
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let status = match raw_status.as_str() {
            "pass" => "pass",
            "fail" => "fail",
            _ => "warn",
        }
        .to_string();
        let raw_reason = obj
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let reason = if raw_reason.is_empty() {
            "No reason provided.".to_string()
        } else {
            truncate_chars(raw_reason, AGENT_RULE_REASON_MAX_CHARS)
        };
        by_id.insert(id, (status, reason));
    }

    rules
        .iter()
        .map(|(id, _)| match by_id.get(id) {
            Some((status, reason)) => AgentRuleVerdict {
                id: id.clone(),
                status: status.clone(),
                reason: reason.clone(),
            },
            None => AgentRuleVerdict {
                id: id.clone(),
                status: "warn".to_string(),
                reason: "The agent did not return a verdict for this rule.".to_string(),
            },
        })
        .collect()
}

/// Ask the local agent to judge `rules` (`(id, instruction)` pairs) against `diff_context`.
/// Runs in `root` with an optional model; the child is registered under `request_id` so
/// `cancel_request(request_id)` cancels it. Tolerant parsing never fails validation on malformed
/// agent output (unknown/missing verdicts become `"warn"`).
#[allow(clippy::too_many_arguments)]
pub fn run_agent_rule_check(
    root: &Path,
    rules: &[(String, String)],
    diff_context: &str,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    request_id: &str,
) -> Result<Vec<AgentRuleVerdict>> {
    if rules.is_empty() {
        return Ok(Vec::new());
    }
    let agent = parse_agent(agent_id)?;
    let lang = normalize_language(language);
    let prompt = build_agent_rule_prompt(root, rules, diff_context, Some(lang));
    let effective_model = agents::effective_model(model);
    let out = agents::run_agent(
        agent,
        root,
        &prompt,
        None,
        effective_model,
        request_id,
        agents::DEFAULT_TIMEOUT,
        &|_delta: &str| {},
    )?;
    Ok(parse_agent_rule_verdicts(rules, &out.text))
}

fn build_explain_prompt(
    conn: &Connection,
    root: &Path,
    target_kind: &str,
    target_id: &str,
    language: Option<&str>,
) -> Result<String> {
    match target_kind {
        TARGET_NODE => {
            let ctx = build_node_context(conn, root, target_id)?;
            let qname = if ctx.qualified_name.is_empty() || ctx.qualified_name == ctx.name {
                String::new()
            } else {
                format!(" (qualified name `{}`)", ctx.qualified_name)
            };
            let summary = format!(
                "Target to explain: the {} `{}`{} defined in `{}` at lines {}-{}.",
                ctx.kind, ctx.name, qname, ctx.file_path, ctx.start_line, ctx.end_line
            );
            Ok(build_brief_prompt_localized(root, &summary, &ctx.text, language))
        }
        TARGET_FOLDER => {
            let folder = normalize_folder(target_id);
            let text = build_folder_context(conn, root, &folder)?;
            let summary = format!(
                "Target to explain: the folder `{folder}` — treat it as a module and explain its purpose, responsibilities, the main pieces it contains, and how it fits into the rest of the project."
            );
            Ok(build_brief_prompt_localized(root, &summary, &text, language))
        }
        other => bail!("invalid target kind `{other}`"),
    }
}

/// Explain a node or folder with the chosen agent CLI and cache the resulting Brief.
///
/// Events: `status` ("cached" or "running agent") → zero or more `chunk` → `done` (record), or
/// `error`. A fresh cached annotation is returned immediately (status "cached" + done) unless
/// `force` is true.
#[allow(clippy::too_many_arguments)]
pub fn explain_target(
    db_path: &Path,
    root: &Path,
    target_kind: &str,
    target_id: &str,
    agent_id: &str,
    force: bool,
    request_id: &str,
    on_event: &(dyn Fn(ExplainEvent) + Send + Sync),
) -> Result<AnnotationRecord> {
    explain_target_with_model(
        db_path, root, target_kind, target_id, agent_id, None, force, request_id, on_event,
    )
}

/// Like [`explain_target`], with an optional CLI model override (`None`, empty, or `"default"`
/// means the agent CLI's default model). The effective model is recorded on the annotation.
#[allow(clippy::too_many_arguments)]
pub fn explain_target_with_model(
    db_path: &Path,
    root: &Path,
    target_kind: &str,
    target_id: &str,
    agent_id: &str,
    model: Option<&str>,
    force: bool,
    request_id: &str,
    on_event: &(dyn Fn(ExplainEvent) + Send + Sync),
) -> Result<AnnotationRecord> {
    explain_target_localized(
        db_path, root, target_kind, target_id, agent_id, model, None, force, request_id, on_event,
    )
}

/// Like [`explain_target_with_model`], with an optional output language (`"zh"` variants →
/// Simplified Chinese prompt and `"<hash>:zh"` cache key; everything else → English prompt and
/// the plain content hash).
#[allow(clippy::too_many_arguments)]
pub fn explain_target_localized(
    db_path: &Path,
    root: &Path,
    target_kind: &str,
    target_id: &str,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    force: bool,
    request_id: &str,
    on_event: &(dyn Fn(ExplainEvent) + Send + Sync),
) -> Result<AnnotationRecord> {
    match explain_target_inner(
        db_path, root, target_kind, target_id, agent_id, model, language, force, request_id,
        on_event,
    ) {
        Ok(record) => Ok(record),
        Err(err) => {
            on_event(ExplainEvent::error(request_id, &err.to_string()));
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn explain_target_inner(
    db_path: &Path,
    root: &Path,
    target_kind: &str,
    target_id: &str,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    force: bool,
    request_id: &str,
    on_event: &(dyn Fn(ExplainEvent) + Send + Sync),
) -> Result<AnnotationRecord> {
    validate_target_kind(target_kind)?;
    let agent = parse_agent(agent_id)?;
    let lang = normalize_language(language);
    let conn = store::open_db(db_path)?;
    if !target_exists(&conn, target_kind, target_id) {
        bail!("target {target_kind} `{target_id}` not found in index");
    }
    let kind = kind_for_target(target_kind).expect("validated target kind");
    let current = language_hash(current_hash(&conn, root, target_kind, target_id)?, lang);

    if !force {
        if let Some(row) = store::latest_annotation(&conn, target_kind, target_id)? {
            if row.content_hash == current {
                let record = row.into_record(true);
                on_event(ExplainEvent::status(request_id, "cached"));
                on_event(ExplainEvent::done(request_id, record.clone()));
                return Ok(record);
            }
        }
    }

    on_event(ExplainEvent::status(request_id, "running agent"));
    let prompt = build_explain_prompt(&conn, root, target_kind, target_id, Some(lang))?;
    let effective_model = agents::effective_model(model);
    let req = request_id.to_string();
    let out = {
        let delta = |text: &str| on_event(ExplainEvent::chunk(&req, text));
        agents::run_agent(
            agent,
            root,
            &prompt,
            None,
            effective_model,
            request_id,
            agents::DEFAULT_TIMEOUT,
            &delta,
        )?
    };

    let mut brief = parse_brief(&out.text);
    brief.citations = validate_citations(root, &conn, &brief.citations);
    let record = store::insert_annotation(
        &conn,
        target_kind,
        target_id,
        kind,
        &current,
        &brief,
        agent.id(),
        effective_model.map(str::to_string),
    )?;
    on_event(ExplainEvent::done(request_id, record.clone()));
    Ok(record)
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

/// Threads anchored to a target, most recently updated first.
pub fn list_threads(
    db_path: &Path,
    target_kind: &str,
    target_id: &str,
) -> Result<Vec<ThreadInfo>> {
    validate_target_kind(target_kind)?;
    let conn = store::open_db(db_path)?;
    store::list_threads(&conn, target_kind, target_id)
}

/// Thread metadata plus all messages in chronological order.
pub fn get_thread(db_path: &Path, thread_id: &str) -> Result<(ThreadInfo, Vec<ThreadMessage>)> {
    let conn = store::open_db(db_path)?;
    let thread = store::get_thread(&conn, thread_id)?
        .ok_or_else(|| anyhow!("thread `{thread_id}` not found"))?;
    let messages = store::list_messages(&conn, thread_id)?;
    Ok((thread, messages))
}

/// Delete a thread and its messages (idempotent).
pub fn delete_thread(db_path: &Path, thread_id: &str) -> Result<()> {
    let conn = store::open_db(db_path)?;
    store::delete_thread(&conn, thread_id)
}

fn make_title(question: &str) -> String {
    let flat = one_line(question);
    if flat.is_empty() {
        "New thread".to_string()
    } else {
        truncate_chars(&flat, TITLE_MAX_CHARS)
    }
}

fn build_ask_context(conn: &Connection, root: &Path, target_kind: &str, target_id: &str) -> String {
    match target_kind {
        TARGET_NODE => match build_node_context(conn, root, target_id) {
            Ok(ctx) => truncate_chars(&ctx.text, ASK_NODE_CONTEXT_CHARS),
            Err(err) => format!("(context for node `{target_id}` is unavailable: {err})"),
        },
        TARGET_FOLDER => {
            let folder = normalize_folder(target_id);
            match build_folder_context(conn, root, &folder) {
                Ok(text) => truncate_chars(&text, ASK_FOLDER_CONTEXT_CHARS),
                Err(err) => format!("(context for folder `{folder}` is unavailable: {err})"),
            }
        }
        _ => String::new(),
    }
}

/// Language instruction appended to ask prompts for Chinese answers.
pub const ZH_ASK_INSTRUCTION: &str = "## Output language (Simplified Chinese)\n\
Write the answer in Simplified Chinese (简体中文). Markdown is allowed. Keep code identifiers, \
file paths and signatures verbatim, and keep inline citations in `file:line` / \
`file:start-end` form (paths relative to the project root, e.g. `relative/path.ext:line` or \
`relative/path.ext:start-end`).";

#[allow(clippy::too_many_arguments)]
fn build_ask_other_context(
    conn: &Connection,
    root: &Path,
    anchor_kind: &str,
    anchor_id: &str,
    context_node_id: Option<&str>,
) -> Option<String> {
    let id = context_node_id?.trim();
    if id.is_empty() {
        return None;
    }
    // Viewing the thread's own target adds nothing; missing nodes are ignored silently.
    if anchor_kind == TARGET_NODE && id == anchor_id {
        return None;
    }
    build_other_node_context(conn, root, id)
}

#[cfg(test)]
fn build_ask_prompt(
    root: &Path,
    target_kind: &str,
    target_id: &str,
    context: &str,
    prior: &[ThreadMessage],
    question: &str,
    include_history: bool,
) -> String {
    build_ask_prompt_localized(
        root,
        target_kind,
        target_id,
        context,
        prior,
        question,
        include_history,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_ask_prompt_localized(
    root: &Path,
    target_kind: &str,
    target_id: &str,
    context: &str,
    prior: &[ThreadMessage],
    question: &str,
    include_history: bool,
    language: Option<&str>,
    other_context: Option<&str>,
) -> String {
    let mut out = String::new();
    out.push_str("You are answering a follow-up question about a specific part of a codebase, for a software engineer who is reading the code.\n\n");
    out.push_str(&format!("Project root: {}\n", root.display()));
    out.push_str("You may read files under this project root to verify details. Do not modify, create or delete anything.\n");
    out.push_str(&format!("Target: {target_kind} `{target_id}`\n\n"));
    out.push_str(
        "## How to answer\n\
         - Answer the question directly and accurately in concise Markdown.\n\
         - Ground every claim in the code. When you refer to specific code, cite it inline as `relative/path.ext:line` or `relative/path.ext:start-end` (1-based line numbers, paths relative to the project root).\n\
         - If the context below is not enough, read the relevant files under the project root.\n\
         - If something is uncertain or not in the code, say so plainly.\n\n",
    );
    if normalize_language(language) == "zh" {
        out.push_str(ZH_ASK_INSTRUCTION);
        out.push_str("\n\n");
    }
    out.push_str("## Target context\n");
    out.push_str(context.trim());
    out.push_str("\n\n");

    if let Some(other) = other_context.map(str::trim).filter(|s| !s.is_empty()) {
        out.push_str("## The user is currently looking at another symbol\n");
        out.push_str("The user is currently looking at this other symbol while continuing the conversation — use it if relevant:\n\n");
        out.push_str(other);
        if !other.ends_with('\n') {
            out.push('\n');
        }
        out.push('\n');
    }

    if include_history && !prior.is_empty() {
        // Most recent messages that fit the budget, kept in chronological order.
        let mut selected: Vec<&ThreadMessage> = Vec::new();
        let mut budget = ASK_HISTORY_CHARS;
        for msg in prior.iter().rev().take(ASK_HISTORY_MESSAGES) {
            let len = msg.content.chars().count().min(ASK_MESSAGE_CHARS);
            if !selected.is_empty() && len > budget {
                break;
            }
            budget = budget.saturating_sub(len);
            selected.push(msg);
        }
        selected.reverse();
        out.push_str("## Conversation so far\n");
        if prior.len() > selected.len() {
            out.push_str("(earlier messages omitted)\n");
        }
        for msg in selected {
            let role = if msg.role == "assistant" { "Assistant" } else { "User" };
            out.push_str(&format!(
                "**{role}:** {}\n\n",
                truncate_chars(&msg.content, ASK_MESSAGE_CHARS)
            ));
        }
        out.push('\n');
    }

    out.push_str("## Question\n");
    out.push_str(question.trim());
    out.push('\n');
    out
}

/// Ask a follow-up question about a target, optionally continuing an existing thread.
///
/// Events: `status` ("running agent") → zero or more `chunk` → `done` (thread + reply), or
/// `error`. The user message is persisted before the agent runs, so it remains saved even if
/// the agent fails.
#[allow(clippy::too_many_arguments)]
pub fn ask_question(
    db_path: &Path,
    root: &Path,
    thread_id: Option<&str>,
    target_kind: &str,
    target_id: &str,
    question: &str,
    agent_id: &str,
    request_id: &str,
    on_event: &(dyn Fn(AskEvent) + Send + Sync),
) -> Result<AskResult> {
    ask_question_with_model(
        db_path, root, thread_id, target_kind, target_id, question, agent_id, None, request_id,
        on_event,
    )
}

/// Like [`ask_question`], with an optional CLI model override (`None`, empty, or `"default"`
/// means the agent CLI's default model).
#[allow(clippy::too_many_arguments)]
pub fn ask_question_with_model(
    db_path: &Path,
    root: &Path,
    thread_id: Option<&str>,
    target_kind: &str,
    target_id: &str,
    question: &str,
    agent_id: &str,
    model: Option<&str>,
    request_id: &str,
    on_event: &(dyn Fn(AskEvent) + Send + Sync),
) -> Result<AskResult> {
    ask_question_localized(
        db_path, root, thread_id, target_kind, target_id, question, agent_id, model, None, None,
        request_id, on_event,
    )
}

/// Like [`ask_question_with_model`], with an optional output language (`"zh"` variants →
/// Simplified Chinese answer instruction; everything else → English) and an optional
/// `context_node_id`: when it differs from the thread's target node and exists in the graph, a
/// compact context block for that symbol (name, kind, location, signature, capped source
/// excerpt) is included for this turn only. Thread storage semantics are unchanged.
#[allow(clippy::too_many_arguments)]
pub fn ask_question_localized(
    db_path: &Path,
    root: &Path,
    thread_id: Option<&str>,
    target_kind: &str,
    target_id: &str,
    question: &str,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    context_node_id: Option<&str>,
    request_id: &str,
    on_event: &(dyn Fn(AskEvent) + Send + Sync),
) -> Result<AskResult> {
    match ask_question_inner(
        db_path,
        root,
        thread_id,
        target_kind,
        target_id,
        question,
        agent_id,
        model,
        language,
        context_node_id,
        request_id,
        on_event,
    ) {
        Ok(result) => Ok(result),
        Err(err) => {
            on_event(AskEvent::error(request_id, &err.to_string()));
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn ask_question_inner(
    db_path: &Path,
    root: &Path,
    thread_id: Option<&str>,
    target_kind: &str,
    target_id: &str,
    question: &str,
    agent_id: &str,
    model: Option<&str>,
    language: Option<&str>,
    context_node_id: Option<&str>,
    request_id: &str,
    on_event: &(dyn Fn(AskEvent) + Send + Sync),
) -> Result<AskResult> {
    validate_target_kind(target_kind)?;
    let agent = parse_agent(agent_id)?;
    let lang = normalize_language(language);
    let effective_model = agents::effective_model(model);
    let question = question.trim();
    if question.is_empty() {
        bail!("question is empty");
    }
    let conn = store::open_db(db_path)?;

    // Resolve or create the thread. For an existing thread the stored anchor wins.
    let (thread, anchor_kind, anchor_id, prior): (ThreadInfo, String, String, Vec<ThreadMessage>) =
        match thread_id {
            Some(tid) => {
                let thread = store::get_thread(&conn, tid)?
                    .ok_or_else(|| anyhow!("thread `{tid}` not found"))?;
                let prior = store::list_messages(&conn, tid)?;
                let (k, i) = (thread.target_kind.clone(), thread.target_id.clone());
                (thread, k, i, prior)
            }
            None => {
                if !target_exists(&conn, target_kind, target_id) {
                    bail!("target {target_kind} `{target_id}` not found in index");
                }
                let title = make_title(question);
                let thread = store::insert_thread(&conn, target_kind, target_id, &title, agent.id())?;
                let (k, i) = (thread.target_kind.clone(), thread.target_id.clone());
                (thread, k, i, Vec::new())
            }
        };

    // Persist the user message first; it must survive an agent failure.
    store::insert_message(&conn, &thread.id, "user", question, &[])?;

    let context = build_ask_context(&conn, root, &anchor_kind, &anchor_id);
    let other_context = build_ask_other_context(
        &conn,
        root,
        &anchor_kind,
        &anchor_id,
        context_node_id,
    );
    let resume_id: Option<String> = if agent.supports_resume() {
        thread
            .session_id
            .clone()
            .filter(|s| !s.trim().is_empty())
    } else {
        None
    };

    on_event(AskEvent::status(request_id, "running agent"));
    let req = request_id.to_string();
    let delta_cb = |text: &str| on_event(AskEvent::chunk(&req, text));

    let build_fresh = || {
        build_ask_prompt_localized(
            root,
            &anchor_kind,
            &anchor_id,
            &context,
            &prior,
            question,
            true,
            Some(lang),
            other_context.as_deref(),
        )
    };

    let run_result: Result<agents::RunOutput> = match resume_id.as_deref() {
        Some(sid) => {
            // When resuming, the CLI session already holds the history; send context + question.
            let prompt_resume = build_ask_prompt_localized(
                root,
                &anchor_kind,
                &anchor_id,
                &context,
                &[],
                question,
                false,
                Some(lang),
                other_context.as_deref(),
            );
            match agents::run_agent(
                agent,
                root,
                &prompt_resume,
                Some(sid),
                effective_model,
                request_id,
                agents::DEFAULT_TIMEOUT,
                &delta_cb,
            ) {
                Ok(out) => Ok(out),
                Err(err)
                    if matches!(
                        err.kind,
                        AgentErrorKind::Cancelled | AgentErrorKind::Timeout | AgentErrorKind::Spawn
                    ) =>
                {
                    Err(anyhow::Error::new(err))
                }
                Err(resume_err) => {
                    // Resume failed (expired session, unsupported flags, ...): retry once with a
                    // fresh session and the full history embedded in the prompt.
                    let prompt_full = build_fresh();
                    match agents::run_agent(
                        agent,
                        root,
                        &prompt_full,
                        None,
                        effective_model,
                        request_id,
                        agents::DEFAULT_TIMEOUT,
                        &delta_cb,
                    ) {
                        Ok(out) => Ok(out),
                        Err(err) => Err(anyhow!(
                            "{err} (resume attempt failed first: {resume_err})"
                        )),
                    }
                }
            }
        }
        None => {
            let prompt = build_fresh();
            agents::run_agent(
                agent,
                root,
                &prompt,
                None,
                effective_model,
                request_id,
                agents::DEFAULT_TIMEOUT,
                &delta_cb,
            )
            .map_err(anyhow::Error::new)
        }
    };

    let out = match run_result {
        Ok(out) => out,
        Err(err) => {
            // Keep the saved user message, but bump the thread's updated_at.
            let _ = store::touch_thread(&conn, &thread.id, now_ms());
            return Err(err);
        }
    };

    let answer = out.text.trim().to_string();
    let citations = extract_citations_from_answer(root, &conn, &answer);
    let new_session = out
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    store::update_thread_after_ask(&conn, &thread.id, agent.id(), new_session, now_ms())?;
    let reply = store::insert_message(&conn, &thread.id, "assistant", &answer, &citations)?;
    let thread = store::get_thread(&conn, &thread.id)?
        .ok_or_else(|| anyhow!("thread `{}` disappeared", thread.id))?;
    on_event(AskEvent::done(request_id, thread.clone(), reply.clone()));
    Ok(AskResult { thread, reply })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_are_collapsed_and_truncated() {
        assert_eq!(make_title("  What\n does   this do?  "), "What does this do?");
        let long = "word ".repeat(40);
        let title = make_title(&long);
        assert_eq!(title.chars().count(), TITLE_MAX_CHARS);
        assert!(title.ends_with('…'));
    }

    #[test]
    fn ask_prompt_includes_history_only_when_requested() {
        let prior = vec![
            ThreadMessage {
                id: "m1".into(),
                thread_id: "t".into(),
                role: "user".into(),
                content: "first question".into(),
                citations: vec![],
                created_at: 1,
            },
            ThreadMessage {
                id: "m2".into(),
                thread_id: "t".into(),
                role: "assistant".into(),
                content: "first answer".into(),
                citations: vec![],
                created_at: 2,
            },
        ];
        let root = Path::new("/tmp/proj");
        let with_history = build_ask_prompt(root, "node", "n1", "CTX", &prior, "why?", true);
        assert!(with_history.contains("first question"));
        assert!(with_history.contains("first answer"));
        assert!(with_history.contains("**User:** first question"));
        assert!(with_history.contains("**Assistant:** first answer"));
        assert!(with_history.contains("## Question\nwhy?"));
        assert!(with_history.contains("CTX"));
        assert!(with_history.contains("relative/path.ext:line"));

        let without_history = build_ask_prompt(root, "node", "n1", "CTX", &[], "why?", false);
        assert!(!without_history.contains("Conversation so far"));
        assert!(without_history.contains("## Question\nwhy?"));
    }

    #[test]
    fn ask_prompt_language_and_extra_context() {
        let root = Path::new("/tmp/proj");
        let en = build_ask_prompt(root, "node", "n1", "CTX", &[], "why?", false);
        // en / None / unknown language is byte-identical.
        let via_none = build_ask_prompt_localized(root, "node", "n1", "CTX", &[], "why?", false, None, None);
        let via_en = build_ask_prompt_localized(root, "node", "n1", "CTX", &[], "why?", false, Some("en"), None);
        assert_eq!(via_none, en);
        assert_eq!(via_en, en);
        assert!(!en.contains("Simplified Chinese"));

        for zh in ["zh", "zh-CN", "zh-hans", "chinese"] {
            let prompt = build_ask_prompt_localized(
                root, "node", "n1", "CTX", &[], "why?", false, Some(zh), None,
            );
            for needle in ["Simplified Chinese", "简体中文", "file:line", "Markdown is allowed", "## Target context\nCTX"] {
                assert!(prompt.contains(needle), "zh ask prompt missing {needle:?}:\n{prompt}");
            }
            assert!(prompt.find("Simplified Chinese").unwrap() < prompt.find("## Target context").unwrap());
        }

        // Extra "currently looking at" context block sits between target context and the question.
        let other = "helper (function, src/util.ts:1)\nSignature: export function helper(x: number): number\nSource:\n```\nreturn x * 2;\n```\n";
        let with_other = build_ask_prompt_localized(
            root, "node", "n1", "CTX", &[], "why?", false, Some("en"), Some(other),
        );
        let phrase = "The user is currently looking at this other symbol while continuing the conversation — use it if relevant:";
        assert!(with_other.contains(phrase), "{with_other}");
        assert!(with_other.contains("helper (function, src/util.ts:1)"), "{with_other}");
        assert!(with_other.contains("export function helper(x: number): number"), "{with_other}");
        let ctx_pos = with_other.find("## Target context").unwrap();
        let other_pos = with_other.find(phrase).unwrap();
        let q_pos = with_other.find("## Question").unwrap();
        assert!(ctx_pos < other_pos && other_pos < q_pos);
        // Empty/whitespace extra context is ignored.
        let empty_other = build_ask_prompt_localized(
            root, "node", "n1", "CTX", &[], "why?", false, Some("en"), Some("   \n"),
        );
        assert_eq!(empty_other, en);
        assert!(!empty_other.contains("currently looking at"));
    }

    #[test]
    fn agent_rule_verdicts_parse_tolerantly() {
        let rules = vec![
            ("r1".to_string(), "Rule one".to_string()),
            ("r2".to_string(), "Rule two".to_string()),
            ("r3".to_string(), "Rule three".to_string()),
        ];
        let raw = "Here you go:\n```json\n{\"results\":[\
            {\"id\":\"r1\",\"status\":\"PASS\",\"reason\":\"  Fine.  \"},\
            {\"id\":\"r2\",\"status\":\"fail\",\"reason\":\"Bad stuff {braces}.\"},\
            {\"id\":\"r3\",\"status\":\"nonsense\",\"reason\":\"Hmm.\"},\
            {\"id\":\"extra\",\"status\":\"pass\",\"reason\":\"ignored\"}\
        ]}\n```";
        let verdicts = parse_agent_rule_verdicts(&rules, raw);
        assert_eq!(verdicts.len(), 3);
        assert_eq!(
            verdicts[0],
            AgentRuleVerdict {
                id: "r1".into(),
                status: "pass".into(),
                reason: "Fine.".into()
            }
        );
        assert_eq!(verdicts[1].status, "fail");
        assert_eq!(verdicts[1].reason, "Bad stuff {braces}.");
        assert_eq!(verdicts[2].status, "warn");
        assert!(verdicts.iter().all(|v| v.id != "extra"));

        // Missing verdict for a rule -> warn with the specific reason.
        let partial = r#"{"results":[{"id":"r1","status":"pass","reason":"ok"}]}"#;
        let verdicts = parse_agent_rule_verdicts(&rules, partial);
        assert_eq!(verdicts[0].status, "pass");
        assert_eq!(verdicts[1].status, "warn");
        assert_eq!(
            verdicts[1].reason,
            "The agent did not return a verdict for this rule."
        );
        assert_eq!(
            verdicts[2].reason,
            "The agent did not return a verdict for this rule."
        );

        // Garbage / missing results -> all warn unreadable.
        for garbage in ["I think it looks fine!", "{\"foo\": []}", "{}", ""] {
            let verdicts = parse_agent_rule_verdicts(&rules, garbage);
            assert_eq!(verdicts.len(), 3);
            assert!(
                verdicts
                    .iter()
                    .all(|v| v.status == "warn" && v.reason == "Could not read the agent's verdict."),
                "{verdicts:?}"
            );
        }

        // Long reasons are capped and empty reasons get a placeholder.
        let long = "y".repeat(900);
        let raw = format!(r#"{{"results":[{{"id":"r1","status":"warn","reason":"{long}"}}]}}"#);
        let verdicts = parse_agent_rule_verdicts(&rules[..1], &raw);
        assert_eq!(verdicts[0].reason.chars().count(), 500);
        let empty_reason = parse_agent_rule_verdicts(&rules[..1], r#"{"results":[{"id":"r1","status":"warn"}]}"#);
        assert_eq!(empty_reason[0].reason, "No reason provided.");

        assert!(parse_agent_rule_verdicts(&[], &raw).is_empty());
    }

    #[test]
    fn ask_prompt_caps_older_history() {
        let prior: Vec<ThreadMessage> = (0..20)
            .map(|i| ThreadMessage {
                id: format!("m{i}"),
                thread_id: "t".into(),
                role: if i % 2 == 0 { "user".into() } else { "assistant".into() },
                content: format!("message-{i} {}", "x".repeat(3000)),
                citations: vec![],
                created_at: i,
            })
            .collect();
        let prompt = build_ask_prompt(Path::new("/tmp/p"), "node", "n", "C", &prior, "q", true);
        assert!(prompt.contains("(earlier messages omitted)"));
        // Only the last few messages fit the 12k char budget (capped at 2500 chars each).
        assert!(prompt.contains("message-19"));
        assert!(!prompt.contains("message-0 "));
        assert!(prompt.chars().count() < 25_000);
    }
}
