use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{last_project_file, load_settings, project_db_path, save_settings, AppState, Project, Settings};

/// Mirrors `ThreadDetail` in src/types/wire.ts.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDetail {
    pub thread: wecode_explain::ThreadInfo,
    pub messages: Vec<wecode_explain::ThreadMessage>,
}

/// Mirrors `ProjectInfo` in src/types/wire.ts.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub root: String,
    pub name: String,
    pub indexed: bool,
}

fn current_project(state: &State<'_, AppState>) -> Result<Project, String> {
    state
        .project
        .lock()
        .map_err(|_| "project state poisoned".to_string())?
        .clone()
        .ok_or_else(|| "No project is open".to_string())
}

fn project_info(project: &Project) -> ProjectInfo {
    let root = Path::new(&project.root);
    let name = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| project.root.to_string_lossy().to_string());
    ProjectInfo {
        root: project.root.to_string_lossy().to_string(),
        name,
        indexed: wecode_core::has_index(&project.db_path),
    }
}

#[tauri::command]
pub fn get_project(state: State<'_, AppState>) -> Option<ProjectInfo> {
    let guard = state.project.lock().ok()?;
    guard.as_ref().map(project_info)
}

#[tauri::command]
pub fn open_project(app: AppHandle, state: State<'_, AppState>, path: String) -> Result<ProjectInfo, String> {
    let root = PathBuf::from(path);
    let root = std::fs::canonicalize(&root).map_err(|e| format!("Cannot open folder: {e}"))?;
    if !root.is_dir() {
        return Err("The selected path is not a folder".to_string());
    }
    let db_path = project_db_path(&state.data_dir, &root);
    let project = Project { root, db_path };

    // Persist for next launch (best effort).
    let _ = std::fs::create_dir_all(&state.data_dir);
    let _ = std::fs::write(
        last_project_file(&state.data_dir),
        project.root.to_string_lossy().as_bytes(),
    );

    let info = project_info(&project);
    let watched_root = project.root.clone();
    let watched_db = project.db_path.clone();
    let mut guard = state.project.lock().map_err(|_| "project state poisoned".to_string())?;
    *guard = Some(project);
    drop(guard);
    if info.indexed {
        let _ = crate::watcher::watch(app, &watched_root, &watched_db);
    } else {
        crate::watcher::stop();
    }
    Ok(info)
}

