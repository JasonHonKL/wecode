//! File discovery: walks a project root honoring `.gitignore` and skip rules.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use ignore::WalkBuilder;

use crate::model::IndexOptions;

/// Directories that are never indexed, regardless of `.gitignore`.
pub const ALWAYS_SKIP_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "target",
    ".git",
    ".next",
    "coverage",
    ".codegraph",
];

/// A source file discovered by the walker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceFile {
    /// Path relative to the project root, using forward slashes.
    pub path: String,
    /// Absolute (or root-joined) path on disk.
    pub abs_path: PathBuf,
    /// Language tag: `typescript`, `tsx`, `javascript`, `jsx`, `python`, `go`, `cpp`, `rust`.
    pub language: String,
    pub size: u64,
    /// Modification time in unix milliseconds.
    pub mtime: i64,
}

/// Result of walking a project root.
#[derive(Debug, Clone, Default)]
pub struct WalkOutcome {
    pub files: Vec<SourceFile>,
    /// Candidate source files skipped (declaration files, oversized files).
    pub skipped: usize,
    /// Non-fatal errors encountered while walking.
    pub errors: Vec<String>,
}

/// Detect whether a path has a supported extension, returning its language.
///
/// This includes `*.d.ts` (which is later skipped as a declaration file) so the
/// walker can report it as a skipped candidate.
pub fn candidate_language(path: &str) -> Option<&'static str> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".ts") || lower.ends_with(".mts") || lower.ends_with(".cts") {
        Some("typescript")
    } else if lower.ends_with(".tsx") {
        Some("tsx")
    } else if lower.ends_with(".jsx") {
        Some("jsx")
    } else if lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs") {
        Some("javascript")
    } else if lower.ends_with(".py") || lower.ends_with(".pyi") {
        Some("python")
    } else if lower.ends_with(".go") {
        Some("go")
    } else if ends_with_any(&lower, &[".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".h", ".c"]) {
        Some("cpp")
    } else if lower.ends_with(".rs") {
        Some("rust")
    } else {
        None
    }
}

fn ends_with_any(lower: &str, exts: &[&str]) -> bool {
    exts.iter().any(|e| lower.ends_with(e))
}

/// Language tag for a file path, or `None` if it should not be indexed.
pub fn language_for_path(path: &str) -> Option<&'static str> {
    let lang = candidate_language(path)?;
    if is_declaration_file(path) {
        return None;
    }
    Some(lang)
}

/// True for TypeScript declaration files (`*.d.ts`, `*.d.mts`, `*.d.cts`).
pub fn is_declaration_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".d.ts") || lower.ends_with(".d.mts") || lower.ends_with(".d.cts")
}

fn should_descend(name: &str, is_dir: bool) -> bool {
    if name.is_empty() {
        return true;
    }
    // Hidden files and directories are never indexed.
    if name.starts_with('.') {
        return false;
    }
    if is_dir && ALWAYS_SKIP_DIRS.contains(&name) {
        return false;
    }
    true
}

/// Walk `root` and return indexable source files sorted by relative posix path.
pub fn walk_project(root: &Path, options: &IndexOptions) -> Result<WalkOutcome> {
    if !root.exists() {
        bail!("project root does not exist: {}", root.display());
    }
    if !root.is_dir() {
        bail!("project root is not a directory: {}", root.display());
    }

    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        .require_git(false)
        .follow_links(false)
        .threads(1);

    // Always-skipped directories + hidden entries.
    let root_owned = root.to_path_buf();
    builder.filter_entry(move |entry| {
        if entry.path() == root_owned || entry.depth() == 0 {
            return true;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let name = entry.file_name().to_string_lossy();
        should_descend(&name, is_dir)
    });

    let mut outcome = WalkOutcome::default();
    let mut seen: HashSet<String> = HashSet::new();

    for result in builder.build() {
        let entry = match result {
            Ok(entry) => entry,
            Err(err) => {
                outcome.errors.push(format!("walk error: {err}"));
                continue;
            }
        };
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() || ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if path == root {
            continue;
        }
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let Some(lang) = candidate_language(&rel_str) else {
            continue;
        };
        if is_declaration_file(&rel_str) {
            outcome.skipped += 1;
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(err) => {
                outcome.errors.push(format!("{rel_str}: {err}"));
                continue;
            }
        };
        let size = meta.len();
        if size > options.max_file_size {
            outcome.skipped += 1;
            continue;
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if !seen.insert(rel_str.clone()) {
            continue;
        }
        outcome.files.push(SourceFile {
            path: rel_str,
            abs_path: path.to_path_buf(),
            language: lang.to_string(),
            size,
            mtime,
        });
    }

    outcome.files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(outcome)
}

/// Read a project file as UTF-8 text with a friendly error message.
pub fn read_project_file(root: &Path, rel_path: &str) -> Result<String> {
    let full = root.join(rel_path);
    let bytes = fs::read(&full).with_context(|| format!("failed to read {}", full.display()))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}
