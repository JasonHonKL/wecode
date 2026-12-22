//! Two-pass reference resolution: imports first, then symbols.
//!
//! Pass 1 resolves module specifiers (relative paths, extension probing,
//! tsconfig/jsconfig `baseUrl` + `paths`) into `imports` edges between file
//! nodes. Pass 2 resolves calls / instantiations / heritage / type references
//! against same-file symbols, symbols exported by imported files and, as a
//! last resort, unique global symbols.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;

use anyhow::{Context, Result};
use rusqlite::{params, Connection};

use crate::store;

const MODULE_EXTS: &[&str] = &[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

const CALLABLE_KINDS: &[&str] = &[
    "function",
    "class",
    "constant",
    "variable",
    "enum",
    "namespace",
    "property",
    "method",
];
const TYPE_KINDS: &[&str] = &["class", "interface", "type_alias", "enum", "namespace"];
const INSTANTIATE_KINDS: &[&str] = &["class", "function"];

/// Counters produced by a resolution pass.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolveStats {
    pub imports_resolved: usize,
    pub imports_failed: usize,
    pub refs_resolved: usize,
    pub refs_failed: usize,
}

// ---------------------------------------------------------------------------
// Import specifier resolution
// ---------------------------------------------------------------------------

/// Resolves module specifiers to indexed files.
///
/// TypeScript/JavaScript: relative specifiers (with extension probing and
/// `/index.*`), root-relative `/src/...` and `tsconfig.json` / `jsconfig.json`
/// `compilerOptions.baseUrl` + `compilerOptions.paths`.
///
/// Python: dotted module paths (extractors pre-resolve relative imports to
/// project-relative paths) probing `mod.py` and `mod/__init__.py`.
///
/// Go: import paths stripped of the `go.mod` module prefix resolve to the
/// package directory's first non-test file.
///
/// C/C++: `#include "x.h"` resolved against the including file's directory,
/// the project root, then a deterministic suffix match.
///
/// Rust: `crate::`, `self::`, `super::` and relative module paths probing
/// `<path>.rs` / `<path>/mod.rs`, with a fallback that strips trailing item
/// segments when a `use` imports an item from a module file.
#[derive(Debug, Clone, Default)]
struct TsConfig {
    base_dir: String,
    has_base_url: bool,
    paths: Vec<(String, Vec<String>)>,
}

#[derive(Debug, Clone, Default)]
pub struct ImportResolver {
    files: HashSet<String>,
    default_config: TsConfig,
    /// Nearest nested `tsconfig.json` / `jsconfig.json` per workspace directory.
    nested_configs: HashMap<String, TsConfig>,
    /// `(directory, module path)` pairs sorted from deepest directory first.
    go_modules: Vec<(String, String)>,
}

