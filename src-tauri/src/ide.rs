//! "Open in IDE" helper: launches the user's installed editor CLI at `file:line:col`.
//!
//! Uses argument arrays (never a shell) and strictly confines paths to the active
//! project root. The editor executable comes from `WECODE_EDITOR` (optional) or
//! the first supported CLI found on `PATH`.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EditorKind {
    /// `code --goto path:line:col` (VS Code, Cursor, Windsurf, ...)
    GoToFlag,
    /// `zed path:line:col`
    ColonArg,
    /// `subl path:line:col`
    Sublime,
    /// `idea --line N --column M path`
    Idea,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct EditorSpec {
    command: String,
    display_name: String,
    kind: EditorKind,
}

fn spec_for_command(command: &str) -> EditorSpec {
    let base = Path::new(command)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(command)
        .to_ascii_lowercase();
    let (display, kind) = if base.starts_with("code") {
        ("VS Code", EditorKind::GoToFlag)
    } else if base == "cursor" {
        ("Cursor", EditorKind::GoToFlag)
    } else if base == "windsurf" {
        ("Windsurf", EditorKind::GoToFlag)
    } else if base.contains("zed") {
        ("Zed", EditorKind::ColonArg)
    } else if base.starts_with("subl") {
        ("Sublime Text", EditorKind::Sublime)
    } else if base.starts_with("idea") {
        ("IntelliJ IDEA", EditorKind::Idea)
    } else {
        (command, EditorKind::ColonArg)
    };
    EditorSpec {
        command: command.to_string(),
        display_name: display.to_string(),
        kind,
    }
}

fn find_executable(command: &str) -> Option<PathBuf> {
    if command.contains('/') || command.contains('\\') {
        let path = PathBuf::from(command);
        return path.is_file().then_some(path);
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(command);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            for ext in ["exe", "cmd", "bat"] {
                let candidate = dir.join(format!("{command}.{ext}"));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn resolve_editor() -> Option<EditorSpec> {
    if let Ok(custom) = std::env::var("WECODE_EDITOR") {
        let custom = custom.trim();
        if !custom.is_empty() && find_executable(custom).is_some() {
            return Some(spec_for_command(custom));
        }
    }
    for candidate in [
        "code", "cursor", "windsurf", "zed", "subl", "idea", "idea64",
    ] {
        if find_executable(candidate).is_some() {
            return Some(spec_for_command(candidate));
        }
    }
    None
}

fn location_args(spec: &EditorSpec, path: &Path, line: u32, column: u32) -> Vec<OsString> {
    let path_os: OsString = path.as_os_str().to_os_string();
    match spec.kind {
        EditorKind::GoToFlag => {
            let target = format!("{}:{}:{}", path.display(), line, column);
            vec![OsString::from("--goto"), OsString::from(target)]
        }
        EditorKind::ColonArg | EditorKind::Sublime => {
            let target = format!("{}:{}:{}", path.display(), line, column);
            vec![OsString::from(target)]
        }
        EditorKind::Idea => vec![
            OsString::from("--line"),
            OsString::from(line.to_string()),
            OsString::from("--column"),
            OsString::from(column.to_string()),
            path_os,
        ],
    }
}

/// Resolve a project-relative path strictly inside `root` (canonicalized).
fn resolve_project_file(root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let cleaned = rel_path.trim().replace('\\', "/");
    if cleaned.is_empty() || cleaned.contains('\0') || cleaned.starts_with('/') {
        return Err(format!("Invalid file path: {rel_path}"));
    }
    if cleaned.len() >= 2 && cleaned.as_bytes()[1] == b':' {
        return Err(format!("Invalid file path: {rel_path}"));
    }
    let canonical_root =
        std::fs::canonicalize(root).map_err(|e| format!("Cannot resolve project root: {e}"))?;
    let joined = canonical_root.join(&cleaned);
    let canonical_file =
        std::fs::canonicalize(&joined).map_err(|e| format!("Cannot open {rel_path}: {e}"))?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err("File is outside the active project".to_string());
    }
    Ok(canonical_file)
}

/// Open `rel_path` at an optional 1-based line/column in the user's editor.
/// Returns the display name of the editor that was launched.
pub fn open_in_editor(
    project_root: &Path,
    rel_path: &str,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<String, String> {
    let file = resolve_project_file(project_root, rel_path)?;
    let spec = resolve_editor().ok_or_else(|| {
        "No supported editor CLI found (tried code, cursor, windsurf, zed, subl, idea). Set WECODE_EDITOR to your editor command.".to_string()
    })?;
    let line = line.unwrap_or(1).max(1);
    let column = column.unwrap_or(1).max(1);
    let args = location_args(&spec, &file, line, column);
    Command::new(&spec.command)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Could not launch {}: {e}", spec.display_name))?;
    Ok(spec.display_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_specs_map_common_clis() {
        let code = spec_for_command("code");
        assert_eq!(code.kind, EditorKind::GoToFlag);
        assert_eq!(code.display_name, "VS Code");
        let cursor = spec_for_command("/usr/local/bin/cursor");
        assert_eq!(cursor.kind, EditorKind::GoToFlag);
        let zed = spec_for_command("zed");
        assert_eq!(zed.kind, EditorKind::ColonArg);
        let idea = spec_for_command("idea");
        assert_eq!(idea.kind, EditorKind::Idea);
        let custom = spec_for_command("my-editor");
        assert_eq!(custom.kind, EditorKind::ColonArg);
    }

    #[test]
    fn location_arguments_include_line_and_column() {
        let path = Path::new("/tmp/project/src/app.ts");
        let code_args = location_args(&spec_for_command("code"), path, 12, 4);
        assert_eq!(code_args.len(), 2);
        assert_eq!(code_args[0], OsString::from("--goto"));
        assert_eq!(code_args[1], OsString::from("/tmp/project/src/app.ts:12:4"));

        let idea_args = location_args(&spec_for_command("idea"), path, 12, 4);
        assert_eq!(
            idea_args,
            vec![
                OsString::from("--line"),
                OsString::from("12"),
                OsString::from("--column"),
                OsString::from("4"),
                OsString::from(path.as_os_str()),
            ]
        );
    }

    #[test]
    fn project_file_resolution_blocks_escape_and_missing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("proj");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/app.ts"), "export const x = 1;\n").unwrap();
        let file = resolve_project_file(&root, "src/app.ts").unwrap();
        assert!(file.ends_with("src/app.ts"));
        assert!(resolve_project_file(&root, "../outside.txt").is_err());
        assert!(resolve_project_file(&root, "/etc/passwd").is_err());
        assert!(resolve_project_file(&root, "").is_err());
        assert!(resolve_project_file(&root, "src/missing.ts").is_err());
    }
}
