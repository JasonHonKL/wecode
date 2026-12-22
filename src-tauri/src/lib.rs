mod commands;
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_view: Option<String>,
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
    }

    #[test]
    fn settings_camel_case_roundtrip_and_ui_skips_none() {
        let s: Settings = serde_json::from_str(
            r#"{"defaultAgent":"opencode","models":{"opencode":"deepseek/flash"},"ui":{"textSize":"compact","reduceMotion":true,"defaultView":"graph"}}"#,
        )
        .unwrap();
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["defaultAgent"], "opencode");
        assert_eq!(v["models"]["opencode"], "deepseek/flash");
        assert_eq!(
            v["ui"],
            serde_json::json!({"textSize": "compact", "reduceMotion": true, "defaultView": "graph"})
        );
        let empty = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(empty["models"], serde_json::json!({}));
        assert_eq!(empty["ui"], serde_json::json!({}));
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
            commands::get_impact,
            commands::find_path,
            commands::get_map,
            commands::get_file_tree,
            commands::get_file_node,
            commands::get_entry_points,
            commands::get_entry_paths,
            commands::detect_agents,
            commands::list_agent_models,
            commands::get_annotation,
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
            commands::commit_and_push_worktree,
            commands::predict_prompt_paths,
            commands::load_pull_request,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