impl ImportResolver {
    pub fn new(files: HashSet<String>, root: &Path) -> Self {
        let default_config = load_tsconfig(root, "").unwrap_or_default();
        let mut dirs: BTreeSet<String> = BTreeSet::new();
        for file in &files {
            let mut dir = parent_dir(file).to_string();
            while !dir.is_empty() {
                dirs.insert(dir.clone());
                dir = parent_dir(&dir).to_string();
            }
        }
        let mut nested_configs: HashMap<String, TsConfig> = HashMap::new();
        let mut go_modules: Vec<(String, String)> = Vec::new();
        if let Some(module) = load_go_module_at(root, "") {
            go_modules.push((String::new(), module));
        }
        for dir in dirs {
            if let Some(config) = load_tsconfig(root, &dir) {
                nested_configs.insert(dir.clone(), config);
            }
            if let Some(module) = load_go_module_at(root, &dir) {
                go_modules.push((dir, module));
            }
        }
        // Deepest (nested) module directory wins for files inside it.
        go_modules.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(&b.0)));
        Self {
            files,
            default_config,
            nested_configs,
            go_modules,
        }
    }

    /// Construct with explicit settings (used by unit tests).
    pub fn with_config(
        files: HashSet<String>,
        base_dir: &str,
        has_base_url: bool,
        paths: Vec<(String, Vec<String>)>,
    ) -> Self {
        let mut paths = paths;
        paths.sort_by(|a, b| pattern_order(&a.0, &b.0));
        Self {
            files,
            default_config: TsConfig {
                base_dir: base_dir.to_string(),
                has_base_url,
                paths,
            },
            nested_configs: HashMap::new(),
            go_modules: Vec::new(),
        }
    }

    /// Resolve `specifier` for a file of the given language.
    pub fn resolve_for_language(&self, specifier: &str, from_file: &str, language: &str) -> Option<String> {
        match language {
            "python" => self.resolve_python(specifier),
            "go" => self.resolve_go(specifier, from_file),
            "cpp" => self.resolve_cpp(specifier, from_file),
            "rust" => self.resolve_rust(specifier, from_file),
            "typescript" | "tsx" | "javascript" | "jsx" => {
                self.resolve_for_tsconfig(specifier, from_file, self.config_for_file(from_file))
            }
            _ => self.resolve(specifier, from_file),
        }
    }

    fn config_for_file(&self, from_file: &str) -> &TsConfig {
        let mut dir = parent_dir(from_file).to_string();
        while !dir.is_empty() {
            if let Some(config) = self.nested_configs.get(&dir) {
                return config;
            }
            dir = parent_dir(&dir).to_string();
        }
        &self.default_config
    }

    /// Resolve `specifier` as imported from `from_file` (relative posix path).
    pub fn resolve(&self, specifier: &str, from_file: &str) -> Option<String> {
        self.resolve_for_tsconfig(specifier, from_file, self.config_for_file(from_file))
    }

    fn resolve_for_tsconfig(&self, specifier: &str, from_file: &str, config: &TsConfig) -> Option<String> {
        let spec = specifier.trim();
        if spec.is_empty() {
            return None;
        }
        if spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".." {
            let dir = parent_dir(from_file);
            let joined = if dir.is_empty() {
                spec.to_string()
            } else {
                format!("{dir}/{spec}")
            };
            return self.probe(&joined);
        }
        if let Some(rest) = spec.strip_prefix('/') {
            return self.probe(rest);
        }
        // tsconfig `paths` mapping.
        for (pattern, targets) in &config.paths {
            if let Some(capture) = match_pattern(pattern, spec) {
                for target in targets {
                    let substituted = target.replace('*', &capture);
                    let joined = join_rel(&config.base_dir, &substituted);
                    if let Some(found) = self.probe(&joined) {
                        return Some(found);
                    }
                }
            }
        }
        // tsconfig `baseUrl`.
        if config.has_base_url {
            let joined = join_rel(&config.base_dir, spec);
            if let Some(found) = self.probe(&joined) {
                return Some(found);
            }
        }
        None
    }

    fn probe(&self, candidate: &str) -> Option<String> {
        let norm = normalize_rel_path(candidate)?;
        if norm.is_empty() {
            return None;
        }
        for c in expand_candidates(&norm) {
            if self.files.contains(&c) {
                return Some(c);
            }
        }
        None
    }

    /// Dotted module path (extractors pre-resolve relative imports) probing
    /// `mod.py`, `mod/__init__.py` and `mod.pyi`.
    fn resolve_python(&self, specifier: &str) -> Option<String> {
        let norm = normalize_rel_path(specifier)?;
        if norm.is_empty() {
            return None;
        }
        let candidates = [
            norm.clone(),
            format!("{norm}.py"),
            format!("{norm}/__init__.py"),
            format!("{norm}.pyi"),
        ];
        candidates.into_iter().find(|c| self.files.contains(c))
    }

    /// Go import path: project-local imports (module path from the nearest
    /// `go.mod`) resolve to the package directory's first non-test file, sorted.
    /// External and stdlib imports stay unresolved; one file covers the package.
    fn resolve_go(&self, specifier: &str, from_file: &str) -> Option<String> {
        let spec = specifier.trim();
        if spec.is_empty() {
            return None;
        }
        let (module_dir, module) = self.go_modules.iter().find(|(dir, _)| {
            dir.is_empty() || from_file == dir || from_file.starts_with(&format!("{dir}/"))
        })?;
        let rel_dir = if spec == module {
            ""
        } else {
            spec.strip_prefix(&format!("{module}/"))?
        };
        let prefix = if rel_dir.is_empty() {
            module_dir.clone()
        } else {
            join_rel(module_dir, rel_dir)
        };
        let in_dir = |f: &&String| {
            let f = f.as_str();
            if !f.ends_with(".go") {
                return false;
            }
            if prefix.is_empty() {
                !f.contains('/')
            } else {
                match f.strip_prefix(&format!("{prefix}/")) {
                    Some(rest) => !rest.contains('/'),
                    None => false,
                }
            }
        };
        let mut candidates: Vec<&String> = self
            .files
            .iter()
            .filter(|f| in_dir(f) && !f.ends_with("_test.go"))
            .collect();
        if candidates.is_empty() {
            candidates = self.files.iter().filter(in_dir).collect();
        }
        candidates.sort();
        candidates.into_iter().next().cloned()
    }

    /// C/C++ `#include` path: relative to the including file, then project
    /// root, then a deterministic suffix match (include-path style).
    fn resolve_cpp(&self, specifier: &str, from_file: &str) -> Option<String> {
        let spec = specifier.trim().trim_matches('"').trim_matches('<').trim_matches('>');
        if spec.is_empty() {
            return None;
        }
        let dir = parent_dir(from_file);
        if !dir.is_empty() {
            if let Some(found) = self.probe_exact(&format!("{dir}/{spec}")) {
                return Some(found);
            }
        }
        if let Some(found) = self.probe_exact(spec) {
            return Some(found);
        }
        let suffix = format!("/{spec}");
        let mut matches: Vec<&String> = self.files.iter().filter(|f| f.as_str().ends_with(&suffix)).collect();
        matches.sort();
        matches.into_iter().next().cloned()
    }

    fn probe_exact(&self, candidate: &str) -> Option<String> {
        let norm = normalize_rel_path(candidate)?;
        if norm.is_empty() {
            return None;
        }
        if self.files.contains(&norm) {
            Some(norm)
        } else {
            None
        }
    }

    /// Rust module path resolution: `crate::a::b`, `self::x`, `super::y` or
    /// unprefixed module paths. Supports both `<mod>.rs` and `<mod>/mod.rs`
    /// module layouts, resolves from the enclosing crate root (`lib.rs` /
    /// `main.rs` when present), and falls back to the parent module file when
    /// the specifier ends in an imported item name (`crate::util::do_thing`).
    fn resolve_rust(&self, specifier: &str, from_file: &str) -> Option<String> {
        let spec = specifier
            .trim()
            .trim_end_matches('*')
            .trim_end_matches(':')
            .trim();
        if spec.is_empty() {
            return None;
        }
        let segs: Vec<&str> = spec
            .split("::")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if segs.is_empty() {
            return None;
        }

        let (root_dir, fixed_root) = self.rust_crate_root(from_file);
        let mut bases: Vec<String> = Vec::new();
        let mut rest: Vec<&str> = Vec::new();
        let mut local = false;
        match segs[0] {
            "crate" => {
                local = true;
                bases.push(root_dir);
                rest.extend_from_slice(&segs[1..]);
            }
            "self" => {
                local = true;
                bases.push(self.rust_module_dir(from_file));
                if !fixed_root {
                    let parent = parent_dir(from_file).to_string();
                    if !bases.contains(&parent) {
                        bases.push(parent);
                    }
                }
                rest.extend_from_slice(&segs[1..]);
            }
            "super" => {
                local = true;
                let mut base = self.rust_module_dir(from_file);
                let mut idx = 0;
                while idx < segs.len() && segs[idx] == "super" {
                    base = parent_dir(&base).to_string();
                    idx += 1;
                }
                bases.push(base);
                rest.extend_from_slice(&segs[idx..]);
            }
            _ => {
                bases.push(root_dir);
                let module_dir = self.rust_module_dir(from_file);
                if !bases.contains(&module_dir) {
                    bases.push(module_dir);
                }
                let parent = parent_dir(from_file).to_string();
                if !bases.contains(&parent) {
                    bases.push(parent);
                }
                rest.extend_from_slice(&segs);
            }
        }

        for base in &bases {
            for drop in 0..=rest.len() {
                if drop == rest.len() {
                    // Only explicit local paths may fall back to the crate/module
                    // root file; external crate paths like `serde::Serialize` must
                    // never resolve to `lib.rs`.
                    if !local {
                        break;
                    }
                    if let Some(found) = self.probe_rust_root(base) {
                        return Some(found);
                    }
                    break;
                }
                let end = rest.len() - drop;
                let joined = rest[..end].join("/");
                if let Some(found) = self.probe_rust_module(base, &joined) {
                    return Some(found);
                }
            }
        }
        None
    }

    /// Directory that holds child modules of the module defined by `file`.
    fn rust_module_dir(&self, file: &str) -> String {
        let dir = parent_dir(file);
        let name = file.rsplit('/').next().unwrap_or(file);
        if matches!(name, "lib.rs" | "main.rs" | "mod.rs") {
            dir.to_string()
        } else if let Some(stem) = name.strip_suffix(".rs") {
            if dir.is_empty() {
                stem.to_string()
            } else {
                format!("{dir}/{stem}")
            }
        } else {
            dir.to_string()
        }
    }

    /// Crate root directory for `from_file` (nearest ancestor with `lib.rs` or
    /// `main.rs`), plus whether such a fixed root was found. When none exists
    /// the file's own directory is used as a best effort.
    fn rust_crate_root(&self, from_file: &str) -> (String, bool) {
        let start = parent_dir(from_file).to_string();
        let mut dir = start.clone();
        loop {
            if self.rust_has_root_file(&dir) {
                return (dir, true);
            }
            if dir.is_empty() {
                break;
            }
            dir = parent_dir(&dir).to_string();
        }
        (start, false)
    }

    fn rust_has_root_file(&self, dir: &str) -> bool {
        ["lib.rs", "main.rs"]
            .iter()
            .any(|name| self.files.contains(&join_rel(dir, name)))
    }

    fn probe_rust_root(&self, base: &str) -> Option<String> {
        if let Some(name) = ["lib.rs", "main.rs", "mod.rs"]
            .iter()
            .map(|name| join_rel(base, name))
            .find(|candidate| self.files.contains(candidate))
        {
            return Some(name);
        }
        // `super::item` resolves to the parent module's own file, e.g. base
        // `src/greet` corresponds to `src/greet.rs`.
        if !base.is_empty() {
            let sibling = format!("{base}.rs");
            if self.files.contains(&sibling) {
                return Some(sibling);
            }
        }
        None
    }

    fn probe_rust_module(&self, base: &str, path: &str) -> Option<String> {
        let file = format!("{path}.rs");
        let mod_file = format!("{path}/mod.rs");
        [file, mod_file]
            .into_iter()
            .map(|rel| join_rel(base, &rel))
            .find(|candidate| self.files.contains(candidate))
    }
}

