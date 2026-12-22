//! Live workspace watcher: debounced incremental re-indexing.
//!
//! A `notify` watcher observes the open workspace, ignores build/VCS/ignored
//! directories, coalesces bursts of filesystem events for ~350ms and then runs
//! `wecode_core::index_project_incremental` on a worker thread. When the sync
//! completes the frontend receives an `index:synced` event with the summary.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use notify::event::EventKind;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use wecode_core::IndexSummary;

const DEBOUNCE_QUIET_MS: u64 = 350;
const WORKER_POLL_MS: u64 = 120;

/// Serializes manual indexing and watcher-triggered syncs.
static SYNC_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub fn sync_lock() -> &'static Mutex<()> {
    SYNC_LOCK.get_or_init(|| Mutex::new(()))
}

struct ActiveWatcher {
    root: PathBuf,
    stop: Arc<AtomicBool>,
    // Kept alive while this entry is active; dropping it stops OS events.
    _watcher: RecommendedWatcher,
}

static ACTIVE: OnceLock<Mutex<Option<ActiveWatcher>>> = OnceLock::new();

fn active_slot() -> &'static Mutex<Option<ActiveWatcher>> {
    ACTIVE.get_or_init(|| Mutex::new(None))
}

/// Payload for the `index:synced` event emitted after a background sync.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSyncedPayload {
    pub root: String,
    pub summary: IndexSummary,
}

/// Stop any active workspace watcher.
pub fn stop() {
    let mut slot = active_slot().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = slot.take() {
        active.stop.store(true, Ordering::Relaxed);
    }
}

/// Watch `root` and incrementally re-index `db_path` on debounced changes.
///
/// Starting a watcher for the same root is a no-op; a different project
/// replaces and stops the previous watcher.
pub fn watch(app: AppHandle, root: &Path, db_path: &Path) -> Result<(), String> {
    let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut slot = active_slot().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = slot.as_ref() {
        if active.root == root {
            return Ok(());
        }
    }
    if let Some(active) = slot.take() {
        active.stop.store(true, Ordering::Relaxed);
    }

    let (tx, rx) = mpsc::channel::<Vec<PathBuf>>();
    let filter_root = root.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else {
            return;
        };
        if matches!(event.kind, EventKind::Access(_)) {
            return;
        }
        if event
            .paths
            .iter()
            .any(|p| is_relevant_path(&filter_root, p))
        {
            let _ = tx.send(event.paths);
        }
    })
    .map_err(|e| format!("Cannot start file watcher: {e}"))?;

    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| format!("Cannot watch project folder: {e}"))?;

    let stop = Arc::new(AtomicBool::new(false));
    let worker_stop = stop.clone();
    let worker_root = root.clone();
    let worker_db = db_path.to_path_buf();
    let worker_app = app.clone();
    std::thread::Builder::new()
        .name("wecode-watcher".to_string())
        .spawn(move || {
            watcher_loop(worker_app, worker_root, worker_db, worker_stop, rx);
        })
        .map_err(|e| format!("Cannot spawn watcher thread: {e}"))?;

    *slot = Some(ActiveWatcher {
        root,
        stop,
        _watcher: watcher,
    });
    Ok(())
}

fn watcher_loop(
    app: AppHandle,
    root: PathBuf,
    db_path: PathBuf,
    stop: Arc<AtomicBool>,
    rx: mpsc::Receiver<Vec<PathBuf>>,
) {
    while !stop.load(Ordering::Relaxed) {
        match rx.recv_timeout(Duration::from_millis(WORKER_POLL_MS)) {
            Ok(_) => {
                // Coalesce until the workspace has been quiet for the debounce window.
                loop {
                    if stop.load(Ordering::Relaxed) {
                        return;
                    }
                    match rx.recv_timeout(Duration::from_millis(DEBOUNCE_QUIET_MS)) {
                        Ok(_) => continue,
                        Err(RecvTimeoutError::Timeout) => break,
                        Err(RecvTimeoutError::Disconnected) => return,
                    }
                }
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                let _guard = sync_lock().lock().unwrap_or_else(|e| e.into_inner());
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                match wecode_core::index_project_incremental(&root, &db_path, &|_| {}) {
                    Ok(summary) => {
                        let payload = IndexSyncedPayload {
                            root: root.to_string_lossy().to_string(),
                            summary,
                        };
                        let _ = app.emit("index:synced", payload);
                    }
                    Err(err) => {
                        eprintln!("wecode watcher sync failed: {err}");
                    }
                }
            }
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

fn ignored_component(component: &str) -> bool {
    component.starts_with('.')
        || matches!(
            component,
            "node_modules" | "dist" | "build" | "target" | "coverage"
        )
}

fn is_config_file(name: &str) -> bool {
    matches!(
        name,
        "tsconfig.json" | "jsconfig.json" | "go.mod" | "Cargo.toml" | "package.json"
    )
}

/// Decide whether a filesystem path can affect the indexed graph.
fn is_relevant_path(root: &Path, path: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(root) else {
        return false;
    };
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    if rel_str.is_empty() {
        return false;
    }
    if rel_str.split('/').any(ignored_component) {
        return false;
    }
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if is_config_file(name) {
            return true;
        }
    }
    if wecode_core::walker::candidate_language(&rel_str).is_some() {
        return true;
    }
    // Directory events (or extensionless files) can carry nested file changes.
    rel.extension().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relevant_paths_cover_sources_configs_and_skip_generated_dirs() {
        let root = std::env::temp_dir().join("wecode-watcher-test-root");
        let check = |rel: &str| is_relevant_path(&root, &root.join(rel));
        assert!(check("src/app.ts"));
        assert!(check("src/lib/util.tsx"));
        assert!(check("pkg/main.py"));
        assert!(check("cmd/main.go"));
        assert!(check("native/widget.cpp"));
        assert!(check("tsconfig.json"));
        assert!(check("package.json"));
        assert!(check("src"));
        assert!(!check(""));
        assert!(!check("node_modules/pkg/index.js"));
        assert!(!check("dist/app.js"));
        assert!(!check("build/out.js"));
        assert!(!check("target/debug/main.rs"));
        assert!(!check(".git/index"));
        assert!(!check(".worktrees/feature/src/app.ts"));
        assert!(!check("src/readme.md"));
    }
}
