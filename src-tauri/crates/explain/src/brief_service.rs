//! High-level orchestration: cached Briefs, streaming explanations, and follow-up Q&A threads.

use std::path::Path;

use anyhow::{anyhow, bail, Result};
use rusqlite::Connection;

use crate::agents::{self, AgentErrorKind, AgentKind};
use crate::brief::{
    build_brief_prompt, extract_citations_from_answer, parse_brief, validate_citations,
};
use crate::graph_context::{
    build_folder_context, build_node_context, folder_content_hash, folder_exists, get_node_row,
    node_content_hash, normalize_folder,
};
use crate::model::{
    kind_for_target, AnnotationRecord, AskEvent, AskResult, ExplainEvent, ThreadInfo,
    ThreadMessage, TARGET_FOLDER, TARGET_NODE,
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

// ---------------------------------------------------------------------------
// Annotations
// ---------------------------------------------------------------------------

/// Latest annotation for a target, with `fresh` telling whether its stored content hash still
/// matches the current source (node slice / folder file hashes). `None` when never annotated.
pub fn get_annotation(
    db_path: &Path,
    root: &Path,
    target_kind: &str,
    target_id: &str,
) -> Result<Option<AnnotationRecord>> {
    validate_target_kind(target_kind)?;
    let conn = store::open_db(db_path)?;
    let Some(row) = store::latest_annotation(&conn, target_kind, target_id)? else {
        return Ok(None);
    };
    let current = current_hash(&conn, root, target_kind, target_id)?;
    let fresh = row.content_hash == current;
    Ok(Some(row.into_record(fresh)))
}

fn build_explain_prompt(
    conn: &Connection,
    root: &Path,
    target_kind: &str,
    target_id: &str,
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
            Ok(build_brief_prompt(root, &summary, &ctx.text))
        }
        TARGET_FOLDER => {
            let folder = normalize_folder(target_id);
            let text = build_folder_context(conn, root, &folder)?;
            let summary = format!(
                "Target to explain: the folder `{folder}` — treat it as a module and explain its purpose, responsibilities, the main pieces it contains, and how it fits into the rest of the project."
            );
            Ok(build_brief_prompt(root, &summary, &text))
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
    match explain_target_inner(
        db_path, root, target_kind, target_id, agent_id, model, force, request_id, on_event,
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
    force: bool,
    request_id: &str,
    on_event: &(dyn Fn(ExplainEvent) + Send + Sync),
) -> Result<AnnotationRecord> {
    validate_target_kind(target_kind)?;
    let agent = parse_agent(agent_id)?;
    let conn = store::open_db(db_path)?;
    if !target_exists(&conn, target_kind, target_id) {
        bail!("target {target_kind} `{target_id}` not found in index");
    }
    let kind = kind_for_target(target_kind).expect("validated target kind");
    let current = current_hash(&conn, root, target_kind, target_id)?;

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
    let prompt = build_explain_prompt(&conn, root, target_kind, target_id)?;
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

fn build_ask_prompt(
    root: &Path,
    target_kind: &str,
    target_id: &str,
    context: &str,
    prior: &[ThreadMessage],
    question: &str,
    include_history: bool,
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
    out.push_str("## Target context\n");
    out.push_str(context.trim());
    out.push_str("\n\n");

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
    match ask_question_inner(
        db_path, root, thread_id, target_kind, target_id, question, agent_id, model, request_id,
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
    request_id: &str,
    on_event: &(dyn Fn(AskEvent) + Send + Sync),
) -> Result<AskResult> {
    validate_target_kind(target_kind)?;
    let agent = parse_agent(agent_id)?;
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
        build_ask_prompt(
            root,
            &anchor_kind,
            &anchor_id,
            &context,
            &prior,
            question,
            true,
        )
    };

    let run_result: Result<agents::RunOutput> = match resume_id.as_deref() {
        Some(sid) => {
            // When resuming, the CLI session already holds the history; send context + question.
            let prompt_resume = build_ask_prompt(
                root,
                &anchor_kind,
                &anchor_id,
                &context,
                &[],
                question,
                false,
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