fn parent_dir(file: &str) -> &str {
    match file.rsplit_once('/') {
        Some((dir, _)) => dir,
        None => "",
    }
}

fn join_rel(base: &str, rel: &str) -> String {
    let base = base.trim_matches('/');
    if base.is_empty() || base == "." {
        rel.to_string()
    } else {
        format!("{base}/{rel}")
    }
}

/// Normalize a slash-separated relative path, resolving `.` and `..`.
/// Returns `None` when the path escapes above the root.
pub fn normalize_rel_path(path: &str) -> Option<String> {
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    Some(parts.join("/"))
}

fn strip_known_ext(norm: &str) -> Option<&str> {
    for ext in &[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"] {
        if let Some(stem) = norm.strip_suffix(ext) {
            // Do not strip `.d.ts` down to `.d`; those files are not indexed anyway.
            return Some(stem);
        }
    }
    None
}

fn expand_candidates(norm: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push = |s: String, out: &mut Vec<String>| {
        if seen.insert(s.clone()) {
            out.push(s);
        }
    };
    // 1. Exact file match.
    push(norm.to_string(), &mut out);
    // 2. TypeScript ESM style: `./x.js` / `./x.mjs` referring to `./x.ts` sources.
    if let Some(stem) = strip_known_ext(norm) {
        for ext in MODULE_EXTS {
            push(format!("{stem}{ext}"), &mut out);
        }
    }
    // 3. Extension probing.
    for ext in MODULE_EXTS {
        push(format!("{norm}{ext}"), &mut out);
    }
    // 4. Directory index files.
    for ext in MODULE_EXTS {
        push(format!("{norm}/index{ext}"), &mut out);
    }
    out
}

/// Best-effort `module` path from `go.mod` inside a workspace directory.
fn load_go_module_at(root: &Path, dir: &str) -> Option<String> {
    let path = join_rel(dir, "go.mod");
    let full = if path.is_empty() {
        root.join("go.mod")
    } else {
        root.join(&path)
    };
    let text = std::fs::read_to_string(full).ok()?;
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("module") {
            if !rest.starts_with(char::is_whitespace) {
                continue;
            }
            let module = rest.trim().trim_matches('"');
            if !module.is_empty() {
                return Some(module.to_string());
            }
        }
    }
    None
}

fn pattern_order(a: &str, b: &str) -> std::cmp::Ordering {
    let a_star = a.contains('*');
    let b_star = b.contains('*');
    // Exact patterns first, then longer literal prefixes, then alphabetical.
    a_star
        .cmp(&b_star)
        .then_with(|| {
            let a_prefix = a.find('*').unwrap_or(a.len());
            let b_prefix = b.find('*').unwrap_or(b.len());
            b_prefix.cmp(&a_prefix)
        })
        .then_with(|| a.cmp(b))
}

fn match_pattern(pattern: &str, spec: &str) -> Option<String> {
    match pattern.find('*') {
        None => {
            if pattern == spec {
                Some(String::new())
            } else {
                None
            }
        }
        Some(idx) => {
            let prefix = &pattern[..idx];
            let suffix = &pattern[idx + 1..];
            if spec.len() < prefix.len() + suffix.len() {
                return None;
            }
            if spec.starts_with(prefix) && spec.ends_with(suffix) {
                let middle = &spec[prefix.len()..spec.len() - suffix.len()];
                Some(middle.to_string())
            } else {
                None
            }
        }
    }
}