#[tauri::command]
pub async fn index_project(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<wecode_core::IndexSummary, String> {
    let project = current_project(&state)?;
    let root = project.root.clone();
    let db_path = project.db_path.clone();
    let watch_root = project.root.clone();
    let watch_db = project.db_path.clone();
    let emitter_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        // Serialize manual indexing with background watcher syncs.
        let _guard = crate::watcher::sync_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // Throttle IPC progress events (~100ms or phase boundaries) so large
        // repos don't flood the webview with thousands of events.
        let progress_state = std::sync::Mutex::new((
            String::new(),
            Instant::now() - Duration::from_millis(200),
        ));
        let on_progress = move |p: wecode_core::IndexProgress| {
            let should_emit = {
                let Ok(mut state) = progress_state.lock() else {
                    return;
                };
                let phase_changed = state.0 != p.phase;
                let boundary = p.current == 0 || p.current >= p.total;
                if phase_changed || boundary || state.1.elapsed() >= Duration::from_millis(100) {
                    state.0 = p.phase.clone();
                    state.1 = Instant::now();
                    true
                } else {
                    false
                }
            };
            if should_emit {
                let _ = emitter_app.emit("index:progress", &p);
            }
        };
        wecode_core::index_project(&root, &db_path, &on_progress)
            .map_err(|e| format!("Indexing failed: {e}"))
    })
    .await
    .map_err(|e| format!("Indexing task failed: {e}"))?;
    match result {
        Ok(summary) => {
            let _ = crate::watcher::watch(app, &watch_root, &watch_db);
            Ok(summary)
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub fn get_stats(state: State<'_, AppState>) -> Result<wecode_core::GraphStats, String> {
    let project = current_project(&state)?;
    wecode_core::get_stats(&project.db_path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn search_nodes(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<wecode_core::SearchHit>, String> {
    let project = current_project(&state)?;
    wecode_core::search_nodes(&project.db_path, &query, limit.unwrap_or(30)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_node(state: State<'_, AppState>, id: String) -> Result<wecode_core::NodeDetail, String> {
    let project = current_project(&state)?;
    wecode_core::get_node(&project.db_path, &project.root, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_source(
    state: State<'_, AppState>,
    path: String,
    start: Option<u32>,
    end: Option<u32>,
) -> Result<wecode_core::SourceCode, String> {
    let project = current_project(&state)?;
    wecode_core::get_source(&project.root, &path, start, end).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_in_editor(
    state: State<'_, AppState>,
    file_path: String,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<String, String> {
    let project = current_project(&state)?;
    crate::ide::open_in_editor(&project.root, &file_path, line, column)
}

#[tauri::command]
pub fn get_impact(
    state: State<'_, AppState>,
    id: String,
    depth: Option<u32>,
    direction: Option<String>,
) -> Result<wecode_core::ImpactResult, String> {
    let project = current_project(&state)?;
    wecode_core::get_impact(
        &project.db_path,
        &id,
        depth.unwrap_or(2) as usize,
        direction.as_deref().unwrap_or("incoming"),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_call_flow(
    state: State<'_, AppState>,
    start_id: String,
    depth: Option<u32>,
    max_nodes: Option<u32>,
) -> Result<wecode_core::CallFlowPayload, String> {
    let project = current_project(&state)?;
    wecode_core::get_call_flow(
        &project.db_path,
        &start_id,
        depth.unwrap_or(0) as usize,
        max_nodes.unwrap_or(0) as usize,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_learn_graph(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<wecode_core::LearnGraphPayload, String> {
    let project = current_project(&state)?;
    wecode_core::get_learn_graph(&project.db_path, limit.unwrap_or(6) as usize)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn find_path(
    state: State<'_, AppState>,
    from: String,
    to: String,
    max_depth: Option<u32>,
) -> Result<Option<wecode_core::PathResult>, String> {
    let project = current_project(&state)?;
    wecode_core::find_path(&project.db_path, &from, &to, max_depth.unwrap_or(8) as usize)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_map(state: State<'_, AppState>, depth: Option<u32>) -> Result<wecode_core::MapPayload, String> {
    let project = current_project(&state)?;
    wecode_core::get_map(&project.db_path, depth.unwrap_or(2) as usize).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_file_tree(state: State<'_, AppState>) -> Result<Vec<wecode_core::FileTreeNode>, String> {
    let project = current_project(&state)?;
    wecode_core::get_file_tree(&project.db_path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_file_node(
    state: State<'_, AppState>,
    file_path: String,
) -> Result<Option<wecode_core::NodeRef>, String> {
    let project = current_project(&state)?;
    wecode_core::get_file_node(&project.db_path, &file_path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_entry_points(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<wecode_core::EntryPointsPayload, String> {
    let project = current_project(&state)?;
    wecode_core::get_entry_points(&project.db_path, limit.unwrap_or(8) as usize)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_entry_paths(
    state: State<'_, AppState>,
    target_id: String,
    max_paths: Option<u32>,
) -> Result<Vec<wecode_core::EntryPath>, String> {
    let project = current_project(&state)?;
    wecode_core::get_entry_paths(&project.db_path, &target_id, max_paths.unwrap_or(6) as usize)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn detect_agents() -> Result<Vec<wecode_explain::AgentInfo>, String> {
    tauri::async_runtime::spawn_blocking(wecode_explain::detect_agents)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_agent_models(agent: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || wecode_explain::list_agent_models(&agent))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_annotation(
    state: State<'_, AppState>,
    target_kind: String,
    target_id: String,
    language: Option<String>,
) -> Result<Option<wecode_explain::AnnotationRecord>, String> {
    let project = current_project(&state)?;
    wecode_explain::get_annotation_localized(
        &project.db_path,
        &project.root,
        &target_kind,
        &target_id,
        language.as_deref(),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_brief_coverage(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<wecode_explain::BriefCoverage, String> {
    let project = current_project(&state)?;
    wecode_explain::brief_coverage(&project.db_path, limit.map(|v| v as usize).unwrap_or(200))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn explain_target(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    target_kind: String,
    target_id: String,
    agent: String,
    model: Option<String>,
    language: Option<String>,
    force: Option<bool>,
) -> Result<wecode_explain::AnnotationRecord, String> {
    let project = current_project(&state)?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let on_event = move |ev: wecode_explain::ExplainEvent| {
            let _ = app_handle.emit("explain:event", &ev);
        };
        wecode_explain::explain_target_localized(
            &project.db_path,
            &project.root,
            &target_kind,
            &target_id,
            &agent,
            model.as_deref(),
            language.as_deref(),
            force.unwrap_or(false),
            &request_id,
            &on_event,
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cancel_explain(request_id: String) {
    wecode_explain::cancel_request(&request_id);
}

#[tauri::command]
pub fn list_threads(
    state: State<'_, AppState>,
    target_kind: String,
    target_id: String,
) -> Result<Vec<wecode_explain::ThreadInfo>, String> {
    let project = current_project(&state)?;
    wecode_explain::list_threads(&project.db_path, &target_kind, &target_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_thread(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<ThreadDetail, String> {
    let project = current_project(&state)?;
    let (thread, messages) =
        wecode_explain::get_thread(&project.db_path, &thread_id).map_err(|e| e.to_string())?;
    Ok(ThreadDetail { thread, messages })
}

#[tauri::command]
pub async fn ask_question(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    thread_id: Option<String>,
    target_kind: String,
    target_id: String,
    question: String,
    agent: String,
    model: Option<String>,
    language: Option<String>,
    context_node_id: Option<String>,
) -> Result<wecode_explain::AskResult, String> {
    let project = current_project(&state)?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let on_event = move |ev: wecode_explain::AskEvent| {
            let _ = app_handle.emit("ask:event", &ev);
        };
        wecode_explain::ask_question_localized(
            &project.db_path,
            &project.root,
            thread_id.as_deref(),
            &target_kind,
            &target_id,
            &question,
            &agent,
            model.as_deref(),
            language.as_deref(),
            context_node_id.as_deref(),
            &request_id,
            &on_event,
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn delete_thread(state: State<'_, AppState>, thread_id: String) -> Result<(), String> {
    let project = current_project(&state)?;
    wecode_explain::delete_thread(&project.db_path, &thread_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> Settings {
    let data_dir = app.state::<AppState>().data_dir.clone();
    load_settings(&data_dir)
}

#[tauri::command]
pub fn set_settings(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    let state = app.state::<AppState>();
    let data_dir = state.data_dir.clone();
    save_settings(&data_dir, &settings)?;
    Ok(settings)
}

// ---------------------------------------------------------------------------
// Isolated agent worktrees & PR review
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_worktrees(
    state: State<'_, AppState>,
) -> Result<Vec<crate::worktree::WorktreeInfo>, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || crate::worktree::list_worktrees(&project.root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_agent_worktree(
    state: State<'_, AppState>,
    slug: String,
    branch: String,
    base_branch: Option<String>,
) -> Result<crate::worktree::WorktreeInfo, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::create_agent_worktree(
            &project.root,
            &slug,
            &branch,
            base_branch.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_worktree_diff(
    state: State<'_, AppState>,
    worktree_path: String,
) -> Result<Vec<crate::worktree::WorktreeChangedFile>, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::get_worktree_diff(&project.root, &worktree_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_review_diff(
    state: State<'_, AppState>,
    worktree_path: String,
    base_branch: Option<String>,
) -> Result<crate::worktree::ReviewDiffPayload, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::get_review_diff(&project.root, &worktree_path, base_branch.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_review_overview(
    state: State<'_, AppState>,
    worktree_path: String,
    base_branch: Option<String>,
) -> Result<crate::worktree::ReviewOverviewPayload, String> {
    let project = current_project(&state)?;
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::review_overview(
            &project.root,
            &project.db_path,
            &data_dir,
            &worktree_path,
            base_branch.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_review_commits(
    state: State<'_, AppState>,
    worktree_path: String,
    base_branch: Option<String>,
) -> Result<Vec<crate::worktree::ReviewCommit>, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::get_review_commits(
            &project.root,
            &worktree_path,
            base_branch.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_review_branches(
    state: State<'_, AppState>,
    worktree_path: String,
) -> Result<Vec<String>, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::list_review_branches(&project.root, &worktree_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn explain_change(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    worktree_path: String,
    symbol_id: String,
    agent: String,
    model: Option<String>,
    language: Option<String>,
    base_branch: Option<String>,
    force: Option<bool>,
) -> Result<wecode_explain::AnnotationRecord, String> {
    let project = current_project(&state)?;
    let data_dir = state.data_dir.clone();
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let info = match crate::worktree::review_change_info_with_base(
            &project.root,
            &project.db_path,
            &data_dir,
            &worktree_path,
            &symbol_id,
            base_branch.as_deref(),
        ) {
            Ok(info) => info,
            Err(err) => {
                let _ = app_handle.emit(
                    "explain:event",
                    &wecode_explain::ExplainEvent::error(&request_id, &err),
                );
                return Err(err);
            }
        };
        let on_event = move |ev: wecode_explain::ExplainEvent| {
            let _ = app_handle.emit("explain:event", &ev);
        };
        wecode_explain::explain_change(
            &project.db_path,
            &info.worktree_root,
            &info.target_id,
            &info.content_hash,
            &info.context_text,
            &agent,
            model.as_deref(),
            language.as_deref(),
            force.unwrap_or(false),
            &request_id,
            &on_event,
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_change_annotation(
    state: State<'_, AppState>,
    worktree_path: String,
    symbol_id: String,
    language: Option<String>,
    base_branch: Option<String>,
) -> Result<Option<wecode_explain::AnnotationRecord>, String> {
    let project = current_project(&state)?;
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let info = crate::worktree::review_change_info_with_base(
            &project.root,
            &project.db_path,
            &data_dir,
            &worktree_path,
            &symbol_id,
            base_branch.as_deref(),
        )?;
        wecode_explain::get_change_annotation(
            &project.db_path,
            &info.target_id,
            &info.content_hash,
            language.as_deref(),
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn explain_pr_overview(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    worktree_path: String,
    base_branch: Option<String>,
    agent: String,
    model: Option<String>,
    language: Option<String>,
    force: Option<bool>,
) -> Result<wecode_explain::AnnotationRecord, String> {
    let project = current_project(&state)?;
    let data_dir = state.data_dir.clone();
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let info = match crate::worktree::pr_overview_info(
            &project.root,
            &data_dir,
            &worktree_path,
            base_branch.as_deref(),
        ) {
            Ok(info) => info,
            Err(err) => {
                let _ = app_handle.emit(
                    "explain:event",
                    &wecode_explain::ExplainEvent::error(&request_id, &err),
                );
                return Err(err);
            }
        };
        let on_event = move |ev: wecode_explain::ExplainEvent| {
            let _ = app_handle.emit("explain:event", &ev);
        };
        wecode_explain::explain_change_set(
            &project.db_path,
            &info.root,
            &info.target_id,
            &info.content_hash,
            &info.context_text,
            &agent,
            model.as_deref(),
            language.as_deref(),
            force.unwrap_or(false),
            &request_id,
            &on_event,
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_pr_overview_annotation(
    state: State<'_, AppState>,
    worktree_path: String,
    base_branch: Option<String>,
    language: Option<String>,
) -> Result<Option<wecode_explain::AnnotationRecord>, String> {
    let project = current_project(&state)?;
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let info = crate::worktree::pr_overview_info(
            &project.root,
            &data_dir,
            &worktree_path,
            base_branch.as_deref(),
        )?;
        wecode_explain::get_change_set_annotation(
            &project.db_path,
            &info.target_id,
            &info.content_hash,
            language.as_deref(),
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_review_file(
    state: State<'_, AppState>,
    worktree_path: String,
    file_path: String,
) -> Result<crate::worktree::ReviewFileSource, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::read_review_file(&project.root, &worktree_path, &file_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn get_review_rules(state: State<'_, AppState>) -> Result<crate::rules::ReviewRules, String> {
    let project = current_project(&state)?;
    Ok(crate::rules::load_rules(&project.db_path))
}

#[tauri::command]
pub fn set_review_rules(
    state: State<'_, AppState>,
    rules: crate::rules::ReviewRules,
) -> Result<crate::rules::ReviewRules, String> {
    let project = current_project(&state)?;
    crate::rules::save_rules(&project.db_path, &rules)
}

#[tauri::command]
pub async fn run_review_checks(
    state: State<'_, AppState>,
    worktree_path: String,
    base_branch: Option<String>,
) -> Result<crate::rules::ReviewValidation, String> {
    let project = current_project(&state)?;
    let rules = crate::rules::load_rules(&project.db_path);
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::run_deterministic_checks(
            &project.root,
            &worktree_path,
            base_branch.as_deref(),
            &rules,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn validate_review(
    state: State<'_, AppState>,
    request_id: String,
    worktree_path: String,
    base_branch: Option<String>,
    agent: String,
    model: Option<String>,
    language: Option<String>,
) -> Result<crate::rules::ReviewValidation, String> {
    let project = current_project(&state)?;
    let rules = crate::rules::load_rules(&project.db_path);
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::validate_review(
            &project.root,
            &worktree_path,
            base_branch.as_deref(),
            &rules,
            &agent,
            model.as_deref(),
            language.as_deref(),
            &request_id,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn manager_chat(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    message: String,
    history: Vec<crate::agents::ManagerTurn>,
    agent: String,
    model: Option<String>,
    language: Option<String>,
) -> Result<crate::agents::ManagerChatReply, String> {
    let project = current_project(&state)?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let emit = std::sync::Arc::new(move |ev: crate::agents::ManagerEvent| {
            let _ = app_handle.emit("manager:event", &ev);
        });
        crate::agents::manager_chat_core(
            &project.root,
            &project.db_path,
            &request_id,
            &message,
            &history,
            &agent,
            model.as_deref(),
            language.as_deref(),
            emit,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cancel_manager_chat(request_id: String) {
    wecode_explain::cancel_request(&request_id);
}

#[tauri::command]
pub fn get_swarm_store(state: State<'_, AppState>) -> Result<crate::swarm::SwarmStore, String> {
    let project = current_project(&state)?;
    Ok(crate::swarm::load_store(&project.db_path))
}

#[tauri::command]
pub fn get_swarm_checkpoint(
    state: State<'_, AppState>,
    mission_id: String,
    checkpoint_id: String,
) -> Result<Option<crate::swarm::SwarmCheckpoint>, String> {
    let project = current_project(&state)?;
    let store = crate::swarm::load_store(&project.db_path);
    Ok(store
        .checkpoints
        .into_iter()
        .find(|c| c.id == checkpoint_id && c.mission_id == mission_id))
}

#[tauri::command]
pub fn create_swarm_mission(
    app: AppHandle,
    state: State<'_, AppState>,
    title: Option<String>,
    objective: String,
) -> Result<crate::swarm::SwarmEventPayload, String> {
    let project = current_project(&state)?;
    let mission = crate::swarm::with_store_mut(&project.db_path, |store| {
        crate::swarm::create_mission_in_store(store, title.as_deref(), &objective)
    })?;
    let payload = crate::swarm::payload_for_mission(&mission, None);
    let _ = app.emit("swarm:event", &payload);
    Ok(payload)
}

#[tauri::command]
pub fn set_swarm_mission_status(
    app: AppHandle,
    state: State<'_, AppState>,
    mission_id: String,
    status: String,
) -> Result<crate::swarm::SwarmEventPayload, String> {
    let project = current_project(&state)?;
    let (mission, event) = crate::swarm::with_store_mut(&project.db_path, |store| {
        crate::swarm::set_mission_status_in_store(store, &mission_id, &status)
    })?;
    let payload = crate::swarm::SwarmEventPayload {
        mission,
        event: Some(event),
    };
    let _ = app.emit("swarm:event", &payload);
    Ok(payload)
}

#[tauri::command]
pub async fn refresh_swarm_mission(
    app: AppHandle,
    state: State<'_, AppState>,
    mission_id: String,
) -> Result<crate::swarm::SwarmEventPayload, String> {
    let project = current_project(&state)?;
    let data_dir = state.data_dir.clone();
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = crate::swarm::load_store(&project.db_path);
        let existing = store
            .missions
            .iter()
            .find(|m| m.id == mission_id)
            .cloned()
            .ok_or_else(|| format!("Mission not found: {mission_id}"))?;
        let rules = crate::rules::load_rules(&project.db_path);
        let mut inputs: std::collections::BTreeMap<String, crate::swarm::SwarmReviewInput> =
            std::collections::BTreeMap::new();
        for unit in &existing.units {
            let Some(run_id) = unit.run_id.as_deref() else {
                continue;
            };
            if unit.worktree_path.trim().is_empty() {
                continue;
            }
            let Ok(diff) =
                crate::worktree::get_review_diff(&project.root, &unit.worktree_path, None)
            else {
                continue;
            };
            // Capture full replay snapshots (symbol diffs + risk + validation) when
            // first seen or whenever files/run status/gate changed.
            let last = store.checkpoints.iter().rev().find(|c| {
                c.mission_id == mission_id && c.unit_id.as_deref() == Some(unit.id.as_str())
            });
            let need_snapshot = match last {
                None => true,
                Some(cp) => {
                    cp.files != diff.files
                        || cp.run_status.as_deref() != Some(unit.status.as_str())
                        || cp.gate.as_deref() != Some(unit.gate.as_str())
                }
            };
            let mut input = crate::swarm::SwarmReviewInput {
                files: diff.files.clone(),
                snapshot: None,
            };
            if need_snapshot {
                if let Ok(overview) = crate::worktree::review_overview(
                    &project.root,
                    &project.db_path,
                    &data_dir,
                    &unit.worktree_path,
                    None,
                ) {
                    let validation = crate::worktree::run_deterministic_checks(
                        &project.root,
                        &unit.worktree_path,
                        None,
                        &rules,
                    )
                    .ok();
                    input = crate::swarm::SwarmReviewInput::from_overview(overview, validation);
                }
            }
            inputs.insert(run_id.to_string(), input);
        }
        let (mission, new_events) = crate::swarm::with_store_mut(&project.db_path, |store| {
            crate::swarm::refresh_mission_in_store(store, &mission_id, &inputs)
        })?;
        let event = new_events
            .last()
            .cloned()
            .or_else(|| mission.events.last().cloned());
        let payload = crate::swarm::payload_for_mission(&mission, event);
        let _ = app_handle.emit("swarm:event", &payload);
        Ok(payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn set_swarm_unit_sector(
    app: AppHandle,
    state: State<'_, AppState>,
    mission_id: String,
    unit_id: String,
    sector_paths: Vec<String>,
) -> Result<crate::swarm::SwarmEventPayload, String> {
    let project = current_project(&state)?;
    let mission = crate::swarm::with_store_mut(&project.db_path, |store| {
        crate::swarm::set_unit_sector_in_store(store, &mission_id, &unit_id, &sector_paths)
    })?;
    let payload = crate::swarm::payload_for_mission(&mission, None);
    let _ = app.emit("swarm:event", &payload);
    Ok(payload)
}

#[tauri::command]
pub fn all_stop_swarm(
    app: AppHandle,
    state: State<'_, AppState>,
    mission_id: String,
) -> Result<crate::swarm::SwarmEventPayload, String> {
    let project = current_project(&state)?;
    let app_for_stop = app.clone();
    let db_for_stop = project.db_path.clone();
    let (mission, event) = crate::swarm::with_store_mut(&project.db_path, |store| {
        crate::swarm::all_stop_in_store(store, &mission_id, |run_id| {
            if !crate::agents::is_worker_run_live(run_id) {
                return Ok(());
            }
            let app_handle = app_for_stop.clone();
            let emit = std::sync::Arc::new(move |ev: crate::agents::AgentEvent| {
                let _ = app_handle.emit("agent:event", &ev);
            });
            crate::agents::stop_agent_run_core(&db_for_stop, run_id, emit)
        })
    })?;
    let payload = crate::swarm::SwarmEventPayload {
        mission,
        event: Some(event),
    };
    let _ = app.emit("swarm:event", &payload);
    Ok(payload)
}

#[tauri::command]
pub fn list_agent_runs(state: State<'_, AppState>) -> Result<Vec<crate::agents::AgentRun>, String> {
    let project = current_project(&state)?;
    Ok(crate::agents::list_agent_runs_core(&project.db_path))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_agent_run(
    app: AppHandle,
    state: State<'_, AppState>,
    title: String,
    prompt: String,
    slug: Option<String>,
    branch: Option<String>,
    worktree_path: Option<String>,
    agent: String,
    model: Option<String>,
    base_branch: Option<String>,
    mission_id: Option<String>,
    role: Option<String>,
    callsign: Option<String>,
    sector_paths: Option<Vec<String>>,
) -> Result<crate::agents::AgentRun, String> {
    let project = current_project(&state)?;
    let data_dir = state.data_dir.clone();
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let agent_app = app_handle.clone();
        let swarm_db = project.db_path.clone();
        let emit = std::sync::Arc::new(move |ev: crate::agents::AgentEvent| {
            let _ = agent_app.emit("agent:event", &ev);
            if ev.event_type != "chunk" {
                if let Ok(Some(payload)) = crate::swarm::with_store_mut(&swarm_db, |store| {
                    Ok(crate::swarm::handle_agent_event_in_store(store, &ev))
                }) {
                    let _ = agent_app.emit("swarm:event", &payload);
                }
            }
        });
        let run = crate::agents::start_agent_run_core(
            &project.root,
            &project.db_path,
            &data_dir,
            &title,
            &prompt,
            slug.as_deref(),
            branch.as_deref(),
            worktree_path.as_deref(),
            &agent,
            model.as_deref(),
            base_branch.as_deref(),
            emit,
        )?;

        if let Some(mission_id) = mission_id {
            let sectors = sector_paths.unwrap_or_else(|| {
                crate::worktree::predict_prompt_paths(&project.db_path, &prompt, 5)
                    .map(|paths| paths.into_iter().map(|p| p.path).collect())
                    .unwrap_or_default()
            });
            let role_for_unit = role.unwrap_or_else(|| "engineer".to_string());
            if let Ok(payload) = crate::swarm::with_store_mut(&project.db_path, |store| {
                let (_, payload) = crate::swarm::register_unit_in_store(
                    store,
                    &mission_id,
                    &run,
                    &role_for_unit,
                    callsign.as_deref(),
                    &sectors,
                )?;
                Ok(payload)
            }) {
                let _ = app_handle.emit("swarm:event", &payload);
            }
        }
        Ok(run)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn stop_agent_run(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
) -> Result<(), String> {
    let project = current_project(&state)?;
    let app_handle = app.clone();
    let swarm_db = project.db_path.clone();
    let emit = std::sync::Arc::new(move |ev: crate::agents::AgentEvent| {
        let _ = app_handle.emit("agent:event", &ev);
        if let Ok(Some(payload)) = crate::swarm::with_store_mut(&swarm_db, |store| {
            Ok(crate::swarm::handle_agent_event_in_store(store, &ev))
        }) {
            let _ = app_handle.emit("swarm:event", &payload);
        }
    });
    crate::agents::stop_agent_run_core(&project.db_path, &run_id, emit)
}

#[tauri::command]
pub fn get_agent_run_log(
    state: State<'_, AppState>,
    run_id: String,
    max_chars: Option<u32>,
) -> Result<String, String> {
    let data_dir = state.data_dir.clone();
    crate::agents::get_agent_run_log_core(&data_dir, &run_id, max_chars)
}

#[tauri::command]
pub async fn generate_learn_module(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    topic: String,
    existing_titles: Option<Vec<String>>,
    agent: String,
    model: Option<String>,
    language: Option<String>,
) -> Result<crate::learn::LearnModule, String> {
    let project = current_project(&state)?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let emit: crate::learn::LearnEmit = std::sync::Arc::new(move |ev: crate::learn::LearnEvent| {
            let _ = app_handle.emit("learn:event", &ev);
        });
        crate::learn::generate_learn_module_core(
            &project.root,
            &project.db_path,
            &request_id,
            &topic,
            existing_titles.as_deref(),
            &agent,
            model.as_deref(),
            language.as_deref(),
            emit,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cancel_learn_generation(request_id: String) {
    wecode_explain::cancel_request(&request_id);
}

#[tauri::command]
pub fn harness_open(
    app: AppHandle,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    crate::harness::harness_open(app, url, x, y, width, height)
}

#[tauri::command]
pub fn harness_set_bounds(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    crate::harness::harness_set_bounds(app, x, y, width, height)
}

#[tauri::command]
pub fn harness_navigate(app: AppHandle, url: String) -> Result<(), String> {
    crate::harness::harness_navigate(app, url)
}

#[tauri::command]
pub fn harness_action(app: AppHandle, action: String) -> Result<(), String> {
    crate::harness::harness_action(app, action)
}

#[tauri::command]
pub fn harness_close(app: AppHandle) -> Result<(), String> {
    crate::harness::harness_close(app)
}

#[tauri::command]
pub async fn commit_and_push_worktree(
    state: State<'_, AppState>,
    worktree_path: String,
    message: String,
    push: bool,
    create_pr: bool,
    pr_title: Option<String>,
    pr_body: Option<String>,
    base_branch: Option<String>,
    draft: Option<bool>,
    labels: Option<Vec<String>>,
    reviewers: Option<Vec<String>>,
) -> Result<crate::worktree::WorktreeSyncResult, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let labels = labels.unwrap_or_default();
        let reviewers = reviewers.unwrap_or_default();
        crate::worktree::commit_and_push_worktree(
            &project.root,
            &worktree_path,
            &message,
            push,
            create_pr,
            pr_title.as_deref(),
            pr_body.as_deref(),
            base_branch.as_deref(),
            draft.unwrap_or(false),
            &labels,
            &reviewers,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn submit_pr_review(
    state: State<'_, AppState>,
    worktree_path: String,
    event: String,
    body: Option<String>,
) -> Result<crate::worktree::PrReviewOutcome, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::submit_pr_review(
            &project.root,
            &worktree_path,
            &event,
            body.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_open_prs(
    state: State<'_, AppState>,
) -> Result<Vec<crate::worktree::OpenPullRequest>, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || crate::worktree::list_open_pull_requests(&project.root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn predict_prompt_paths(
    state: State<'_, AppState>,
    prompt: String,
    limit: Option<usize>,
) -> Result<Vec<crate::worktree::PredictedPath>, String> {
    let project = current_project(&state)?;
    crate::worktree::predict_prompt_paths(&project.db_path, &prompt, limit.unwrap_or(5))
}
