pub mod agents;
mod commands;
pub mod harness;
pub mod ide;
pub mod learn;
pub mod rules;
pub mod swarm;
pub mod watcher;
pub mod worktree;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::Manager;

pub use commands::*;

/// The currently open project. `db_path` lives in the app-data directory so we never
/// write into the user's repository.
#[derive(Clone, Debug)]
pub struct Project {
    pub root: PathBuf,
    pub db_path: PathBuf,
}

pub struct AppState {
    pub project: Mutex<Option<Project>>,
    pub data_dir: PathBuf,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub default_agent: Option<String>,
    #[serde(default)]
    pub models: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub ui: UiSettings,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_size: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reduce_motion: Option<bool>,
    /// ADHD-friendly calm mode: quieter surfaces, reduced motion, fewer panels on open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calm_mode: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_view: Option<String>,
    /// "dark" | "light" | "system"; stored as given, None = unset/default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    /// UI + explanation language: "en" | "zh"; stored as given, None = unset/default ("en").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

pub fn project_db_path(data_dir: &Path, root: &Path) -> PathBuf {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    root.to_string_lossy().hash(&mut hasher);
    let key = format!("{:016x}", hasher.finish());
    data_dir.join("projects").join(format!("{key}.db"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_backwards_compatible_with_old_files() {
        let old: Settings = serde_json::from_str(r#"{"defaultAgent":"claude"}"#).unwrap();
        assert_eq!(old.default_agent.as_deref(), Some("claude"));
        assert!(old.models.is_empty());
        assert_eq!(old.ui, UiSettings::default());
        assert!(old.ui.theme.is_none());

        // Old settings files with ui fields but no theme still load.
        let old_ui: Settings = serde_json::from_str(
            r#"{"defaultAgent":"claude","ui":{"textSize":"large","reduceMotion":false,"defaultView":"map"}}"#,
        )
        .unwrap();
        assert_eq!(old_ui.ui.text_size.as_deref(), Some("large"));
        assert_eq!(old_ui.ui.reduce_motion, Some(false));
        assert_eq!(old_ui.ui.default_view.as_deref(), Some("map"));
        assert!(old_ui.ui.theme.is_none());
    }

    #[test]
    fn settings_camel_case_roundtrip_and_ui_skips_none() {
        let s: Settings = serde_json::from_str(
            r#"{"defaultAgent":"opencode","models":{"opencode":"deepseek/flash"},"ui":{"textSize":"compact","reduceMotion":true,"defaultView":"graph","theme":"light"}}"#,
        )
        .unwrap();
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["defaultAgent"], "opencode");
        assert_eq!(v["models"]["opencode"], "deepseek/flash");
        assert_eq!(
            v["ui"],
            serde_json::json!({"textSize": "compact", "reduceMotion": true, "defaultView": "graph", "theme": "light"})
        );
        let empty = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(empty["models"], serde_json::json!({}));
        assert_eq!(empty["ui"], serde_json::json!({}));
        // UiSettings::default() serializes without a theme key.
        assert!(UiSettings::default().theme.is_none());
        assert!(!serde_json::to_value(UiSettings::default()).unwrap().as_object().unwrap().contains_key("theme"));
    }

    #[test]
    fn settings_ui_calm_mode_roundtrip() {
        let s: Settings = serde_json::from_str(r#"{"ui":{"calmMode":true}}"#).unwrap();
        assert_eq!(s.ui.calm_mode, Some(true));
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["ui"]["calmMode"], true);
        let back: Settings = serde_json::from_value(v).unwrap();
        assert_eq!(back.ui.calm_mode, Some(true));
        assert!(!serde_json::to_value(UiSettings::default())
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("calmMode"));
    }

    #[test]
    fn settings_ui_language_roundtrip_and_defaults() {
        for value in ["en", "zh"] {
            let s: Settings =
                serde_json::from_str(&format!(r#"{{"ui":{{"language":"{value}"}}}}"#)).unwrap();
            assert_eq!(s.ui.language.as_deref(), Some(value));
            let v = serde_json::to_value(&s).unwrap();
            assert_eq!(v["ui"]["language"], value);
            let back: Settings = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(back.ui.language.as_deref(), Some(value));
            assert_eq!(serde_json::to_value(&back).unwrap(), v);
        }
        // Absent or null language loads as None and None is skipped when serializing.
        let absent: Settings = serde_json::from_str(r#"{"ui":{}}"#).unwrap();
        assert!(absent.ui.language.is_none());
        let null_lang: Settings = serde_json::from_str(r#"{"ui":{"language":null}}"#).unwrap();
        assert!(null_lang.ui.language.is_none());
        assert_eq!(serde_json::to_value(&absent).unwrap()["ui"], serde_json::json!({}));
        // Language composes with the other UI fields, and legacy files without it still load.
        let combo: Settings = serde_json::from_str(
            r#"{"ui":{"textSize":"large","theme":"dark","language":"zh"}}"#,
        )
        .unwrap();
        assert_eq!(combo.ui.language.as_deref(), Some("zh"));
        assert_eq!(combo.ui.theme.as_deref(), Some("dark"));
        assert_eq!(combo.ui.text_size.as_deref(), Some("large"));
        let old: Settings = serde_json::from_str(r#"{"ui":{"theme":"light"}}"#).unwrap();
        assert!(old.ui.language.is_none());
    }

    #[test]
    fn settings_ui_theme_roundtrip_and_values() {
        for value in ["dark", "light", "system"] {
            let s: Settings =
                serde_json::from_str(&format!(r#"{{"ui":{{"theme":"{value}"}}}}"#)).unwrap();
            assert_eq!(s.ui.theme.as_deref(), Some(value));
            let v = serde_json::to_value(&s).unwrap();
            assert_eq!(v["ui"]["theme"], value);
            let back: Settings = serde_json::from_value(v).unwrap();
            assert_eq!(back.ui.theme.as_deref(), Some(value));
        }
        // Absent or null theme loads as None; None is skipped when serializing.
        let absent: Settings = serde_json::from_str(r#"{"ui":{}}"#).unwrap();
        assert!(absent.ui.theme.is_none());
        let null_theme: Settings = serde_json::from_str(r#"{"ui":{"theme":null}}"#).unwrap();
        assert!(null_theme.ui.theme.is_none());
        let v = serde_json::to_value(&absent).unwrap();
        assert_eq!(v["ui"], serde_json::json!({}));
        // Stored as given.
        let custom: Settings = serde_json::from_str(r#"{"ui":{"theme":"high-contrast"}}"#).unwrap();
        assert_eq!(custom.ui.theme.as_deref(), Some("high-contrast"));
        assert_eq!(
            serde_json::to_value(&custom).unwrap()["ui"]["theme"],
            "high-contrast"
        );
    }
}

pub fn load_settings(data_dir: &Path) -> Settings {
    let path = data_dir.join("settings.json");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save_settings(data_dir: &Path, settings: &Settings) -> Result<(), String> {
    std::fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let path = data_dir.join("settings.json");
    let raw = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    std::fs::write(path, raw).map_err(|e| e.to_string())
}

fn last_project_file(data_dir: &Path) -> PathBuf {
    data_dir.join("last_project.txt")
}

fn restore_last_project(data_dir: &Path) -> Option<Project> {
    let raw = std::fs::read_to_string(last_project_file(data_dir)).ok()?;
    let root = PathBuf::from(raw.trim());
    if root.is_dir() {
        let db_path = project_db_path(data_dir, &root);
        Some(Project { root, db_path })
    } else {
        None
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("wecode"));
            let _ = std::fs::create_dir_all(&data_dir);
            let project = restore_last_project(&data_dir);
            if let Some(ref proj) = project {
                if wecode_core::has_index(&proj.db_path) {
                    let _ = watcher::watch(
                        app.handle().clone(),
                        &proj.root,
                        &proj.db_path,
                    );
                }
            }
            app.manage(AppState {
                project: Mutex::new(project),
                data_dir,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_project,
            commands::open_project,
            commands::index_project,
            commands::get_stats,
            commands::search_nodes,
            commands::get_node,
            commands::get_source,
            commands::open_in_editor,
            commands::get_impact,
            commands::get_call_flow,
            commands::get_learn_graph,
            commands::find_path,
            commands::get_map,
            commands::get_file_tree,
            commands::get_file_node,
            commands::get_entry_points,
            commands::get_entry_paths,
            commands::detect_agents,
            commands::list_agent_models,
            commands::get_annotation,
            commands::get_brief_coverage,
            commands::explain_target,
            commands::cancel_explain,
            commands::list_threads,
            commands::get_thread,
            commands::ask_question,
            commands::delete_thread,
            commands::get_settings,
            commands::set_settings,
            commands::list_worktrees,
            commands::create_agent_worktree,
            commands::get_worktree_diff,
            commands::get_review_diff,
            commands::get_review_overview,
            commands::get_review_commits,
            commands::list_review_branches,
            commands::explain_change,
            commands::get_change_annotation,
            commands::explain_pr_overview,
            commands::get_pr_overview_annotation,
            commands::get_review_file,
            commands::get_review_rules,
            commands::set_review_rules,
            commands::run_review_checks,
            commands::validate_review,
            commands::commit_and_push_worktree,
            commands::submit_pr_review,
            commands::predict_prompt_paths,
            commands::list_open_prs,
            commands::get_swarm_store,
            commands::get_swarm_checkpoint,
            commands::create_swarm_mission,
            commands::set_swarm_mission_status,
            commands::refresh_swarm_mission,
            commands::set_swarm_unit_sector,
            commands::all_stop_swarm,
            commands::list_agent_runs,
            commands::start_agent_run,
            commands::stop_agent_run,
            commands::get_agent_run_log,
            commands::manager_chat,
            commands::cancel_manager_chat,
            commands::harness_open,
            commands::harness_set_bounds,
            commands::harness_navigate,
            commands::harness_action,
            commands::harness_close,
            commands::generate_learn_module,
            commands::cancel_learn_generation,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