/// Load `compilerOptions.baseUrl` / `compilerOptions.paths` from a `tsconfig.json`
/// or `jsconfig.json` inside `dir` (project-relative; empty = project root).
/// JSON comments and trailing commas are tolerated.
fn load_tsconfig(root: &Path, dir: &str) -> Option<TsConfig> {
    for name in ["tsconfig.json", "jsconfig.json"] {
        let path = join_rel(dir, name);
        let path = if path.is_empty() {
            root.join(name)
        } else {
            root.join(&path)
        };
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let cleaned = strip_jsonc(&text);
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&cleaned) else {
            continue;
        };
        let Some(co) = value.get("compilerOptions") else {
            return Some(TsConfig {
                base_dir: dir.to_string(),
                has_base_url: false,
                paths: Vec::new(),
            });
        };
        let base_raw = co.get("baseUrl").and_then(|v| v.as_str());
        let has_base_url = base_raw.is_some();
        let base_dir = match base_raw.and_then(normalize_rel_path) {
            Some(base) => join_rel(dir, &base),
            None => dir.to_string(),
        };
        let mut paths: Vec<(String, Vec<String>)> = Vec::new();
        if let Some(obj) = co.get("paths").and_then(|v| v.as_object()) {
            for (pattern, targets) in obj {
                let list: Vec<String> = targets
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|t| t.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                if !list.is_empty() {
                    paths.push((pattern.clone(), list));
                }
            }
        }
        paths.sort_by(|a, b| pattern_order(&a.0, &b.0));
        return Some(TsConfig {
            base_dir,
            has_base_url,
            paths,
        });
    }
    None
}

/// Strip `//` / `/* */` comments and trailing commas from JSON-ish config text.
fn strip_jsonc(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut no_comments = String::with_capacity(input.len());
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;
    while i < chars.len() {
        let c = chars[i];
        if in_string {
            no_comments.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if c == '"' {
            in_string = true;
            no_comments.push(c);
            i += 1;
            continue;
        }
        if c == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
            continue;
        }
        no_comments.push(c);
        i += 1;
    }

    // Remove trailing commas before `}` or `]`.
    let chars: Vec<char> = no_comments.chars().collect();
    let mut out = String::with_capacity(no_comments.len());
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;
    while i < chars.len() {
        let c = chars[i];
        if in_string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if c == '"' {
            in_string = true;
            out.push(c);
            i += 1;
            continue;
        }
        if c == ',' {
            let mut k = i + 1;
            while k < chars.len() && chars[k].is_whitespace() {
                k += 1;
            }
            if k < chars.len() && (chars[k] == '}' || chars[k] == ']') {
                i += 1;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

// ---------------------------------------------------------------------------
// Symbol resolution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Sym {
    id: String,
    kind: String,
    name: String,
    qname: String,
    file_path: String,
    is_exported: bool,
}

#[derive(Debug, Clone)]
struct BindingRow {
    module_specifier: String,
    local_name: String,
    imported_name: String,
    kind: String,
}

#[derive(Debug, Clone)]
struct PendingRef {
    id: i64,
    from_node_id: String,
    reference_name: String,
    reference_kind: String,
    line: u32,
    col: u32,
    file_path: String,
    is_member: bool,
    receiver: Option<String>,
    enclosing_class: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    Call,
    Instantiate,
    Type,
}

fn mode_kinds(mode: Mode) -> &'static [&'static str] {
    match mode {
        Mode::Call => CALLABLE_KINDS,
        Mode::Instantiate => INSTANTIATE_KINDS,
        Mode::Type => TYPE_KINDS,
    }
}

fn pick_first_kind<'a>(syms: &'a [Sym], allowed: &[&str]) -> Option<&'a Sym> {
    syms.iter().find(|s| allowed.contains(&s.kind.as_str()))
}

fn is_simple_ident(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .enumerate()
            .all(|(i, c)| c.is_ascii_alphanumeric() || c == '_' || c == '$' || (i == 0 && c == '#'))
}

enum Recv {
    Found(String, f64),
    SelfRef,
    NoMatch,
}

struct ResolveCtx {
    imports: HashMap<String, Vec<String>>,
    by_id: HashMap<String, Sym>,
    top_by_file_name: HashMap<(String, String), Vec<Sym>>,
    any_by_file_name: HashMap<(String, String), Vec<Sym>>,
    top_by_file_qname: HashMap<(String, String), Vec<Sym>>,
    methods_by_file_name: HashMap<(String, String), Vec<Sym>>,
    top_global_by_name: HashMap<String, Vec<Sym>>,
    any_global_by_name: HashMap<String, Vec<Sym>>,
    export_aliases: HashMap<(String, String), Vec<String>>,
    bindings_by_file: HashMap<String, Vec<BindingRow>>,
    binding_targets: HashMap<(String, String), Option<String>>,
}

