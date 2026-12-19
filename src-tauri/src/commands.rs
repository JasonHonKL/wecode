use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{last_project_file, load_settings, project_db_path, save_settings, worktree, AppState, Project, Settings};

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
    let mut guard = state.project.lock().map_err(|_| "project state poisoned".to_string())?;
    *guard = Some(project);
    drop(guard);
    let _ = app;
    Ok(info)
}

#[tauri::command]
pub async fn index_project(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<wecode_core::IndexSummary, String> {
    let project = current_project(&state)?;
    let emitter_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let on_progress = move |p: wecode_core::IndexProgress| {
            let _ = emitter_app.emit("index:progress", &p);
        };
        wecode_core::index_project(&project.root, &project.db_path, &on_progress)
            .map_err(|e| format!("Indexing failed: {e}"))
    })
    .await
    .map_err(|e| format!("Indexing task failed: {e}"))?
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
) -> Result<Option<wecode_explain::AnnotationRecord>, String> {
    let project = current_project(&state)?;
    wecode_explain::get_annotation(&project.db_path, &project.root, &target_kind, &target_id)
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
    force: Option<bool>,
) -> Result<wecode_explain::AnnotationRecord, String> {
    let project = current_project(&state)?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let on_event = move |ev: wecode_explain::ExplainEvent| {
            let _ = app_handle.emit("explain:event", &ev);
        };
        wecode_explain::explain_target_with_model(
            &project.db_path,
            &project.root,
            &target_kind,
            &target_id,
            &agent,
            model.as_deref(),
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
) -> Result<wecode_explain::AskResult, String> {
    let project = current_project(&state)?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let on_event = move |ev: wecode_explain::AskEvent| {
            let _ = app_handle.emit("ask:event", &ev);
        };
        wecode_explain::ask_question_with_model(
            &project.db_path,
            &project.root,
            thread_id.as_deref(),
            &target_kind,
            &target_id,
            &question,
            &agent,
            model.as_deref(),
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

#[tauri::command]
pub async fn list_worktrees(state: State<'_, AppState>) -> Result<Vec<worktree::WorktreeInfo>, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || worktree::list_worktrees(&project.root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_agent_worktree(
    state: State<'_, AppState>,
    slug: String,
    branch: String,
    base_branch: Option<String>,
) -> Result<worktree::WorktreeInfo, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        worktree::create_agent_worktree(&project.root, &slug, &branch, base_branch.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_worktree_diff(
    state: State<'_, AppState>,
    worktree_path: String,
) -> Result<Vec<worktree::WorktreeChangedFile>, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || worktree::get_worktree_diff(&project.root, &worktree_path))
        .await
        .map_err(|e| e.to_string())?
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
) -> Result<worktree::WorktreeSyncResult, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        worktree::commit_and_push_worktree(
            &project.root,
            &worktree_path,
            &message,
            push,
            create_pr,
            pr_title.as_deref(),
            pr_body.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_open_prs(
    state: State<'_, AppState>,
) -> Result<Vec<worktree::OpenPullRequest>, String> {
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || worktree::list_open_pull_requests(&project.root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn predict_prompt_paths(
    state: State<'_, AppState>,
    prompt: String,
    limit: Option<usize>,
) -> Result<Vec<worktree::PredictedPath>, String> {
    let project = current_project(&state)?;
    worktree::predict_prompt_paths(&project.db_path, &prompt, limit.unwrap_or(5))
}