impl ResolveCtx {
    fn new(conn: &Connection, resolver: ImportResolver) -> Result<Self> {
        // Imports adjacency: source file path -> sorted target file paths.
        let mut imports: HashMap<String, BTreeSet<String>> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT s.file_path, t.file_path FROM edges e
                 JOIN nodes s ON s.id = e.source
                 JOIN nodes t ON t.id = e.target
                 WHERE e.kind = 'imports'
                 ORDER BY s.file_path, t.file_path",
            )?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
            for row in rows {
                let (s, t) = row?;
                imports.entry(s).or_default().insert(t);
            }
        }
        let imports: HashMap<String, Vec<String>> = imports
            .into_iter()
            .map(|(k, v)| (k, v.into_iter().collect()))
            .collect();

        // All non-file symbols, ordered deterministically.
        let mut syms: Vec<Sym> = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT id, kind, name, qualified_name, file_path, is_exported
                 FROM nodes WHERE kind != 'file'
                 ORDER BY file_path, qualified_name, id",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(Sym {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    name: row.get(2)?,
                    qname: row.get(3)?,
                    file_path: row.get(4)?,
                    is_exported: row.get::<_, i64>(5)? != 0,
                })
            })?;
            for row in rows {
                syms.push(row?);
            }
        }

        let mut by_id = HashMap::new();
        let mut top_by_file_name: HashMap<(String, String), Vec<Sym>> = HashMap::new();
        let mut any_by_file_name: HashMap<(String, String), Vec<Sym>> = HashMap::new();
        let mut top_by_file_qname: HashMap<(String, String), Vec<Sym>> = HashMap::new();
        let mut methods_by_file_name: HashMap<(String, String), Vec<Sym>> = HashMap::new();
        let mut top_global_by_name: HashMap<String, Vec<Sym>> = HashMap::new();
        let mut any_global_by_name: HashMap<String, Vec<Sym>> = HashMap::new();

        for sym in &syms {
            by_id.insert(sym.id.clone(), sym.clone());
            any_by_file_name
                .entry((sym.file_path.clone(), sym.name.clone()))
                .or_default()
                .push(sym.clone());
            any_global_by_name
                .entry(sym.name.clone())
                .or_default()
                .push(sym.clone());
            top_by_file_qname
                .entry((sym.file_path.clone(), sym.qname.clone()))
                .or_default()
                .push(sym.clone());
            if sym.qname == sym.name {
                top_by_file_name
                    .entry((sym.file_path.clone(), sym.name.clone()))
                    .or_default()
                    .push(sym.clone());
                top_global_by_name
                    .entry(sym.name.clone())
                    .or_default()
                    .push(sym.clone());
            }
            if sym.kind == "method" {
                methods_by_file_name
                    .entry((sym.file_path.clone(), sym.name.clone()))
                    .or_default()
                    .push(sym.clone());
            }
        }

        // Export aliases.
        let mut export_aliases: HashMap<(String, String), Vec<String>> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT file_path, exported_name, local_name FROM export_aliases
                 ORDER BY file_path, exported_name, local_name",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?;
            for row in rows {
                let (file, exported, local) = row?;
                export_aliases.entry((file, exported)).or_default().push(local);
            }
        }

        // Import / re-export bindings and their resolved module targets.
        let mut bindings_by_file: HashMap<String, Vec<BindingRow>> = HashMap::new();
        let mut binding_targets: HashMap<(String, String), Option<String>> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT b.file_path, b.module_specifier, b.local_name, b.imported_name, b.kind,
                        COALESCE(f.language, '')
                 FROM import_bindings b LEFT JOIN files f ON f.path = b.file_path
                 ORDER BY b.file_path, b.id",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    BindingRow {
                        module_specifier: row.get(1)?,
                        local_name: row.get(2)?,
                        imported_name: row.get(3)?,
                        kind: row.get(4)?,
                    },
                    row.get::<_, String>(5)?,
                ))
            })?;
            for row in rows {
                let (file, b, lang) = row?;
                let key = (file.clone(), b.module_specifier.clone());
                if let std::collections::hash_map::Entry::Vacant(e) = binding_targets.entry(key) {
                    let resolved = resolver.resolve_for_language(&b.module_specifier, &file, &lang);
                    e.insert(resolved);
                }
                bindings_by_file.entry(file).or_default().push(b);
            }
        }

        Ok(Self {
            imports,
            by_id,
            top_by_file_name,
            any_by_file_name,
            top_by_file_qname,
            methods_by_file_name,
            top_global_by_name,
            any_global_by_name,
            export_aliases,
            bindings_by_file,
            binding_targets,
        })
    }

    fn non_self(sym: &Sym, from: &str, confidence: f64) -> Option<(String, f64)> {
        if sym.id == from {
            None
        } else {
            Some((sym.id.clone(), confidence))
        }
    }

    fn binding_target(&self, file: &str, specifier: &str) -> Option<&str> {
        self.binding_targets
            .get(&(file.to_string(), specifier.to_string()))
            .and_then(|v| v.as_deref())
    }

    fn same_file_top(&self, file: &str, name: &str, mode: Mode) -> Option<Sym> {
        let syms = self.top_by_file_name.get(&(file.to_string(), name.to_string()))?;
        pick_first_kind(syms, mode_kinds(mode)).cloned()
    }

    /// Resolve a symbol exported by `file` under `exported` (following aliases,
    /// default exports, re-exports and barrel files).
    fn resolve_export(&self, file: &str, exported: &str, depth: usize) -> Option<Sym> {
        if depth > 5 {
            return None;
        }
        // 1. Export aliases: `export { local as exported }`, `export default local`.
        if let Some(locals) = self.export_aliases.get(&(file.to_string(), exported.to_string())) {
            for local in locals {
                if let Some(syms) = self.top_by_file_qname.get(&(file.to_string(), local.clone())) {
                    if let Some(sym) = syms.first() {
                        return Some(sym.clone());
                    }
                }
                // Re-exporting an imported binding: `import { a } from './x'; export { a }`.
                if let Some(bindings) = self.bindings_by_file.get(file) {
                    for b in bindings {
                        if b.local_name == *local && matches!(b.kind.as_str(), "named" | "default") {
                            if let Some(sym) = self.resolve_binding_symbol(file, b, depth + 1) {
                                return Some(sym);
                            }
                        }
                    }
                }
            }
        }
        // 2. Direct exported top-level declaration.
        if let Some(syms) = self.top_by_file_name.get(&(file.to_string(), exported.to_string())) {
            if let Some(sym) = syms.iter().find(|s| s.is_exported) {
                return Some(sym.clone());
            }
        }
        // 3. Named re-exports: `export { x as y } from './m'`.
        if let Some(bindings) = self.bindings_by_file.get(file) {
            for b in bindings {
                if b.kind == "reexport" && b.local_name == exported {
                    if let Some(target) = self.binding_target(file, &b.module_specifier) {
                        if let Some(sym) = self.resolve_export(target, &b.imported_name, depth + 1) {
                            return Some(sym);
                        }
                    }
                }
            }
            // 4. Star re-exports: `export * from './m'`.
            let mut stars: Vec<&BindingRow> = bindings.iter().filter(|b| b.kind == "reexport_all").collect();
            stars.sort_by(|a, b| a.module_specifier.cmp(&b.module_specifier));
            for b in stars {
                if let Some(target) = self.binding_target(file, &b.module_specifier) {
                    if let Some(sym) = self.resolve_export(target, exported, depth + 1) {
                        return Some(sym);
                    }
                }
            }
        }
        None
    }

    fn resolve_binding_symbol(&self, file: &str, binding: &BindingRow, depth: usize) -> Option<Sym> {
        match binding.kind.as_str() {
            "named" | "default" => {
                let target = self.binding_target(file, &binding.module_specifier)?;
                self.resolve_export(target, &binding.imported_name, depth)
            }
            "reexport" => {
                let target = self.binding_target(file, &binding.module_specifier)?;
                self.resolve_export(target, &binding.imported_name, depth)
            }
            _ => None,
        }
    }

    fn explicit_binding_symbols(&self, file: &str, name: &str) -> Vec<Sym> {
        let mut out = Vec::new();
        let Some(bindings) = self.bindings_by_file.get(file) else {
            return out;
        };
        for b in bindings {
            if b.local_name == name && matches!(b.kind.as_str(), "named" | "default") {
                if let Some(sym) = self.resolve_binding_symbol(file, b, 0) {
                    if !out.iter().any(|s: &Sym| s.id == sym.id) {
                        out.push(sym);
                    }
                }
            }
        }
        out
    }

    fn imported_files(&self, file: &str) -> &[String] {
        self.imports.get(file).map(|v| v.as_slice()).unwrap_or(&[])
    }

    /// Plain (non-member) name resolution: same-file -> imported -> unique global.
    fn resolve_plain(&self, r: &PendingRef, mode: Mode) -> Option<(String, f64)> {
        let file = r.file_path.as_str();
        let name = r.reference_name.as_str();
        let from = r.from_node_id.as_str();
        let allowed = mode_kinds(mode);

        // 1. Same-file top-level symbol.
        if let Some(sym) = self.same_file_top(file, name, mode) {
            return Self::non_self(&sym, from, 0.9);
        }

        // 2. Other same-file symbols (class methods, namespace children, ...).
        if let Some(syms) = self.any_by_file_name.get(&(file.to_string(), name.to_string())) {
            let candidates: Vec<&Sym> = syms
                .iter()
                .filter(|s| allowed.contains(&s.kind.as_str()))
                .collect();
            if mode == Mode::Call {
                // Calls: prefer the enclosing class's method (qualified match).
                if let Some(cls) = &r.enclosing_class {
                    let qname = format!("{cls}.{name}");
                    if let Some(sym) = candidates.iter().find(|s| s.qname == qname) {
                        return Self::non_self(sym, from, 0.9);
                    }
                }
                // Only accept an unambiguous same-file callable.
                if candidates.len() == 1 {
                    return Self::non_self(candidates[0], from, 0.9);
                }
            } else if let Some(sym) = candidates.first() {
                return Self::non_self(sym, from, 0.9);
            }
        }

        // 3. Explicit import bindings in this file.
        let bound = self.explicit_binding_symbols(file, name);
        if !bound.is_empty() {
            let sym = &bound[0];
            if mode == Mode::Instantiate && !allowed.contains(&sym.kind.as_str()) {
                // fall through to imported exports (e.g. binding to a non-class)
            } else {
                return Self::non_self(sym, from, 0.9);
            }
        }

        // 4. Symbol exported by an imported file.
        let mut candidates: Vec<Sym> = Vec::new();
        for target in self.imported_files(file) {
            if let Some(sym) = self.resolve_export(target, name, 0) {
                if allowed.contains(&sym.kind.as_str()) && !candidates.iter().any(|s| s.id == sym.id) {
                    candidates.push(sym);
                }
            }
        }
        if candidates.len() == 1 {
            return Self::non_self(&candidates[0], from, 0.9);
        }
        if candidates.len() > 1 {
            return None; // ambiguous across imported files
        }

        // 5. Unique global symbol by name.
        if let Some(syms) = self.top_global_by_name.get(name) {
            let mut distinct: Vec<&Sym> = Vec::new();
            for s in syms.iter().filter(|s| allowed.contains(&s.kind.as_str())) {
                if !distinct.iter().any(|d| d.id == s.id) {
                    distinct.push(s);
                }
            }
            if distinct.len() == 1 {
                return Self::non_self(distinct[0], from, 0.6);
            }
        }
        None
    }

    fn pick_method_in_file(&self, file: &str, name: &str) -> Option<Sym> {
        let methods = self.methods_by_file_name.get(&(file.to_string(), name.to_string()))?;
        // Prefer methods belonging to an exported class.
        let class_of = |m: &Sym| -> String {
            m.qname.rsplit_once('.').map(|(c, _)| c.to_string()).unwrap_or_default()
        };
        let is_exported_class = |m: &Sym| -> bool {
            let cls = class_of(m);
            let last = cls.rsplit('.').next().unwrap_or("").to_string();
            self.top_by_file_name
                .get(&(file.to_string(), last))
                .map(|v| v.iter().any(|s| s.kind == "class" && s.is_exported))
                .unwrap_or(false)
        };
        methods
            .iter()
            .find(|m| is_exported_class(m))
            .or_else(|| methods.first())
            .cloned()
    }

    fn resolve_imported_receiver(
        &self,
        file: &str,
        receiver: &str,
        member: &str,
        from: &str,
        instantiate: bool,
    ) -> Recv {
        let Some(bindings) = self.bindings_by_file.get(file) else {
            return Recv::NoMatch;
        };
        let matching: Vec<&BindingRow> = bindings
            .iter()
            .filter(|b| {
                b.local_name == receiver && matches!(b.kind.as_str(), "namespace" | "named" | "default")
            })
            .collect();
        if matching.is_empty() {
            return Recv::NoMatch;
        }
        for b in matching {
            let Some(target) = self.binding_target(file, &b.module_specifier) else {
                continue;
            };
            if b.kind == "namespace" {
                if let Some(sym) = self.resolve_export(target, member, 0) {
                    if !instantiate || INSTANTIATE_KINDS.contains(&sym.kind.as_str()) {
                        return if sym.id == from {
                            Recv::SelfRef
                        } else {
                            Recv::Found(sym.id, 0.9)
                        };
                    }
                }
                continue;
            }
            if !instantiate {
                if let Some(sym) = self.pick_method_in_file(target, member) {
                    return if sym.id == from {
                        Recv::SelfRef
                    } else {
                        Recv::Found(sym.id, 0.9)
                    };
                }
            }
            if let Some(sym) = self.resolve_export(target, member, 0) {
                let kind_ok = if instantiate {
                    INSTANTIATE_KINDS.contains(&sym.kind.as_str())
                } else {
                    CALLABLE_KINDS.contains(&sym.kind.as_str())
                };
                if kind_ok {
                    return if sym.id == from {
                        Recv::SelfRef
                    } else {
                        Recv::Found(sym.id, 0.9)
                    };
                }
            }
        }
        Recv::NoMatch
    }

    /// Member call resolution (`obj.foo()`).
    fn resolve_member(&self, r: &PendingRef) -> Option<(String, f64)> {
        let file = r.file_path.as_str();
        let name = r.reference_name.as_str();
        let from = r.from_node_id.as_str();
        let receiver = r.receiver.as_deref().unwrap_or("");
        let simple = is_simple_ident(receiver);

        // 1. `this.foo()` (JS/TS) or `self.foo()` / `Self::foo()` (Rust) inside a
        // class/impl: the enclosing class's method wins.
        if receiver == "this" || receiver == "self" || receiver == "Self" {
            if let Some(cls) = &r.enclosing_class {
                let qname = format!("{cls}.{name}");
                if let Some(syms) = self.top_by_file_qname.get(&(file.to_string(), qname)) {
                    if let Some(sym) = syms.first() {
                        return Self::non_self(sym, from, 0.9);
                    }
                }
            }
        }

        // 2. Receiver is an imported binding (namespace / default / named import).
        if simple && receiver != "this" && receiver != "super" {
            match self.resolve_imported_receiver(file, receiver, name, from, false) {
                Recv::Found(id, c) => return Some((id, c)),
                Recv::SelfRef => return None,
                Recv::NoMatch => {}
            }
        }

        // 3. Same-file qualified symbol (`ClassName.method()`, `NS.fn()`).
        if simple {
            let qname = format!("{receiver}.{name}");
            if let Some(syms) = self.top_by_file_qname.get(&(file.to_string(), qname)) {
                if let Some(sym) = syms.first() {
                    return Self::non_self(sym, from, 0.9);
                }
            }
        }

        // 4. Same-file class methods.
        if let Some(methods) = self.methods_by_file_name.get(&(file.to_string(), name.to_string())) {
            if let Some(cls) = &r.enclosing_class {
                let qname = format!("{cls}.{name}");
                if let Some(sym) = methods.iter().find(|m| m.qname == qname) {
                    return Self::non_self(sym, from, 0.9);
                }
            }
            if methods.len() == 1 {
                return Self::non_self(&methods[0], from, 0.9);
            }
            // Ambiguous in-file methods: fall through to imported / global.
        }

        // 5. Imported class methods.
        let mut candidates: Vec<Sym> = Vec::new();
        for target in self.imported_files(file) {
            if let Some(sym) = self.pick_method_in_file(target, name) {
                if !candidates.iter().any(|s| s.id == sym.id) {
                    candidates.push(sym);
                }
            }
        }
        if candidates.len() == 1 {
            return Self::non_self(&candidates[0], from, 0.9);
        }
        if candidates.len() > 1 && simple {
            let qname = format!("{receiver}.{name}");
            if let Some(sym) = candidates.iter().find(|s| s.qname == qname) {
                return Self::non_self(sym, from, 0.9);
            }
        }

        // 6. Unique global method by name.
        if let Some(syms) = self.any_global_by_name.get(name) {
            let mut distinct: Vec<&Sym> = Vec::new();
            for s in syms.iter().filter(|s| s.kind == "method") {
                if !distinct.iter().any(|d| d.id == s.id) {
                    distinct.push(s);
                }
            }
            if distinct.len() == 1 {
                return Self::non_self(distinct[0], from, 0.6);
            }
            if distinct.len() > 1 {
                return None;
            }
        }

        // 7. Unique global symbol by name (e.g. callback passed as a prop).
        if let Some(syms) = self.top_global_by_name.get(name) {
            let mut distinct: Vec<&Sym> = Vec::new();
            for s in syms.iter().filter(|s| CALLABLE_KINDS.contains(&s.kind.as_str())) {
                if !distinct.iter().any(|d| d.id == s.id) {
                    distinct.push(s);
                }
            }
            if distinct.len() == 1 {
                return Self::non_self(distinct[0], from, 0.6);
            }
        }
        None
    }

    /// Member instantiation (`new ns.Foo()`).
    fn resolve_member_instantiate(&self, r: &PendingRef) -> Option<(String, f64)> {
        let file = r.file_path.as_str();
        let name = r.reference_name.as_str();
        let from = r.from_node_id.as_str();
        let receiver = r.receiver.as_deref().unwrap_or("");
        let simple = is_simple_ident(receiver);

        if simple && receiver != "this" && receiver != "super" {
            match self.resolve_imported_receiver(file, receiver, name, from, true) {
                Recv::Found(id, c) => return Some((id, c)),
                Recv::SelfRef => return None,
                Recv::NoMatch => {}
            }
            let qname = format!("{receiver}.{name}");
            if let Some(syms) = self.top_by_file_qname.get(&(file.to_string(), qname)) {
                if let Some(sym) = pick_first_kind(syms, INSTANTIATE_KINDS) {
                    return Self::non_self(sym, from, 0.9);
                }
            }
        }
        if let Some(sym) = self.same_file_top(file, name, Mode::Instantiate) {
            return Self::non_self(&sym, from, 0.9);
        }
        let mut candidates: Vec<Sym> = Vec::new();
        for target in self.imported_files(file) {
            if let Some(sym) = self.resolve_export(target, name, 0) {
                if INSTANTIATE_KINDS.contains(&sym.kind.as_str())
                    && !candidates.iter().any(|s| s.id == sym.id)
                {
                    candidates.push(sym);
                }
            }
        }
        if candidates.len() == 1 {
            return Self::non_self(&candidates[0], from, 0.9);
        }
        if candidates.len() > 1 {
            return None;
        }
        if let Some(syms) = self.top_global_by_name.get(name) {
            // Prefer classes over plain functions.
            let classes: Vec<&Sym> = syms.iter().filter(|s| s.kind == "class").collect();
            if classes.len() == 1 {
                return Self::non_self(classes[0], from, 0.6);
            }
            let funcs: Vec<&Sym> = syms.iter().filter(|s| s.kind == "function").collect();
            if classes.is_empty() && funcs.len() == 1 {
                return Self::non_self(funcs[0], from, 0.6);
            }
        }
        None
    }

    fn resolve_ref(&self, r: &PendingRef) -> Option<(String, f64)> {
        match r.reference_kind.as_str() {
            "calls" => {
                if r.is_member {
                    self.resolve_member(r)
                } else {
                    self.resolve_plain(r, Mode::Call)
                }
            }
            "instantiates" => {
                if r.is_member {
                    self.resolve_member_instantiate(r)
                } else {
                    self.resolve_plain(r, Mode::Instantiate)
                }
            }
            "extends" | "implements" | "references" => self.resolve_plain(r, Mode::Type),
            _ => None,
        }
    }
}

fn load_pending_refs(conn: &Connection, only_kind: Option<&str>) -> Result<Vec<PendingRef>> {
    let sql = match only_kind {
        Some(_) => {
            "SELECT r.id, r.from_node_id, r.reference_name, r.reference_kind, r.line, r.col, r.file_path,
                    COALESCE(m.is_member, 0), m.receiver, m.enclosing_class
             FROM unresolved_refs r LEFT JOIN ref_meta m ON m.ref_id = r.id
             WHERE r.status = 'pending' AND r.reference_kind = ?1
             ORDER BY r.id"
        }
        None => {
            "SELECT r.id, r.from_node_id, r.reference_name, r.reference_kind, r.line, r.col, r.file_path,
                    COALESCE(m.is_member, 0), m.receiver, m.enclosing_class
             FROM unresolved_refs r LEFT JOIN ref_meta m ON m.ref_id = r.id
             WHERE r.status = 'pending' AND r.reference_kind != 'imports'
             ORDER BY r.id"
        }
    };
    let mut stmt = conn.prepare(sql)?;
    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<PendingRef> {
        Ok(PendingRef {
            id: row.get(0)?,
            from_node_id: row.get(1)?,
            reference_name: row.get(2)?,
            reference_kind: row.get(3)?,
            line: row.get::<_, i64>(4)? as u32,
            col: row.get::<_, i64>(5)? as u32,
            file_path: row.get(6)?,
            is_member: row.get::<_, i64>(7)? != 0,
            receiver: row.get(8)?,
            enclosing_class: row.get(9)?,
        })
    };
    let refs: Vec<PendingRef> = match only_kind {
        Some(kind) => stmt
            .query_map(params![kind], map_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?,
        None => stmt.query_map([], map_row)?.collect::<rusqlite::Result<Vec<_>>>()?,
    };
    Ok(refs)
}

fn delete_ref(conn: &Connection, id: i64) -> Result<()> {
    conn.execute("DELETE FROM unresolved_refs WHERE id = ?1", params![id])?;
    conn.execute("DELETE FROM ref_meta WHERE ref_id = ?1", params![id])?;
    Ok(())
}

fn mark_failed(conn: &Connection, id: i64) -> Result<()> {
    conn.execute(
        "UPDATE unresolved_refs SET status = 'failed' WHERE id = ?1",
        params![id],
    )?;
    Ok(())
}

/// Resolve every pending reference in the database. Returns resolution counters.
pub fn resolve_all(conn: &Connection, root: &Path) -> Result<ResolveStats> {
    let mut files: HashSet<String> = HashSet::new();
    let mut file_nodes: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT id, file_path FROM nodes WHERE kind = 'file' ORDER BY file_path")?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        for row in rows {
            let (id, path) = row?;
            files.insert(path.clone());
            file_nodes.insert(path, id);
        }
    }
    let resolver = ImportResolver::new(files, root);
    let mut stats = ResolveStats::default();

    let mut file_lang: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT path, language FROM files ORDER BY path")?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        for row in rows {
            let (path, lang) = row?;
            file_lang.insert(path, lang);
        }
    }

    // ---- Pass 1: imports --------------------------------------------------
    let import_refs = load_pending_refs(conn, Some("imports"))?;
    for r in import_refs {
        let source_file = r.file_path.clone();
        let from_id = file_nodes
            .get(&source_file)
            .cloned()
            .unwrap_or_else(|| r.from_node_id.clone());
        let lang = file_lang.get(&source_file).map(|s| s.as_str()).unwrap_or("");
        let target_path = resolver.resolve_for_language(&r.reference_name, &source_file, lang);
        let mut resolved = false;
        if let Some(target_path) = target_path {
            if let Some(target_id) = file_nodes.get(&target_path) {
                if *target_id != from_id {
                    store::insert_edge(
                        conn,
                        &from_id,
                        target_id,
                        "imports",
                        Some(r.line),
                        Some(r.col),
                        1.0,
                        "tree-sitter",
                        None,
                    )
                    .with_context(|| format!("failed to insert imports edge {} -> {}", source_file, target_path))?;
                }
                resolved = true;
            }
        }
        if resolved {
            delete_ref(conn, r.id)?;
            stats.imports_resolved += 1;
        } else {
            mark_failed(conn, r.id)?;
            stats.imports_failed += 1;
        }
    }

    // ---- Pass 2: symbols --------------------------------------------------
    let ctx = ResolveCtx::new(conn, resolver)?;
    let pending = load_pending_refs(conn, None)?;
    for r in pending {
        match ctx.resolve_ref(&r) {
            Some((target_id, confidence))
                if target_id != r.from_node_id && ctx.by_id.contains_key(&target_id) =>
            {
                store::insert_edge(
                    conn,
                    &r.from_node_id,
                    &target_id,
                    &r.reference_kind,
                    Some(r.line),
                    Some(r.col),
                    confidence,
                    "tree-sitter",
                    None,
                )?;
                delete_ref(conn, r.id)?;
                stats.refs_resolved += 1;
            }
            _ => {
                mark_failed(conn, r.id)?;
                stats.refs_failed += 1;
            }
        }
    }
    Ok(stats)
}
