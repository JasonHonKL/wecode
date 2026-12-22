//! Unit tests for wecode-core: fixture indexing, extraction, resolution and queries.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};

use crate::*;

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

pub(crate) fn write_file(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

pub(crate) const INDEX_TS: &str = r#"// Public entry point (barrel).
export { greetUser as hello, makeAdmin, formatStatus } from "./src/services/user-service";
export * from "./src/utils/format";
export { Account } from "./src/models/account";
export type { User, Role } from "./src/models/types";
"#;

pub(crate) const MAIN_TS: &str = r#"import { hello, Account, formatName } from "../index";

export function runMain(name: string): string {
  const account = new Account(name);
  const msg = hello(name);
  return `${formatName(account.name)}: ${msg}`;
}
"#;

pub(crate) const TYPES_TS: &str = r#"/** Shape of a user account. */
export interface User {
  id: string;
  name: string;
  getDisplayName(): string;
}

export type Role = "admin" | "member";

export enum Status {
  Active = "active",
  Inactive = "inactive",
}

export const DEFAULT_ROLE: Role = "member";
"#;

pub(crate) const ACCOUNT_TS: &str = r#"import { User, Role, Status } from "./types";
import { formatName, label } from "../utils/format";

export interface Named {
  name: string;
}

export abstract class BaseEntity implements Named {
  name: string = "";
  abstract describe(): string;
}

/** A user in the system. */
export class Account extends BaseEntity implements User {
  id: string = "";
  name: string;
  role: Role = "member";
  private status: Status = Status.Active;

  constructor(name: string) {
    super();
    this.name = name;
  }

  describe(): string {
    return label(this.name);
  }

  getDisplayName(): string {
    return formatName(this.name);
  }

  activate(): void {
    this.status = Status.Active;
    notify(this);
  }
}
"#;

pub(crate) const FORMAT_TS: &str = r#"function log(...args: unknown[]): void {
  void args;
}

export function formatName(name: string): string {
  return name.trim().toUpperCase();
}

export const label = (value: string): string => `User: ${value}`;

export function notify(target: unknown): void {
  log("notify", target);
}

export function countdown(n: number): number {
  if (n <= 0) return 0;
  return countdown(n - 1);
}
"#;

pub(crate) const USER_SERVICE_TS: &str = r#"import { Account } from "../models/account";
import { Status, User } from "../models/types";
import { formatName, label } from "../utils/format";

function buildAccount(name: string): Account {
  const account = new Account(name);
  account.activate();
  return account;
}

export function greetUser(name: string): string {
  const account = buildAccount(name);
  return `${formatName(account.name)} (${label(account.role)})`;
}

export function makeAdmin(name: string): User {
  const a = new Account(name);
  a.activate();
  log("admin", name);
  return a;
}

export const formatStatus = (status: Status): string => `${status}`;

export default greetUser;
"#;

/// Build the deterministic fixture project used across tests.
pub(crate) fn fixture_project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write_file(root, ".gitignore", "ignored.ts\nsrc/generated.ts\n");
    write_file(root, "index.ts", INDEX_TS);
    write_file(root, "src/main.ts", MAIN_TS);
    write_file(root, "src/models/types.ts", TYPES_TS);
    write_file(root, "src/models/account.ts", ACCOUNT_TS);
    write_file(root, "src/utils/format.ts", FORMAT_TS);
    write_file(root, "src/services/user-service.ts", USER_SERVICE_TS);
    // Files that must be skipped:
    write_file(root, "src/legacy.d.ts", "export declare function legacy(): void;\n");
    write_file(root, "ignored.ts", "export const ignored = 1;\n");
    write_file(root, "src/generated.ts", "export const generated = 1;\n");
    write_file(root, "node_modules/pkg/index.ts", "export const pkg = 1;\n");
    write_file(root, "dist/bundle.ts", "export const dist = 1;\n");
    write_file(root, "build/out.ts", "export const buildOut = 1;\n");
    write_file(root, "target/gen.ts", "export const targetOut = 1;\n");
    write_file(root, ".next/page.ts", "export const nextOut = 1;\n");
    write_file(root, "coverage/cov.ts", "export const cov = 1;\n");
    write_file(root, ".codegraph/cg.ts", "export const cg = 1;\n");
    write_file(root, ".hidden/secret.ts", "export const secret = 1;\n");
    dir
}

struct Indexed {
    _project: tempfile::TempDir,
    _dbdir: tempfile::TempDir,
    db: std::path::PathBuf,
    summary: IndexSummary,
}

fn index_fixture_with_progress() -> (Indexed, Vec<IndexProgress>) {
    let project = fixture_project();
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("nested").join("graph.db");
    let events: std::sync::Mutex<Vec<IndexProgress>> = std::sync::Mutex::new(Vec::new());
    let summary = index_project(project.path(), &db, &|p| {
        events.lock().unwrap().push(p);
    })
    .unwrap();
    let events = events.into_inner().unwrap();
    (
        Indexed {
            _project: project,
            _dbdir: dbdir,
            db,
            summary,
        },
        events,
    )
}

fn index_fixture() -> Indexed {
    index_fixture_with_progress().0
}

fn conn(db: &Path) -> Connection {
    Connection::open(db).unwrap()
}

fn node_id_in_file(db: &Path, qualified_name: &str, kind: &str, file_path: &str) -> String {
    let c = conn(db);
    c.query_row(
        "SELECT id FROM nodes WHERE qualified_name = ?1 AND kind = ?2 AND file_path = ?3",
        params![qualified_name, kind, file_path],
        |r| r.get(0),
    )
    .unwrap_or_else(|e| panic!("node {qualified_name} ({kind}) in {file_path} not found: {e}"))
}

fn edge_conf(db: &Path, source: &str, target: &str, kind: &str) -> Option<f64> {
    let c = conn(db);
    c.query_row(
        "SELECT confidence FROM edges WHERE source = ?1 AND target = ?2 AND kind = ?3 LIMIT 1",
        params![source, target, kind],
        |r| r.get(0),
    )
    .optional()
    .unwrap()
}

fn sha256_of_text(s: &str) -> String {
    indexer::sha256_hex(s.as_bytes())
}

// ---------------------------------------------------------------------------
// Indexing, stats, progress
// ---------------------------------------------------------------------------

#[test]
fn fixture_indexing_stats_progress_and_metadata() {
    assert!(!has_index(Path::new("/nonexistent/wecode-test/graph.db")));

    let (idx, events) = index_fixture_with_progress();
    let db = idx.db.as_path();
    let root = idx._project.path();

    assert!(has_index(db));
    let summary = &idx.summary;
    assert_eq!(summary.files_indexed, 6, "errors: {:?}", summary.errors);
    assert_eq!(summary.files_skipped, 1, "legacy.d.ts should be skipped");
    assert!(summary.nodes > 30, "nodes = {}", summary.nodes);
    assert!(summary.edges > 50, "edges = {}", summary.edges);
    assert_eq!(summary.unresolved, 3, "toUpperCase, trim, self-recursive countdown");
    assert!(summary.errors.is_empty(), "errors: {:?}", summary.errors);

    // Progress phases in order: scanning -> extracting -> resolving -> done.
    let phases: Vec<&str> = events.iter().map(|e| e.phase.as_str()).collect();
    assert_eq!(phases.first(), Some(&"scanning"));
    assert_eq!(phases.last(), Some(&"done"));
    let pos = |phase: &str| phases.iter().position(|p| *p == phase).unwrap();
    assert!(pos("scanning") < pos("extracting"));
    assert!(pos("extracting") < pos("resolving"));
    assert!(pos("resolving") < pos("done"));
    let extracting: Vec<&IndexProgress> = events.iter().filter(|e| e.phase == "extracting").collect();
    assert!(extracting.iter().any(|e| e.total == 6 && e.current_file.is_some()));
    assert_eq!(extracting.iter().map(|e| e.total).max(), Some(6));
    let done = events.last().unwrap();
    assert_eq!(done.phase, "done");

    // Graph stats.
    let stats = get_stats(db).unwrap();
    assert_eq!(stats.files, 6);
    assert_eq!(stats.nodes, summary.nodes);
    assert_eq!(stats.edges, summary.edges);
    assert!(stats.db_size_bytes > 0);
    assert!(stats.last_indexed_at.unwrap_or(0) > 0);
    assert!(stats.nodes_by_kind.get("file").copied().unwrap_or(0) == 6);
    for kind in ["class", "interface", "enum", "type_alias", "function", "method", "property", "constant"] {
        assert!(stats.nodes_by_kind.get(kind).copied().unwrap_or(0) > 0, "missing node kind {kind}");
    }
    for kind in ["contains", "exports", "calls", "imports", "extends", "implements", "references", "instantiates"] {
        assert!(stats.edges_by_kind.get(kind).copied().unwrap_or(0) > 0, "missing edge kind {kind}");
    }

    // Metadata keys.
    let c = conn(db);
    let keys: BTreeMap<String, String> = {
        let mut stmt = c.prepare("SELECT key, value FROM meta ORDER BY key").unwrap();
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    };
    assert!(keys.contains_key("schema_version"));
    assert!(keys.contains_key("last_indexed_at"));
    assert!(keys.contains_key("extractor_version"));
    assert!(keys["schema_version"] == "1");
    assert!(keys["extractor_version"].starts_with("wecode-core"));

    // WAL mode enabled.
    let mode: String = c.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
    assert_eq!(mode.to_lowercase(), "wal");

    // Ids are deterministic 16-char hex strings.
    assert_eq!(node_id_in_file(db, "Account", "class", "src/models/account.ts").len(), 16);
    assert!(node_id_in_file(db, "Account", "class", "src/models/account.ts")
        .chars()
        .all(|ch| ch.is_ascii_hexdigit()));
    let _ = root;
}

#[test]
fn reindex_is_idempotent_and_resets_graph_tables() {
    let project = fixture_project();
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let first = index_project(project.path(), &db, &|_| {}).unwrap();
    let ids_before: Vec<String> = {
        let c = conn(&db);
        let mut stmt = c.prepare("SELECT id FROM nodes ORDER BY id").unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.map(|r| r.unwrap()).collect()
    };
    let second = index_project(project.path(), &db, &|_| {}).unwrap();
    assert_eq!(first.files_indexed, second.files_indexed);
    assert_eq!(first.nodes, second.nodes);
    assert_eq!(first.edges, second.edges);
    assert_eq!(first.unresolved, second.unresolved);
    let ids_after: Vec<String> = {
        let c = conn(&db);
        let mut stmt = c.prepare("SELECT id FROM nodes ORDER BY id").unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.map(|r| r.unwrap()).collect()
    };
    assert_eq!(ids_before, ids_after);
    // FTS table stays in sync after a rebuild (no duplicate rows).
    let fts_count: i64 = conn(&db)
        .query_row("SELECT COUNT(*) FROM nodes_fts WHERE nodes_fts MATCH 'Account'", [], |r| r.get(0))
        .unwrap();
    assert!(fts_count >= 1);

    // Non-graph tables created by other crates survive a rebuild.
    {
        let c = conn(&db);
        c.execute_batch("CREATE TABLE IF NOT EXISTS annotations (id TEXT PRIMARY KEY, payload TEXT); INSERT OR REPLACE INTO annotations VALUES ('a1', 'x');").unwrap();
    }
    index_project(project.path(), &db, &|_| {}).unwrap();
    let kept: String = conn(&db)
        .query_row("SELECT payload FROM annotations WHERE id = 'a1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(kept, "x");
}

#[test]
fn index_project_errors_for_missing_root() {
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let res = index_project(Path::new("/definitely/not/here"), &db, &|_| {});
    assert!(res.is_err());
    assert!(!has_index(&db));
}

// ---------------------------------------------------------------------------
// Symbols & signatures
// ---------------------------------------------------------------------------

#[test]
fn fixture_extracted_symbols_signatures_and_docs() {
    let idx = index_fixture();
    let db = idx.db.as_path();
    let root = idx._project.path();

    // Class node with heritage signature, docstring and members.
    let account_id = node_id_in_file(db, "Account", "class", "src/models/account.ts");
    let account = get_node(db, root, &account_id).unwrap();
    assert_eq!(account.node.kind, "class");
    assert_eq!(account.node.name, "Account");
    assert_eq!(account.node.signature.as_deref(), Some("class Account extends BaseEntity implements User"));
    assert_eq!(account.node.docstring.as_deref(), Some("A user in the system."));
    assert!(account.node.is_exported);
    assert!(!account.node.is_async);
    assert_eq!(account.node.language, "typescript");
    assert_eq!((account.node.start_line, account.node.end_line), (14, 37));
    assert!(account.node.start_column >= 1 && account.node.end_column >= 1);
    assert!(account.node.updated_at > 0);
    // Node code slice starts at the declaration (line 14), not the JSDoc line above it.
    assert!(account.code.starts_with("export class Account extends BaseEntity implements User {"));
    assert!(account.code.ends_with('}'));
    assert_eq!(account.code.lines().count(), 24);

    // Class contains its methods and properties.
    let contained: Vec<(String, String)> = account
        .outgoing
        .iter()
        .filter(|r| r.edge.kind == "contains")
        .map(|r| (r.node.kind.clone(), r.node.qualified_name.clone()))
        .collect();
    for expected in [
        ("method", "Account.constructor"),
        ("method", "Account.describe"),
        ("method", "Account.getDisplayName"),
        ("method", "Account.activate"),
        ("property", "Account.id"),
        ("property", "Account.name"),
        ("property", "Account.role"),
        ("property", "Account.status"),
    ] {
        assert!(
            contained.contains(&(expected.0.to_string(), expected.1.to_string())),
            "missing contained member {expected:?} in {contained:?}"
        );
    }

    // Interface with docstring + members.
    let user_id = node_id_in_file(db, "User", "interface", "src/models/types.ts");
    let user = get_node(db, root, &user_id).unwrap();
    assert_eq!(user.node.kind, "interface");
    assert_eq!(user.node.signature.as_deref(), Some("interface User"));
    assert_eq!(user.node.docstring.as_deref(), Some("Shape of a user account."));
    assert!(user.node.is_exported);
    let user_members: Vec<String> = user
        .outgoing
        .iter()
        .filter(|r| r.edge.kind == "contains")
        .map(|r| format!("{}:{}", r.node.kind, r.node.qualified_name))
        .collect();
    assert!(user_members.contains(&"property:User.id".to_string()));
    assert!(user_members.contains(&"property:User.name".to_string()));
    assert!(user_members.contains(&"method:User.getDisplayName".to_string()));

    // Type alias, enum, constant.
    let role_id = node_id_in_file(db, "Role", "type_alias", "src/models/types.ts");
    let role = get_node(db, root, &role_id).unwrap();
    assert_eq!(role.node.signature.as_deref(), Some("type Role = \"admin\" | \"member\""));
    let status_id = node_id_in_file(db, "Status", "enum", "src/models/types.ts");
    let status = get_node(db, root, &status_id).unwrap();
    assert_eq!(status.node.signature.as_deref(), Some("enum Status"));
    let default_role_id = node_id_in_file(db, "DEFAULT_ROLE", "constant", "src/models/types.ts");
    let default_role = get_node(db, root, &default_role_id).unwrap();
    assert_eq!(default_role.node.kind, "constant");
    assert_eq!(
        default_role.node.signature.as_deref(),
        Some("const DEFAULT_ROLE: Role = \"member\"")
    );

    // Arrow function bound to a const becomes a `function` node with a compact header signature.
    let label_id = node_id_in_file(db, "label", "function", "src/utils/format.ts");
    let label = get_node(db, root, &label_id).unwrap();
    assert_eq!(label.node.kind, "function");
    assert!(label.node.is_exported);
    assert_eq!(
        label.node.signature.as_deref(),
        Some("const label = (value: string): string =>")
    );
    assert_eq!(label.code, "export const label = (value: string): string => `User: ${value}`;");

    let format_status_id =
        node_id_in_file(db, "formatStatus", "function", "src/services/user-service.ts");
    let format_status = get_node(db, root, &format_status_id).unwrap();
    assert_eq!(format_status.node.kind, "function");
    assert_eq!(
        format_status.node.signature.as_deref(),
        Some("const formatStatus = (status: Status): string =>")
    );

    // Visibility (private field) is stored.
    let c = conn(db);
    let vis: Option<String> = c
        .query_row(
            "SELECT visibility FROM nodes WHERE qualified_name = 'Account.status'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(vis.as_deref(), Some("private"));

    // Non-exported function + exported flags.
    let build_id = node_id_in_file(db, "buildAccount", "function", "src/services/user-service.ts");
    let build = get_node(db, root, &build_id).unwrap();
    assert!(!build.node.is_exported);
    assert_eq!(
        build.node.signature.as_deref(),
        Some("function buildAccount(name: string): Account")
    );

    // Abstract class + abstract method.
    let base_id = node_id_in_file(db, "BaseEntity", "class", "src/models/account.ts");
    let base = get_node(db, root, &base_id).unwrap();
    assert_eq!(
        base.node.signature.as_deref(),
        Some("abstract class BaseEntity implements Named")
    );
    let abstract_describe = node_id_in_file(db, "BaseEntity.describe", "method", "src/models/account.ts");
    let abstract_describe = get_node(db, root, &abstract_describe).unwrap();
    assert_eq!(abstract_describe.node.signature.as_deref(), Some("abstract describe(): string"));

    // File node basics.
    let file_node_id = account.file_node_id.clone().unwrap();
    let file_node = get_node(db, root, &file_node_id).unwrap();
    assert_eq!(file_node.node.kind, "file");
    assert_eq!(file_node.node.name, "account.ts");
    assert_eq!(file_node.node.qualified_name, "src/models/account.ts");
    assert_eq!(file_node.file_node_id.as_deref(), Some(file_node_id.as_str()));
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

#[test]
fn fixture_reference_resolution_and_confidence() {
    let idx = index_fixture();
    let db = idx.db.as_path();
    let root = idx._project.path();

    // Node ids.
    let run_main = node_id_in_file(db, "runMain", "function", "src/main.ts");
    let greet_user = node_id_in_file(db, "greetUser", "function", "src/services/user-service.ts");
    let format_name = node_id_in_file(db, "formatName", "function", "src/utils/format.ts");
    let label = node_id_in_file(db, "label", "function", "src/utils/format.ts");
    let make_admin = node_id_in_file(db, "makeAdmin", "function", "src/services/user-service.ts");
    let build_account = node_id_in_file(db, "buildAccount", "function", "src/services/user-service.ts");
    let activate = node_id_in_file(db, "Account.activate", "method", "src/models/account.ts");
    let describe = node_id_in_file(db, "Account.describe", "method", "src/models/account.ts");
    let get_display = node_id_in_file(db, "Account.getDisplayName", "method", "src/models/account.ts");
    let account = node_id_in_file(db, "Account", "class", "src/models/account.ts");
    let base_entity = node_id_in_file(db, "BaseEntity", "class", "src/models/account.ts");
    let named = node_id_in_file(db, "Named", "interface", "src/models/account.ts");
    let user = node_id_in_file(db, "User", "interface", "src/models/types.ts");
    let status = node_id_in_file(db, "Status", "enum", "src/models/types.ts");
    let notify = node_id_in_file(db, "notify", "function", "src/utils/format.ts");
    let log = node_id_in_file(db, "log", "function", "src/utils/format.ts");
    let countdown = node_id_in_file(db, "countdown", "function", "src/utils/format.ts");
    let format_status = node_id_in_file(db, "formatStatus", "function", "src/services/user-service.ts");

    // Imports edges (file -> file), including the barrel.
    let f_main = node_id_in_file(db, "src/main.ts", "file", "src/main.ts");
    let f_index = node_id_in_file(db, "index.ts", "file", "index.ts");
    let f_service = node_id_in_file(db, "src/services/user-service.ts", "file", "src/services/user-service.ts");
    let f_format = node_id_in_file(db, "src/utils/format.ts", "file", "src/utils/format.ts");
    let f_types = node_id_in_file(db, "src/models/types.ts", "file", "src/models/types.ts");
    assert_eq!(edge_conf(db, &f_main, &f_index, "imports"), Some(1.0));
    assert_eq!(edge_conf(db, &f_index, &f_service, "imports"), Some(1.0));
    assert_eq!(edge_conf(db, &f_index, &f_format, "imports"), Some(1.0));
    assert_eq!(edge_conf(db, &f_service, &f_types, "imports"), Some(1.0));

    // Same-file call.
    assert_eq!(edge_conf(db, &greet_user, &build_account, "calls"), Some(0.9));
    // Imported calls.
    assert_eq!(edge_conf(db, &greet_user, &format_name, "calls"), Some(0.9));
    assert_eq!(edge_conf(db, &greet_user, &label, "calls"), Some(0.9));
    assert_eq!(edge_conf(db, &describe, &label, "calls"), Some(0.9));
    assert_eq!(edge_conf(db, &get_display, &format_name, "calls"), Some(0.9));
    assert_eq!(edge_conf(db, &activate, &notify, "calls"), Some(0.9));
    assert_eq!(edge_conf(db, &notify, &log, "calls"), Some(0.9));
    // Member calls resolved to imported class methods.
    assert_eq!(edge_conf(db, &build_account, &activate, "calls"), Some(0.9));
    assert_eq!(edge_conf(db, &make_admin, &activate, "calls"), Some(0.9));
    // Barrel re-export resolution: `hello` -> greetUser, `Account` via `export { Account }`.
    assert_eq!(edge_conf(db, &run_main, &greet_user, "calls"), Some(0.9));
    assert_eq!(edge_conf(db, &run_main, &format_name, "calls"), Some(0.9));
    assert_eq!(edge_conf(db, &run_main, &account, "instantiates"), Some(0.9));
    // Instantiations.
    assert_eq!(edge_conf(db, &build_account, &account, "instantiates"), Some(0.9));
    assert_eq!(edge_conf(db, &make_admin, &account, "instantiates"), Some(0.9));
    // Heritage.
    assert_eq!(edge_conf(db, &account, &base_entity, "extends"), Some(0.9));
    assert_eq!(edge_conf(db, &account, &user, "implements"), Some(0.9));
    assert_eq!(edge_conf(db, &base_entity, &named, "implements"), Some(0.9));
    // Type references.
    assert_eq!(edge_conf(db, &format_status, &status, "references"), Some(0.9));
    assert_eq!(edge_conf(db, &build_account, &account, "references"), Some(0.9));
    // Unique global heuristic (log is not exported from format.ts).
    assert_eq!(edge_conf(db, &make_admin, &log, "calls"), Some(0.6));

    // No self-edge for the recursive `countdown` call.
    assert_eq!(edge_conf(db, &countdown, &countdown, "calls"), None);
    {
        let c = conn(db);
        let self_calls: i64 = c
            .query_row("SELECT COUNT(*) FROM edges WHERE kind = 'calls' AND source = target", [], |r| r.get(0))
            .unwrap();
        assert_eq!(self_calls, 0);
    }

    // Unresolved references are marked failed; resolved ones are deleted.
    {
        let c = conn(db);
        let mut stmt = c
            .prepare("SELECT status, reference_kind, reference_name, file_path FROM unresolved_refs ORDER BY reference_name")
            .unwrap();
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .unwrap();
        let refs: Vec<(String, String, String, String)> = rows.map(|r| r.unwrap()).collect();
        assert_eq!(refs.len(), 3, "refs: {refs:?}");
        assert!(refs.iter().all(|r| r.0 == "failed"));
        let names: Vec<&str> = refs.iter().map(|r| r.2.as_str()).collect();
        assert_eq!(names, vec!["countdown", "toUpperCase", "trim"]);
        let cd = refs.iter().find(|r| r.2 == "countdown").unwrap();
        assert_eq!(cd.1, "calls");
        assert_eq!(cd.3, "src/utils/format.ts");
    }

    // Every edge has tree-sitter provenance and valid endpoints.
    {
        let c = conn(db);
        let bad: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM edges e
                 WHERE e.provenance != 'tree-sitter'
                    OR NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = e.source)
                    OR NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = e.target)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(bad, 0);
    }

    let _ = root;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

#[test]
fn search_ranks_exact_prefix_and_camel_case_partials() {
    let idx = index_fixture();
    let db = idx.db.as_path();

    // Partial camelCase match: "user" finds getDisplayName-style and greetUser + User.
    let hits = search_nodes(db, "user", 30).unwrap();
    let names: Vec<&str> = hits.iter().map(|h| h.node.qualified_name.as_str()).collect();
    assert!(names.contains(&"greetUser"), "hits: {names:?}");
    assert!(names.contains(&"User"), "hits: {names:?}");
    assert!(names.contains(&"User.getDisplayName"), "hits: {names:?}");
    // Exact name match ranks first.
    assert_eq!(hits[0].node.qualified_name, "User");
    assert_eq!(hits[0].node.kind, "interface");
    let greet = hits.iter().find(|h| h.node.qualified_name == "greetUser").unwrap();
    assert!(hits[0].score > greet.score);
    assert!(greet.score >= 500.0, "partial camelCase score = {}", greet.score);

    // Case-sensitive exact match scores higher than case-insensitive exact.
    let hits_ci = search_nodes(db, "user", 1).unwrap();
    let hits_cs = search_nodes(db, "User", 1).unwrap();
    assert_eq!(hits_ci[0].node.qualified_name, "User");
    assert_eq!(hits_cs[0].node.qualified_name, "User");
    assert!(hits_cs[0].score > hits_ci[0].score);

    // Case-insensitive query returns the function first when it's the only match.
    let hits = search_nodes(db, "GREETUSER", 10).unwrap();
    assert_eq!(hits[0].node.qualified_name, "greetUser");
    assert_eq!(hits[0].node.kind, "function");

    // Prefix ranking: "getD" / "get" finds getDisplayName nodes.
    let hits = search_nodes(db, "getDisplay", 10).unwrap();
    assert!(!hits.is_empty());
    assert!(hits[0].node.name == "getDisplayName");
    assert!(hits.iter().any(|h| h.node.qualified_name == "Account.getDisplayName"));
    assert!(hits.iter().any(|h| h.node.qualified_name == "User.getDisplayName"));

    // FTS fallback for docstring-only matches ("Shape" only appears in User's JSDoc).
    let hits = search_nodes(db, "Shape", 10).unwrap();
    assert!(hits.iter().any(|h| h.node.qualified_name == "User" && h.node.kind == "interface"), "hits: {hits:?}");
    let hits = search_nodes(db, "bars", 10).unwrap();
    assert!(hits.is_empty());

    // Limit respected, deterministic ordering.
    let limited = search_nodes(db, "user", 2).unwrap();
    assert_eq!(limited.len(), 2);
    assert_eq!(limited, search_nodes(db, "user", 2).unwrap());

    // Empty / whitespace queries and zero limit.
    assert!(search_nodes(db, "", 10).unwrap().is_empty());
    assert!(search_nodes(db, "   ", 10).unwrap().is_empty());
    assert!(search_nodes(db, "user", 0).unwrap().is_empty());

    // Queries with FTS-special characters do not error.
    let hits = search_nodes(db, "format(", 10).unwrap();
    assert!(hits.iter().any(|h| h.node.qualified_name.contains("format")));
}

// ---------------------------------------------------------------------------
// Node detail, related edges, sources
// ---------------------------------------------------------------------------

#[test]
fn node_detail_related_edges_and_missing_files() {
    let idx = index_fixture();
    let db = idx.db.as_path();
    let root = idx._project.path();

    let format_name = node_id_in_file(db, "formatName", "function", "src/utils/format.ts");
    let detail = get_node(db, root, &format_name).unwrap();
    assert_eq!(detail.node.qualified_name, "formatName");
    assert_eq!(detail.code, "export function formatName(name: string): string {\n  return name.trim().toUpperCase();\n}");
    assert!(detail.file_node_id.is_some());

    // Incoming: callers + containing file + export edge.
    let incoming_callers: Vec<&str> = detail
        .incoming
        .iter()
        .filter(|r| r.edge.kind == "calls")
        .map(|r| r.node.qualified_name.as_str())
        .collect();
    assert!(incoming_callers.contains(&"Account.getDisplayName"));
    assert!(incoming_callers.contains(&"greetUser"));
    assert!(incoming_callers.contains(&"runMain"));
    for rel in &detail.incoming {
        assert_eq!(rel.edge.target, format_name);
        assert_eq!(rel.node.id, rel.edge.source);
    }
    assert!(detail.incoming.iter().any(|r| r.edge.kind == "contains" && r.node.kind == "file"));
    assert!(detail.incoming.iter().any(|r| r.edge.kind == "exports" && r.node.kind == "file"));

    // Outgoing from a caller: edges point away from the node.
    let greet_user = node_id_in_file(db, "greetUser", "function", "src/services/user-service.ts");
    let greet = get_node(db, root, &greet_user).unwrap();
    let callees: Vec<&str> = greet
        .outgoing
        .iter()
        .filter(|r| r.edge.kind == "calls")
        .map(|r| r.node.qualified_name.as_str())
        .collect();
    assert!(callees.contains(&"buildAccount"));
    assert!(callees.contains(&"formatName"));
    assert!(callees.contains(&"label"));
    for rel in &greet.outgoing {
        assert_eq!(rel.edge.source, greet_user);
        assert_eq!(rel.node.id, rel.edge.target);
        assert!((rel.edge.confidence - 0.9).abs() < 1e-9);
        assert!(rel.edge.line.is_some());
        assert_eq!(rel.edge.provenance, "tree-sitter");
    }
    // Deterministic ordering.
    let again = get_node(db, root, &greet_user).unwrap();
    assert_eq!(greet.incoming, again.incoming);
    assert_eq!(greet.outgoing, again.outgoing);

    // Missing node id is an error.
    assert!(get_node(db, root, "does-not-exist", ).is_err());

    // get_nodes_by_ids keeps input order and skips unknown ids.
    let refs = get_nodes_by_ids(db, &[greet_user.clone(), "missing".into(), format_name.clone()]).unwrap();
    assert_eq!(refs.len(), 2);
    assert_eq!(refs[0].id, greet_user);
    assert_eq!(refs[1].id, format_name);
    assert!(get_nodes_by_ids(db, &[]).unwrap().is_empty());

    // If the file disappears from disk, get_node still succeeds with empty code.
    let account_file = root.join("src/models/account.ts");
    let account_id = node_id_in_file(db, "Account", "class", "src/models/account.ts");
    let saved = fs::read_to_string(&account_file).unwrap();
    fs::remove_file(&account_file).unwrap();
    let detail = get_node(db, root, &account_id).unwrap();
    assert_eq!(detail.code, "");
    assert_eq!(detail.node.name, "Account");
    fs::write(&account_file, saved).unwrap();
}

#[test]
fn get_source_windows_clamps_and_blocks_traversal() {
    let idx = index_fixture();
    let root = idx._project.path();

    let full = get_source(root, "src/utils/format.ts", None, None).unwrap();
    assert_eq!(full.path, "src/utils/format.ts");
    assert_eq!(full.language, "typescript");
    assert_eq!(full.start_line, 1);
    assert_eq!(full.end_line, 18);
    assert_eq!(full.total_lines, 18);
    assert_eq!(full.content.lines().count(), 18);

    let window = get_source(root, "src/utils/format.ts", Some(5), Some(7)).unwrap();
    assert_eq!(window.start_line, 5);
    assert_eq!(window.end_line, 7);
    assert_eq!(
        window.content,
        "export function formatName(name: string): string {\n  return name.trim().toUpperCase();\n}"
    );

    // Clamping.
    let clamped = get_source(root, "src/utils/format.ts", Some(17), Some(9999)).unwrap();
    assert_eq!((clamped.start_line, clamped.end_line), (17, 18));
    let clamped_low = get_source(root, "src/utils/format.ts", Some(0), Some(2)).unwrap();
    assert_eq!((clamped_low.start_line, clamped_low.end_line), (1, 2));
    let beyond = get_source(root, "src/utils/format.ts", Some(500), Some(600)).unwrap();
    assert_eq!((beyond.start_line, beyond.end_line), (18, 18));
    assert_eq!(beyond.content, "}");
    let reversed = get_source(root, "src/utils/format.ts", Some(8), Some(3)).unwrap();
    assert_eq!((reversed.start_line, reversed.end_line), (8, 8));
    let single = get_source(root, "src/main.ts", Some(3), Some(3)).unwrap();
    assert_eq!(single.content, "export function runMain(name: string): string {");

    // Traversal and absolute paths are rejected.
    assert!(get_source(root, "../Cargo.toml", None, None).is_err());
    assert!(get_source(root, "src/../../etc/passwd", None, None).is_err());
    assert!(get_source(root, "/etc/passwd", None, None).is_err());
    assert!(get_source(root, "", None, None).is_err());
    assert!(get_source(root, "src/nope.ts", None, None).is_err());
    assert!(get_source(root, "src", None, None).is_err());

    // "./" prefix is accepted.
    let ok = get_source(root, "./src/main.ts", Some(1), Some(1)).unwrap();
    assert_eq!(ok.path, "src/main.ts");
    assert_eq!(ok.content, "import { hello, Account, formatName } from \"../index\";");
}

// ---------------------------------------------------------------------------
// Impact & path
// ---------------------------------------------------------------------------

#[test]
fn impact_bfs_incoming_outgoing_and_caps() {
    let idx = index_fixture();
    let db = idx.db.as_path();

    let activate = node_id_in_file(db, "Account.activate", "method", "src/models/account.ts");
    let build_account = node_id_in_file(db, "buildAccount", "function", "src/services/user-service.ts");
    let make_admin = node_id_in_file(db, "makeAdmin", "function", "src/services/user-service.ts");
    let greet_user = node_id_in_file(db, "greetUser", "function", "src/services/user-service.ts");
    let notify = node_id_in_file(db, "notify", "function", "src/utils/format.ts");

    // Depth 1 incoming.
    let impact = get_impact(db, &activate, 1, "incoming").unwrap();
    assert_eq!(impact.root.id, activate);
    assert_eq!(impact.direction, "incoming");
    assert!(!impact.truncated);
    let depth1: Vec<&str> = impact.nodes.iter().map(|n| n.node.id.as_str()).collect();
    assert_eq!(impact.nodes.len(), 2, "nodes: {depth1:?}");
    assert!(depth1.contains(&build_account.as_str()));
    assert!(depth1.contains(&make_admin.as_str()));
    assert!(impact.nodes.iter().all(|n| n.depth == 1));
    assert!(impact.edges.iter().all(|e| e.kind != "contains"));
    assert!(impact.edges.iter().all(|e| e.kind == "calls"));

    // Depth 2 incoming adds greetUser (caller of buildAccount) and the file node
    // of user-service.ts via the `exports` edge (exports are non-contains edges).
    let impact2 = get_impact(db, &activate, 2, "incoming").unwrap();
    let greet_node = impact2.nodes.iter().find(|n| n.node.id == greet_user).expect("greetUser at depth 2");
    assert_eq!(greet_node.depth, 2);
    assert_eq!(impact2.nodes.len(), 4, "nodes: {:?}", impact2.nodes);
    let file_node = impact2.nodes.iter().find(|n| n.node.kind == "file").expect("file node at depth 2 via exports");
    assert_eq!(file_node.depth, 2);
    assert_eq!(file_node.node.qualified_name, "src/services/user-service.ts");
    assert!(impact2.edges.iter().any(|e| e.kind == "exports"));
    // Contains edges are excluded even at depth 2.
    assert!(impact2.edges.iter().all(|e| e.kind != "contains"));

    // depth == 0 falls back to default depth 2; unknown direction falls back to incoming.
    let defaulted = get_impact(db, &activate, 0, "bogus").unwrap();
    assert_eq!(defaulted.direction, "incoming");
    assert_eq!(defaulted.nodes.len(), 4);

    // Outgoing from notify reaches log.
    let log = node_id_in_file(db, "log", "function", "src/utils/format.ts");
    let out = get_impact(db, &notify, 1, "outgoing").unwrap();
    assert_eq!(out.direction, "outgoing");
    assert_eq!(out.nodes.len(), 1);
    assert_eq!(out.nodes[0].node.id, log);
    assert_eq!(out.edges.len(), 1);
    assert_eq!(out.edges[0].source, notify);
    assert_eq!(out.edges[0].target, log);

    // Outgoing from runMain (barrel consumer) reaches Account, greetUser, formatName.
    let run_main = node_id_in_file(db, "runMain", "function", "src/main.ts");
    let out = get_impact(db, &run_main, 1, "outgoing").unwrap();
    let kinds: BTreeMap<String, usize> = out.edges.iter().fold(BTreeMap::new(), |mut m, e| {
        *m.entry(e.kind.clone()).or_insert(0) += 1;
        m
    });
    assert_eq!(out.nodes.len(), 3);
    assert_eq!(kinds.get("instantiates"), Some(&1));
    assert_eq!(kinds.get("calls"), Some(&2));
    assert!(!kinds.contains_key("contains"));

    // Incoming to the Account class: instantiates + the file's `exports` edge, never `contains`.
    let account = node_id_in_file(db, "Account", "class", "src/models/account.ts");
    let base_entity = node_id_in_file(db, "BaseEntity", "class", "src/models/account.ts");
    let inc = get_impact(db, &account, 1, "incoming").unwrap();
    assert!(inc.nodes.iter().any(|n| n.node.id == build_account));
    assert!(inc.nodes.iter().any(|n| n.node.id == make_admin));
    assert!(inc.nodes.iter().any(|n| n.node.id == run_main));
    let exporting_file = inc
        .nodes
        .iter()
        .find(|n| n.node.kind == "file")
        .expect("file node via exports edge");
    assert_eq!(exporting_file.node.qualified_name, "src/models/account.ts");
    assert!(inc.edges.iter().any(|e| e.kind == "exports" && e.source == exporting_file.node.id));
    assert!(inc.edges.iter().all(|e| e.kind != "contains"));
    assert!(inc.edges.iter().any(|e| e.kind == "instantiates"));
    assert!(inc.edges.iter().all(|e| e.target == account));
    // Outgoing from Account includes the `extends` edge to BaseEntity.
    let out = get_impact(db, &account, 1, "outgoing").unwrap();
    assert!(out.nodes.iter().any(|n| n.node.id == base_entity));
    assert!(out.edges.iter().any(|e| e.kind == "extends" && e.target == base_entity));
    assert!(out.edges.iter().all(|e| e.kind != "contains"));

    // Missing root id errors.
    assert!(get_impact(db, "missing-id", 2, "incoming").is_err());
}

#[test]
fn impact_truncates_at_node_cap() {
    // Build a wide star graph: one hub called by 2100 tiny files so the 2000-node cap triggers.
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(root, "src/hub.ts", "export function hub(): number {\n  return 1;\n}\n");
    let mut callers = String::new();
    for i in 0..2050 {
        callers.push_str(&format!(
            "import {{ hub }} from \"./hub\";\nexport function c{i}(): number {{ return hub(); }}\n"
        ));
    }
    write_file(root, "src/callers.ts", &callers);
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert!(summary.errors.is_empty(), "{:?}", summary.errors);
    let hub = node_id_in_file(&db, "hub", "function", "src/hub.ts");
    let impact = get_impact(&db, &hub, 1, "incoming").unwrap();
    assert_eq!(impact.nodes.len(), 2000);
    assert!(impact.truncated);
    // Second run is deterministic.
    let impact_again = get_impact(&db, &hub, 1, "incoming").unwrap();
    assert_eq!(impact.nodes, impact_again.nodes);
    assert_eq!(impact.truncated, impact_again.truncated);
}

#[test]
fn find_path_directed_shortest_path() {
    let idx = index_fixture();
    let db = idx.db.as_path();

    let greet_user = node_id_in_file(db, "greetUser", "function", "src/services/user-service.ts");
    let format_name = node_id_in_file(db, "formatName", "function", "src/utils/format.ts");
    let make_admin = node_id_in_file(db, "makeAdmin", "function", "src/services/user-service.ts");
    let notify = node_id_in_file(db, "notify", "function", "src/utils/format.ts");
    let activate = node_id_in_file(db, "Account.activate", "method", "src/models/account.ts");
    let run_main = node_id_in_file(db, "runMain", "function", "src/main.ts");
    let greet_from_barrel = greet_user.clone();

    // Direct call.
    let p = find_path(db, &greet_user, &format_name, 8).unwrap().expect("path greetUser -> formatName");
    assert_eq!(p.from.id, greet_user);
    assert_eq!(p.to.id, format_name);
    assert_eq!(p.nodes.len(), 2);
    assert_eq!(p.nodes[0].id, greet_user);
    assert_eq!(p.nodes[1].id, format_name);
    assert_eq!(p.edges.len(), 1);
    assert_eq!(p.edges[0].kind, "calls");

    // Two hops: makeAdmin -> Account.activate -> notify.
    let p = find_path(db, &make_admin, &notify, 8).unwrap().expect("path makeAdmin -> notify");
    assert_eq!(p.nodes.len(), 3);
    assert_eq!(p.edges.len(), 2);
    assert_eq!(p.nodes[0].id, make_admin);
    assert_eq!(p.nodes[1].id, activate);
    assert_eq!(p.nodes[2].id, notify);
    assert_eq!(p.edges[0].kind, "calls");
    assert_eq!(p.edges[0].source, make_admin);
    assert_eq!(p.edges[0].target, activate);
    assert_eq!(p.edges[1].source, activate);
    assert_eq!(p.edges[1].target, notify);

    // Max depth respected.
    assert!(find_path(db, &make_admin, &notify, 1).unwrap().is_none());

    // Directed: greetUser does not reach makeAdmin, and formatName reaches nobody.
    assert!(find_path(db, &greet_user, &make_admin, 8).unwrap().is_none());
    assert!(find_path(db, &format_name, &greet_user, 8).unwrap().is_none());

    // Path from barrel consumer through calls and instantiates.
    let account = node_id_in_file(db, "Account", "class", "src/models/account.ts");
    let p = find_path(db, &run_main, &account, 8).unwrap().expect("runMain -> Account");
    assert_eq!(p.nodes.len(), 2);
    assert_eq!(p.edges[0].kind, "instantiates");

    // Same source and target: zero-length path.
    let p = find_path(db, &greet_user, &greet_from_barrel, 8).unwrap().unwrap();
    assert_eq!(p.nodes.len(), 1);
    assert!(p.edges.is_empty());

    // max_depth == 0 defaults to 8.
    assert!(find_path(db, &make_admin, &notify, 0).unwrap().is_some());

    // No path / unknown ids.
    assert!(find_path(db, &format_name, &make_admin, 8).unwrap().is_none());
    assert!(find_path(db, "nope", &format_name, 8).is_err());
}

// ---------------------------------------------------------------------------
// Map & file tree
// ---------------------------------------------------------------------------

#[test]
fn map_groups_modules_aggregates_links_and_excludes_facades() {
    let idx = index_fixture();
    let db = idx.db.as_path();

    let map = get_map(db, 2).unwrap();
    assert_eq!(map.depth, 2);
    assert_eq!(map.total_files, 6);
    assert_eq!(map.root, ""); // root-level index.ts has no directory segment
    assert_eq!(map.excluded_uncertain, 1); // makeAdmin -> log (confidence 0.6)

    let paths: Vec<&str> = map.modules.iter().map(|m| m.path.as_str()).collect();
    assert_eq!(paths, vec!["src", "src/models", "src/services", "src/utils"]);
    // The root-level index.ts facade is not represented as a module.
    assert!(!map.modules.iter().any(|m| m.path.contains("index")));
    assert_eq!(map.modules.iter().map(|m| m.file_count).sum::<usize>(), 5);

    let module = |p: &str| map.modules.iter().find(|m| m.path == p).unwrap_or_else(|| panic!("no module {p}"));
    let models = module("src/models");
    assert_eq!(models.id, "mod:src/models");
    assert_eq!(models.label, "models");
    assert_eq!(models.file_count, 2);
    assert_eq!(models.files.len(), 2);
    assert_eq!(models.files[0].path, "src/models/account.ts");
    assert_eq!(models.files[0].name, "account.ts");
    assert_eq!(models.symbol_count, 21); // 14 symbols in account.ts + 7 in types.ts
    assert_eq!(models.dependents, 2); // src + src/services

    let services = module("src/services");
    assert_eq!(services.symbol_count, 4);
    assert_eq!(services.dependents, 1); // src/main.ts via calls/instantiates

    let utils = module("src/utils");
    assert_eq!(utils.symbol_count, 5);
    assert_eq!(utils.dependents, 3);

    let src = module("src");
    assert_eq!(src.file_count, 1);
    assert_eq!(src.symbol_count, 1);
    assert_eq!(src.dependents, 0);

    // Links.
    assert_eq!(map.links.len(), 6);
    let link = |s: &str, t: &str| {
        map.links
            .iter()
            .find(|l| l.source == s && l.target == t)
            .unwrap_or_else(|| panic!("no link {s} -> {t}"))
    };
    let svc_models = link("mod:src/services", "mod:src/models");
    assert_eq!(svc_models.count, 9);
    assert_eq!(svc_models.declared, 9);
    assert_eq!(svc_models.kinds.get("calls"), Some(&2));
    assert_eq!(svc_models.kinds.get("instantiates"), Some(&2));
    assert_eq!(svc_models.kinds.get("references"), Some(&3));
    assert_eq!(svc_models.kinds.get("imports"), Some(&2));
    assert_eq!(svc_models.pairs.len(), 6);
    assert!(svc_models
        .pairs
        .iter()
        .any(|p| p.from == "buildAccount" && p.to == "Account" && p.kind == "instantiates"));

    let models_utils = link("mod:src/models", "mod:src/utils");
    assert_eq!(models_utils.count, 4);
    assert_eq!(models_utils.kinds.get("calls"), Some(&3));
    assert_eq!(models_utils.kinds.get("imports"), Some(&1));

    let svc_utils = link("mod:src/services", "mod:src/utils");
    assert_eq!(svc_utils.count, 3);
    assert_eq!(svc_utils.kinds.get("calls"), Some(&2));
    assert_eq!(svc_utils.kinds.get("imports"), Some(&1));

    let src_models = link("mod:src", "mod:src/models");
    assert_eq!(src_models.kinds.get("instantiates"), Some(&1));

    // No self-links, all endpoints exist, deterministic.
    assert!(map.links.iter().all(|l| l.source != l.target));
    let ids: Vec<&str> = map.modules.iter().map(|m| m.id.as_str()).collect();
    assert!(map.links.iter().all(|l| ids.contains(&l.source.as_str()) && ids.contains(&l.target.as_str())));
    assert_eq!(map, get_map(db, 2).unwrap());

    // Depth 1 collapses everything under `src`.
    let map1 = get_map(db, 1).unwrap();
    assert_eq!(map1.depth, 1);
    assert_eq!(map1.modules.len(), 1);
    assert_eq!(map1.modules[0].path, "src");
    assert_eq!(map1.modules[0].file_count, 5);
    assert_eq!(map1.modules[0].symbol_count, 31);
    assert!(map1.links.is_empty());
    assert_eq!(map1.total_files, 6);

    // depth == 0 defaults to 2.
    assert_eq!(get_map(db, 0).unwrap(), map);
}

#[test]
fn map_caps_file_lists_and_common_root_segment() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    for i in 0..45 {
        write_file(
            root,
            &format!("lib/part{i:02}.ts"),
            &format!("export function fn{i}(): number {{ return {i}; }}\n"),
        );
    }
    write_file(root, "lib/nested/deep.ts", "export const deep = 1;\n");
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 46);

    let map = get_map(&db, 2).unwrap();
    assert_eq!(map.root, "lib");
    let paths: Vec<&str> = map.modules.iter().map(|m| m.path.as_str()).collect();
    assert_eq!(paths, vec!["lib", "lib/nested"]);
    let lib = map.modules.iter().find(|m| m.path == "lib").unwrap();
    assert_eq!(lib.file_count, 45);
    assert_eq!(lib.files.len(), 40); // capped list, real count kept
    assert!(lib.files.iter().all(|f| f.path.starts_with("lib/part")));
    assert_eq!(lib.symbol_count, 45);
}

#[test]
fn file_tree_is_nested_sorted_and_counts_symbols() {
    let idx = index_fixture();
    let db = idx.db.as_path();

    let tree = get_file_tree(db).unwrap();
    let top: Vec<(&str, bool)> = tree.iter().map(|n| (n.name.as_str(), n.is_dir)).collect();
    assert_eq!(top, vec![("src", true), ("index.ts", false)]);
    assert_eq!(tree[0].path, "src");
    assert_eq!(tree[1].path, "index.ts");
    assert_eq!(tree[1].node_count, 0); // only the file node, no symbols

    let src = &tree[0];
    let children: Vec<(&str, bool, usize)> = src
        .children
        .iter()
        .map(|n| (n.name.as_str(), n.is_dir, n.node_count))
        .collect();
    assert_eq!(
        children,
        vec![
            ("models", true, 21),
            ("services", true, 4),
            ("utils", true, 5),
            ("main.ts", false, 1),
        ]
    );
    assert_eq!(src.node_count, 31);
    let models = &src.children[0];
    let model_files: Vec<&str> = models.children.iter().map(|n| n.path.as_str()).collect();
    assert_eq!(model_files, vec!["src/models/account.ts", "src/models/types.ts"]);
    assert_eq!(models.children[0].node_count, 14);
    assert_eq!(models.children[1].node_count, 7);
    assert!(models.children.iter().all(|n| !n.is_dir && n.children.is_empty()));

    // Deterministic.
    assert_eq!(tree, get_file_tree(db).unwrap());
}

// ---------------------------------------------------------------------------
// Hashing & folders
// ---------------------------------------------------------------------------

#[test]
fn content_hashes_and_folder_helpers() {
    let idx = index_fixture();
    let db = idx.db.as_path();
    let root = idx._project.path();

    // node_content_hash = sha256 of lines start..=end joined with "\n".
    let format_name = node_id_in_file(db, "formatName", "function", "src/utils/format.ts");
    let expected_slice =
        "export function formatName(name: string): string {\n  return name.trim().toUpperCase();\n}";
    assert_eq!(
        node_content_hash(db, root, &format_name).unwrap(),
        sha256_of_text(expected_slice)
    );
    let label = node_id_in_file(db, "label", "function", "src/utils/format.ts");
    assert_eq!(
        node_content_hash(db, root, &label).unwrap(),
        sha256_of_text("export const label = (value: string): string => `User: ${value}`;")
    );
    let file_node = node_id_in_file(db, "src/utils/format.ts", "file", "src/utils/format.ts");
    assert_eq!(
        node_content_hash(db, root, &file_node).unwrap(),
        sha256_of_text(FORMAT_TS.trim_end_matches('\n'))
    );
    assert!(node_content_hash(db, root, "missing").is_err());

    // Editing the file changes the hash; deleting it yields sha256("").
    let format_file = root.join("src/utils/format.ts");
    let saved = fs::read_to_string(&format_file).unwrap();
    fs::write(&format_file, saved.replace("toUpperCase", "toLowerCase")).unwrap();
    let changed = node_content_hash(db, root, &format_name).unwrap();
    assert_ne!(changed, sha256_of_text(expected_slice));
    assert_eq!(changed, sha256_of_text(&expected_slice.replace("toUpperCase", "toLowerCase")));
    fs::remove_file(&format_file).unwrap();
    assert_eq!(node_content_hash(db, root, &format_name).unwrap(), sha256_of_text(""));
    fs::write(&format_file, saved).unwrap();

    // folder_files.
    let all = folder_files(db, ".").unwrap();
    assert_eq!(
        all,
        vec![
            "index.ts",
            "src/main.ts",
            "src/models/account.ts",
            "src/models/types.ts",
            "src/services/user-service.ts",
            "src/utils/format.ts",
        ]
    );
    assert_eq!(folder_files(db, "").unwrap(), all);
    assert_eq!(folder_files(db, "src/models").unwrap(), vec!["src/models/account.ts", "src/models/types.ts"]);
    assert_eq!(folder_files(db, "./src/models/").unwrap(), vec!["src/models/account.ts", "src/models/types.ts"]);
    assert_eq!(folder_files(db, "src/utils").unwrap(), vec!["src/utils/format.ts"]);
    assert!(folder_files(db, "src/modelsx").unwrap().is_empty());
    assert!(folder_files(db, "nope").unwrap().is_empty());
    assert!(folder_files(db, "src/mod").unwrap().is_empty());
    // Files at root ("." folder) do not include subfolders.
    assert_eq!(folder_files(db, "src").unwrap().len(), 5);

    // folder_content_hash: path \0 content_hash \n per sorted row (shared with wecode-explain).
    let file_hashes: BTreeMap<String, String> = {
        let c = conn(db);
        let mut stmt = c.prepare("SELECT path, content_hash FROM files ORDER BY path").unwrap();
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).unwrap();
        rows.map(|r| r.unwrap()).collect()
    };
    let manual = |paths: &[&str]| -> String {
        let mut buf: Vec<u8> = Vec::new();
        for p in paths {
            buf.extend_from_slice(p.as_bytes());
            buf.push(0);
            buf.extend_from_slice(file_hashes[*p].as_bytes());
            buf.push(b'\n');
        }
        indexer::sha256_hex(&buf)
    };
    assert_eq!(
        folder_content_hash(db, ".").unwrap(),
        manual(&[
            "index.ts",
            "src/main.ts",
            "src/models/account.ts",
            "src/models/types.ts",
            "src/services/user-service.ts",
            "src/utils/format.ts",
        ])
    );
    assert_eq!(
        folder_content_hash(db, "src/models").unwrap(),
        manual(&["src/models/account.ts", "src/models/types.ts"])
    );
    assert_eq!(
        folder_content_hash(db, "./src/models/").unwrap(),
        folder_content_hash(db, "src/models").unwrap()
    );
    // files.content_hash is the sha256 of raw file bytes.
    let raw = fs::read(root.join("src/models/types.ts")).unwrap();
    assert_eq!(file_hashes["src/models/types.ts"], indexer::sha256_hex(&raw));
    assert_eq!(file_hashes["index.ts"], sha256_of_text(INDEX_TS));
    // Empty folder hashes the empty byte string.
    assert_eq!(folder_content_hash(db, "nope").unwrap(), sha256_of_text(""));
    // Changing a file content hash changes the folder hash (single-row manual check).
    assert_ne!(folder_content_hash(db, "src/models").unwrap(), folder_content_hash(db, "src/utils").unwrap());
}

// ---------------------------------------------------------------------------
// tsconfig / jsconfig resolution
// ---------------------------------------------------------------------------

#[test]
fn tsconfig_baseurl_paths_and_alias_imports() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(
        root,
        "tsconfig.json",
        r#"{
  // JSONC: comments and trailing commas are tolerated.
  "compilerOptions": {
    "target": "ES2020",
    "baseUrl": "src",
    "paths": {
      "@/*": ["*"],
      "@utils/*": ["utils/*"],
      "exact-fmt": ["utils/format.ts"],
    },
  },
}
"#,
    );
    write_file(
        root,
        "src/utils/format.ts",
        "export function fmt(x: string): string {\n  return x.trim();\n}\n",
    );
    write_file(
        root,
        "src/lib/api/index.ts",
        "import { fmt } from \"@utils/format\";\n\nexport function fetchData(): string {\n  return fmt(\"api\");\n}\n",
    );
    write_file(
        root,
        "src/app/main.ts",
        r#"import { fetchData } from "lib/api";
import { fmt } from "exact-fmt";
import { fmt as f2 } from "@/utils/format.js";

export function run(): string {
  return fetchData() + fmt("a") + f2("b");
}
"#,
    );
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 3, "errors: {:?}", summary.errors);
    assert_eq!(summary.unresolved, 1, "only String.trim() is unresolved");

    let f_main = node_id_in_file(&db, "src/app/main.ts", "file", "src/app/main.ts");
    let f_api = node_id_in_file(&db, "src/lib/api/index.ts", "file", "src/lib/api/index.ts");
    let f_format = node_id_in_file(&db, "src/utils/format.ts", "file", "src/utils/format.ts");
    // paths "@utils/*" -> "src/utils/format.ts"
    assert_eq!(edge_conf(&db, &f_api, &f_format, "imports"), Some(1.0));
    // baseUrl "src" + "lib/api" -> directory index "src/lib/api/index.ts"
    assert_eq!(edge_conf(&db, &f_main, &f_api, "imports"), Some(1.0));
    // exact paths entry, "@/..." with .js -> .ts substitution
    assert_eq!(edge_conf(&db, &f_main, &f_format, "imports"), Some(1.0));

    let run = node_id_in_file(&db, "run", "function", "src/app/main.ts");
    let fetch_data = node_id_in_file(&db, "fetchData", "function", "src/lib/api/index.ts");
    let fmt = node_id_in_file(&db, "fmt", "function", "src/utils/format.ts");
    assert_eq!(edge_conf(&db, &run, &fetch_data, "calls"), Some(0.9));
    assert_eq!(edge_conf(&db, &run, &fmt, "calls"), Some(0.9));
    assert_eq!(edge_conf(&db, &fetch_data, &fmt, "calls"), Some(0.9));

    // Two call sites (fmt and f2 -> fmt) produce two call edges from `run` to `fmt`.
    let c = conn(&db);
    let n: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM edges WHERE source = ?1 AND target = ?2 AND kind = 'calls'",
            params![run, fmt],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 2);
}

#[test]
fn jsconfig_baseurl_with_js_files() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(
        root,
        "jsconfig.json",
        r#"{
  /* block comment */
  "compilerOptions": { "baseUrl": ".", }
}
"#,
    );
    write_file(root, "lib/a.js", "export function alpha() {\n  return 1;\n}\n");
    write_file(
        root,
        "lib/b.js",
        "import { alpha } from \"lib/a\";\n\nexport function beta() {\n  return alpha() + 1;\n}\n",
    );
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 2, "errors: {:?}", summary.errors);
    assert_eq!(summary.unresolved, 0);
    let fa = node_id_in_file(&db, "lib/a.js", "file", "lib/a.js");
    let fb = node_id_in_file(&db, "lib/b.js", "file", "lib/b.js");
    assert_eq!(edge_conf(&db, &fb, &fa, "imports"), Some(1.0));
    let beta = node_id_in_file(&db, "beta", "function", "lib/b.js");
    let alpha = node_id_in_file(&db, "alpha", "function", "lib/a.js");
    assert_eq!(edge_conf(&db, &beta, &alpha, "calls"), Some(0.9));

    // Missing bare imports stay failed (no node_modules resolution).
    write_file(root, "lib/c.js", "import React from \"react\";\nexport const x = React;\n");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 3);
    assert!(summary.unresolved >= 1);
    let c = conn(&db);
    let status: String = c
        .query_row(
            "SELECT status FROM unresolved_refs WHERE reference_kind = 'imports' AND reference_name = 'react'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(status, "failed");
}

#[test]
fn nested_tsconfig_and_go_module_workspace_resolution() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(
        root,
        "tsconfig.json",
        r#"{ "compilerOptions": { "baseUrl": ".", "paths": { "@root/*": ["root-src/*"] } } }"#,
    );
    write_file(root, "root-src/shared.ts", "export function shared() { return 1; }\n");
    write_file(
        root,
        "src/app.ts",
        "import { shared } from \"@root/shared\";\nexport function rootApp() { return shared(); }\n",
    );
    write_file(
        root,
        "packages/web/tsconfig.json",
        r#"{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"], "@root/*": ["src/*"] } } }"#,
    );
    write_file(
        root,
        "packages/web/src/feature.ts",
        "export function feature() { return 2; }\n",
    );
    write_file(
        root,
        "packages/web/src/page.ts",
        "import { feature } from \"@/feature\";\nexport function page() { return feature(); }\n",
    );

    // Nested Go module workspace member.
    write_file(root, "go.mod", "module example.com/root\n\ngo 1.22\n");
    write_file(
        root,
        "pkg/rootutil/util.go",
        "package rootutil\n\nfunc RootHelper() int { return 1 }\n",
    );
    write_file(
        root,
        "rootmain.go",
        "package main\n\nimport \"example.com/root/pkg/rootutil\"\n\nfunc RootUse() int { return rootutil.RootHelper() }\n",
    );
    write_file(root, "services/api/go.mod", "module example.com/api\n\ngo 1.22\n");
    write_file(
        root,
        "services/api/pkg/util/util.go",
        "package util\n\nfunc ApiHelper() int { return 2 }\n",
    );
    write_file(
        root,
        "services/api/main.go",
        "package main\n\nimport \"example.com/api/pkg/util\"\n\nfunc Use() int { return util.ApiHelper() }\n",
    );

    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert!(summary.errors.is_empty(), "{:?}", summary.errors);

    // Each file uses its nearest tsconfig paths mapping.
    let root_shared = node_id_in_file(&db, "shared", "function", "root-src/shared.ts");
    let web_feature = node_id_in_file(&db, "feature", "function", "packages/web/src/feature.ts");
    let root_app = node_id_in_file(&db, "rootApp", "function", "src/app.ts");
    let page = node_id_in_file(&db, "page", "function", "packages/web/src/page.ts");
    assert_eq!(edge_conf(&db, &root_app, &root_shared, "calls"), Some(0.9));
    assert_eq!(edge_conf(&db, &page, &web_feature, "calls"), Some(0.9));

    // Each Go file resolves imports against its nearest go.mod module.
    let root_helper = node_id_in_file(&db, "RootHelper", "function", "pkg/rootutil/util.go");
    let root_use = node_id_in_file(&db, "RootUse", "function", "rootmain.go");
    assert_eq!(edge_conf(&db, &root_use, &root_helper, "calls"), Some(0.9));
    let api_helper = node_id_in_file(&db, "ApiHelper", "function", "services/api/pkg/util/util.go");
    let api_use = node_id_in_file(&db, "Use", "function", "services/api/main.go");
    assert_eq!(edge_conf(&db, &api_use, &api_helper, "calls"), Some(0.9));
}

#[test]
fn import_resolver_unit_cases() {
    use resolve::{normalize_rel_path, ImportResolver};
    use std::collections::HashSet;

    let files: HashSet<String> = [
        "src/index.ts",
        "src/app.ts",
        "src/lib/index.tsx",
        "src/lib/util.js",
        "src/lib/legacy.tsx",
        "src/util.ts",
        "src/data.json",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let r = ImportResolver::new(files, Path::new("/nonexistent-root-for-test"));

    assert_eq!(r.resolve("./util", "src/app.ts").as_deref(), Some("src/util.ts"));
    assert_eq!(r.resolve("./lib", "src/app.ts").as_deref(), Some("src/lib/index.tsx"));
    assert_eq!(r.resolve("./lib/util", "src/app.ts").as_deref(), Some("src/lib/util.js"));
    assert_eq!(r.resolve("./lib/util.js", "src/app.ts").as_deref(), Some("src/lib/util.js"));
    // TS ESM style: .js -> .ts / .tsx, .jsx -> .tsx
    assert_eq!(r.resolve("./util.js", "src/app.ts").as_deref(), Some("src/util.ts"));
    assert_eq!(r.resolve("./lib/legacy.js", "src/app.ts").as_deref(), Some("src/lib/legacy.tsx"));
    assert_eq!(r.resolve("../src/lib/util", "src/app.ts").as_deref(), Some("src/lib/util.js"));
    assert_eq!(r.resolve("/src/lib/util", "src/app.ts").as_deref(), Some("src/lib/util.js"));
    assert_eq!(r.resolve("./missing", "src/app.ts"), None);
    assert_eq!(r.resolve("../../outside", "src/app.ts"), None);
    assert_eq!(r.resolve("react", "src/app.ts"), None);
    assert_eq!(r.resolve("./lib/util", "root.ts"), None);

    // tsconfig paths + baseUrl.
    let files2: HashSet<String> = ["src/components/button.tsx", "src/utils/format.ts", "src/main.ts"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let r2 = ImportResolver::with_config(
        files2,
        "src",
        true,
        vec![
            ("@/*".into(), vec!["*".into()]),
            ("@components/*".into(), vec!["components/*".into()]),
            ("exact".into(), vec!["utils/format.ts".into()]),
        ],
    );
    assert_eq!(r2.resolve("@components/button", "src/main.ts").as_deref(), Some("src/components/button.tsx"));
    assert_eq!(r2.resolve("@/utils/format", "src/main.ts").as_deref(), Some("src/utils/format.ts"));
    assert_eq!(r2.resolve("exact", "src/main.ts").as_deref(), Some("src/utils/format.ts"));
    assert_eq!(r2.resolve("utils/format", "src/main.ts").as_deref(), Some("src/utils/format.ts"));
    assert_eq!(r2.resolve("components/button", "src/main.ts").as_deref(), Some("src/components/button.tsx"));
    assert_eq!(r2.resolve("nope", "src/main.ts"), None);

    assert_eq!(normalize_rel_path("a/b/../c/./d"), Some("a/c/d".to_string()));
    assert_eq!(normalize_rel_path("../a"), None);
    assert_eq!(normalize_rel_path("a//b/"), Some("a/b".to_string()));
}

// ---------------------------------------------------------------------------
// JS / JSX / TSX extractors
// ---------------------------------------------------------------------------

#[test]
fn javascript_commonjs_require_and_class_fields() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(
        root,
        "lib/format.js",
        "export function upper(s) {\n  return s.toUpperCase();\n}\n",
    );
    write_file(
        root,
        "lib/legacy.js",
        r#"const { upper } = require("./format");

class Formatter {
  prefix = "User";
  format = (name) => `${this.prefix}: ${upper(name)}`;
  run(name) {
    return this.format(name);
  }
}

function shout(name) {
  return upper(name) + "!";
}

module.exports = { Formatter, shout };
"#,
    );
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 2, "errors: {:?}", summary.errors);

    let formatter = node_id_in_file(&db, "Formatter", "class", "lib/legacy.js");
    let prefix = node_id_in_file(&db, "Formatter.prefix", "property", "lib/legacy.js");
    let format = node_id_in_file(&db, "Formatter.format", "property", "lib/legacy.js");
    let run = node_id_in_file(&db, "Formatter.run", "method", "lib/legacy.js");
    let shout = node_id_in_file(&db, "shout", "function", "lib/legacy.js");
    let upper = node_id_in_file(&db, "upper", "function", "lib/format.js");

    let f_legacy = node_id_in_file(&db, "lib/legacy.js", "file", "lib/legacy.js");
    let f_format = node_id_in_file(&db, "lib/format.js", "file", "lib/format.js");
    assert_eq!(edge_conf(&db, &f_legacy, &f_format, "imports"), Some(1.0));
    assert_eq!(edge_conf(&db, &formatter, &prefix, "contains"), Some(1.0));
    assert_eq!(edge_conf(&db, &formatter, &format, "contains"), Some(1.0));
    assert_eq!(edge_conf(&db, &formatter, &run, "contains"), Some(1.0));
    // Arrow class field calls imported (require-bound) function.
    assert_eq!(edge_conf(&db, &format, &upper, "calls"), Some(0.9));
    // `this.format(name)` resolves to the same-file class method/property.
    assert_eq!(edge_conf(&db, &run, &format, "calls"), Some(0.9));
    // Destructured require binding resolves `upper`.
    assert_eq!(edge_conf(&db, &shout, &upper, "calls"), Some(0.9));

    // Only String.toUpperCase is unresolved.
    let c = conn(&db);
    let failed: Vec<String> = {
        let mut stmt = c
            .prepare("SELECT reference_name FROM unresolved_refs WHERE status = 'failed' ORDER BY reference_name")
            .unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.map(|r| r.unwrap()).collect()
    };
    assert_eq!(failed, vec!["toUpperCase".to_string()]);
    let _ = formatter;
}

#[test]
fn tsx_jsx_component_references() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(
        root,
        "src/components/Header.tsx",
        "export function Header({ title }: { title: string }) {\n  return <h1>{title}</h1>;\n}\n",
    );
    write_file(
        root,
        "src/App.tsx",
        r#"import { Header } from "./components/Header";

export function App() {
  const [count, setCount] = useState(0);
  return (
    <div className="app">
      <Header title={count} />
      <button onClick={() => setCount(count + 1)}>Click</button>
    </div>
  );
}
"#,
    );
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 2, "errors: {:?}", summary.errors);
    let app = node_id_in_file(&db, "App", "function", "src/App.tsx");
    let header = node_id_in_file(&db, "Header", "function", "src/components/Header.tsx");
    // JSX component usage resolves as a `references` edge to the imported component.
    assert_eq!(edge_conf(&db, &app, &header, "references"), Some(0.9));
    let detail = get_node(&db, root, &app).unwrap();
    assert_eq!(detail.node.language, "tsx");
    assert!(detail.node.is_exported);
    assert!(!detail.node.is_async);
    // External React hooks remain unresolved (failed), not panicking.
    let c = conn(&db);
    let failed: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM unresolved_refs WHERE status = 'failed' AND reference_name IN ('useState', 'setCount')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(failed, 2);
}

#[test]
fn extractor_async_namespaces_duplicates_and_anonymous_default() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(
        root,
        "src/feature.ts",
        r#"/** Adds numbers. */
export async function fetchData<T>(url: string): Promise<T> {
  return helper(url);
}

function helper(x: string): Promise<never> {
  throw new Error(x);
}

export namespace MathNS {
  export function add(a: number, b: number): number {
    return sub(a, -b);
  }
  function sub(a: number, b: number): number {
    return a - b;
  }
  export class Counter {
    inc(): void {
      this.bump();
    }
    bump(): void {}
  }
}

export const { first, second: renamed } = { first: 1, second: 2 };

class Box {
  get value(): number {
    return 1;
  }
  set value(v: number) {
    void v;
  }
}

export default class {
  run(): void {
    this.work();
  }
  work(): void {}
}
"#,
    );
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 1, "errors: {:?}", summary.errors);

    let fetch = node_id_in_file(&db, "fetchData", "function", "src/feature.ts");
    let helper = node_id_in_file(&db, "helper", "function", "src/feature.ts");
    assert_eq!(edge_conf(&db, &fetch, &helper, "calls"), Some(0.9));
    let detail = get_node(&db, root, &fetch).unwrap();
    assert!(detail.node.is_async);
    assert!(detail.node.is_exported);
    assert_eq!(detail.node.docstring.as_deref(), Some("Adds numbers."));
    assert_eq!(
        detail.node.signature.as_deref(),
        Some("async function fetchData<T>(url: string): Promise<T>")
    );

    // Type parameters (T) and built-in generic types (Promise) are not emitted as refs.
    {
        let c = conn(&db);
        let bad_refs: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM unresolved_refs WHERE reference_name IN ('T', 'Promise')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(bad_refs, 0);
        let failed: Vec<String> = {
            let mut stmt = c.prepare("SELECT reference_name FROM unresolved_refs WHERE status = 'failed'").unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        // Only the built-in Error constructor stays unresolved.
        assert_eq!(failed, vec!["Error".to_string()]);
    }

    // Namespace with exported and private members; consumes edges from namespace to members.
    let ns = node_id_in_file(&db, "MathNS", "namespace", "src/feature.ts");
    let add = node_id_in_file(&db, "MathNS.add", "function", "src/feature.ts");
    let sub = node_id_in_file(&db, "MathNS.sub", "function", "src/feature.ts");
    let ns_detail = get_node(&db, root, &ns).unwrap();
    assert!(ns_detail.outgoing.iter().any(|r| r.edge.kind == "contains" && r.node.id == add));
    assert!(ns_detail.outgoing.iter().any(|r| r.edge.kind == "contains" && r.node.id == sub));
    let add_detail = get_node(&db, root, &add).unwrap();
    assert!(add_detail.node.is_exported);
    assert!(add_detail.incoming.iter().any(|r| r.edge.kind == "contains" && r.node.id == ns));
    assert!(add_detail.incoming.iter().any(|r| r.edge.kind == "exports" && r.node.kind == "file"));
    let sub_detail = get_node(&db, root, &sub).unwrap();
    assert!(!sub_detail.node.is_exported);
    assert_eq!(edge_conf(&db, &add, &sub, "calls"), Some(0.9));
    // `this.bump()` inside a class nested in a namespace resolves via its qualified class name.
    let counter_inc = node_id_in_file(&db, "MathNS.Counter.inc", "method", "src/feature.ts");
    let counter_bump = node_id_in_file(&db, "MathNS.Counter.bump", "method", "src/feature.ts");
    assert_eq!(edge_conf(&db, &counter_inc, &counter_bump, "calls"), Some(0.9));

    // Destructured const declaration exports both bound names.
    let first = node_id_in_file(&db, "first", "constant", "src/feature.ts");
    let renamed = node_id_in_file(&db, "renamed", "constant", "src/feature.ts");
    assert!(get_node(&db, root, &first).unwrap().node.is_exported);
    assert!(get_node(&db, root, &renamed).unwrap().node.is_exported);

    // Duplicate method names (get/set) get disambiguated qualified names and distinct ids.
    let v1 = node_id_in_file(&db, "Box.value", "method", "src/feature.ts");
    let v2 = node_id_in_file(&db, "Box.value#2", "method", "src/feature.ts");
    assert_ne!(v1, v2);
    assert_eq!(get_node(&db, root, &v2).unwrap().node.name, "value");

    // Anonymous default class: named "default", exported, and this.work() resolves.
    let anon = node_id_in_file(&db, "default", "class", "src/feature.ts");
    let run = node_id_in_file(&db, "default.run", "method", "src/feature.ts");
    let work = node_id_in_file(&db, "default.work", "method", "src/feature.ts");
    assert!(get_node(&db, root, &anon).unwrap().node.is_exported);
    assert_eq!(edge_conf(&db, &run, &work, "calls"), Some(0.9));
}

// ---------------------------------------------------------------------------
// Walker
// ---------------------------------------------------------------------------

#[test]
fn walker_skips_ignored_hidden_and_oversized_files() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(root, ".gitignore", "ignored.ts\nsrc/generated.ts\nignored_dir/\n");
    write_file(root, "src/a.ts", "export const a = 1;\n");
    write_file(root, "src/b.tsx", "export const b = 2;\n");
    write_file(root, "src/c.js", "export const c = 3;\n");
    write_file(root, "src/d.jsx", "export const d = 4;\n");
    write_file(root, "src/e.mjs", "export const e = 5;\n");
    write_file(root, "src/f.cjs", "module.exports = 6;\n");
    write_file(root, "src/types.d.ts", "export declare const t: number;\n");
    write_file(root, "src/big.ts", &format!("export const big = \"{}\";\n", "x".repeat(1024 * 1024 + 10)));
    write_file(root, "ignored.ts", "export const ig = 1;\n");
    write_file(root, "src/generated.ts", "export const g = 1;\n");
    write_file(root, "ignored_dir/x.ts", "export const x = 1;\n");
    write_file(root, "node_modules/m/index.js", "module.exports = 1;\n");
    write_file(root, "dist/d.js", "export const d = 1;\n");
    write_file(root, "build/b.js", "export const b = 1;\n");
    write_file(root, "target/t.ts", "export const t = 1;\n");
    write_file(root, ".git/config.ts", "export const git = 1;\n");
    write_file(root, ".next/n.ts", "export const n = 1;\n");
    write_file(root, "coverage/c.ts", "export const c = 1;\n");
    write_file(root, ".codegraph/cg.ts", "export const cg = 1;\n");
    write_file(root, ".hidden/h.ts", "export const h = 1;\n");
    write_file(root, "src/readme.md", "# not source\n");
    write_file(root, "src/data.json", "{}\n");

    let options = IndexOptions::default();
    assert_eq!(options.max_file_size, 1024 * 1024);
    let outcome = walker::walk_project(root, &options).unwrap();
    let found: Vec<(&str, &str)> = outcome
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.language.as_str()))
        .collect();
    assert_eq!(
        found,
        vec![
            ("src/a.ts", "typescript"),
            ("src/b.tsx", "tsx"),
            ("src/c.js", "javascript"),
            ("src/d.jsx", "jsx"),
            ("src/e.mjs", "javascript"),
            ("src/f.cjs", "javascript"),
        ]
    );
    assert_eq!(outcome.skipped, 2, "types.d.ts + big.ts");
    assert!(outcome.files.iter().all(|f| f.abs_path.is_absolute()));
    assert!(outcome.files.iter().all(|f| f.mtime > 0));
    assert_eq!(outcome.files[0].size, fs::metadata(root.join("src/a.ts")).unwrap().len());

    // Custom max file size.
    let small = IndexOptions { max_file_size: 10 };
    let outcome = walker::walk_project(root, &small).unwrap();
    assert!(outcome.files.len() <= 6);
    assert!(outcome.skipped >= 6);

    // Language helpers.
    assert_eq!(walker::language_for_path("x/y.ts"), Some("typescript"));
    assert_eq!(walker::language_for_path("x/y.d.ts"), None);
    assert_eq!(walker::language_for_path("x/y.d.mts"), None);
    assert_eq!(walker::language_for_path("x/y.jsx"), Some("jsx"));
    assert_eq!(walker::language_for_path("x/y.mjs"), Some("javascript"));
    assert_eq!(walker::language_for_path("x/y.css"), None);

    // Missing root errors.
    assert!(walker::walk_project(Path::new("/definitely/not/here"), &options).is_err());
}

// ---------------------------------------------------------------------------
// Wire model serialization
// ---------------------------------------------------------------------------

#[test]
fn wire_structs_serialize_camel_case_with_nulls() {
    use serde_json::json;

    let progress = IndexProgress {
        phase: "extracting".into(),
        current: 1,
        total: 2,
        current_file: None,
        message: Some("Extracting".into()),
    };
    assert_eq!(
        serde_json::to_value(&progress).unwrap(),
        json!({
            "phase": "extracting",
            "current": 1,
            "total": 2,
            "currentFile": null,
            "message": "Extracting"
        })
    );

    let summary = IndexSummary {
        files_indexed: 1,
        files_skipped: 0,
        nodes: 2,
        edges: 3,
        unresolved: 4,
        duration_ms: 5,
        errors: vec![],
    };
    let v = serde_json::to_value(&summary).unwrap();
    assert_eq!(v["filesIndexed"], 1);
    assert_eq!(v["filesSkipped"], 0);
    assert_eq!(v["durationMs"], 5);

    let node = NodeRef {
        id: "n1".into(),
        kind: "function".into(),
        name: "f".into(),
        qualified_name: "f".into(),
        file_path: "a.ts".into(),
        start_line: 1,
        end_line: 2,
        signature: None,
        is_exported: true,
    };
    let v = serde_json::to_value(&node).unwrap();
    assert_eq!(v["qualifiedName"], "f");
    assert_eq!(v["filePath"], "a.ts");
    assert_eq!(v["startLine"], 1);
    assert_eq!(v["signature"], serde_json::Value::Null);
    assert_eq!(v["isExported"], true);

    let edge = EdgeInfo {
        source: "a".into(),
        target: "b".into(),
        kind: "calls".into(),
        line: Some(3),
        column: None,
        confidence: 0.9,
        provenance: "tree-sitter".into(),
    };
    let v = serde_json::to_value(&edge).unwrap();
    assert_eq!(v["column"], serde_json::Value::Null);
    assert_eq!(v["line"], 3);

    let detail = NodeDetail {
        node: NodeInfo {
            id: "n1".into(),
            kind: "function".into(),
            name: "f".into(),
            qualified_name: "f".into(),
            file_path: "a.ts".into(),
            start_line: 1,
            end_line: 2,
            signature: None,
            is_exported: true,
            language: "typescript".into(),
            docstring: None,
            start_column: 1,
            end_column: 1,
            is_async: false,
            updated_at: 10,
        },
        code: "".into(),
        file_node_id: None,
        incoming: vec![],
        outgoing: vec![],
    };
    let v = serde_json::to_value(&detail).unwrap();
    assert_eq!(v["fileNodeId"], serde_json::Value::Null);
    assert_eq!(v["node"]["startColumn"], 1);
    assert_eq!(v["node"]["endColumn"], 1);
    assert_eq!(v["node"]["isAsync"], false);
    assert_eq!(v["node"]["updatedAt"], 10);
    assert_eq!(v["node"]["docstring"], serde_json::Value::Null);

    let map = get_map_from_json();
    let v = serde_json::to_value(&map).unwrap();
    assert_eq!(v["totalFiles"], 1);
    assert_eq!(v["excludedUncertain"], 0);
    let module = serde_json::to_value(ModuleNode {
        id: "mod:a".into(),
        label: "a".into(),
        path: "a".into(),
        file_count: 1,
        symbol_count: 2,
        dependents: 3,
        files: vec![FileRef { path: "a/x.ts".into(), name: "x.ts".into() }],
    })
    .unwrap();
    assert_eq!(module["fileCount"], 1);
    assert_eq!(module["symbolCount"], 2);
    assert_eq!(module["files"][0]["path"], "a/x.ts");

    let stats = GraphStats {
        files: 1,
        nodes: 2,
        edges: 3,
        nodes_by_kind: BTreeMap::from([("file".to_string(), 1usize)]),
        edges_by_kind: BTreeMap::new(),
        last_indexed_at: None,
        db_size_bytes: 10,
    };
    let v = serde_json::to_value(&stats).unwrap();
    assert_eq!(v["nodesByKind"]["file"], 1);
    assert_eq!(v["lastIndexedAt"], serde_json::Value::Null);
    assert_eq!(v["dbSizeBytes"], 10);

    let impact = ImpactResult {
        root: node.clone(),
        direction: "incoming".into(),
        nodes: vec![ImpactNode { node: node.clone(), depth: 1 }],
        edges: vec![edge.clone()],
        truncated: false,
    };
    let v = serde_json::to_value(&impact).unwrap();
    assert_eq!(v["root"]["id"], "n1");
    assert_eq!(v["nodes"][0]["depth"], 1);

    let path = PathResult {
        from: node.clone(),
        to: node.clone(),
        nodes: vec![node.clone()],
        edges: vec![edge.clone()],
    };
    assert!(serde_json::to_value(&path).unwrap()["nodes"].is_array());

    let hit = SearchHit { node: node.clone(), score: 9.5 };
    assert_eq!(serde_json::to_value(&hit).unwrap()["score"], 9.5);

    let related = RelatedEdge { edge, node };
    assert_eq!(serde_json::to_value(&related).unwrap()["node"]["id"], "n1");

    let source = SourceCode {
        path: "a.ts".into(),
        content: "x".into(),
        language: "typescript".into(),
        start_line: 1,
        end_line: 1,
        total_lines: 1,
    };
    assert_eq!(serde_json::to_value(&source).unwrap()["totalLines"], 1);

    let tree = FileTreeNode {
        path: "a".into(),
        name: "a".into(),
        is_dir: true,
        children: vec![],
        node_count: 0,
    };
    let v = serde_json::to_value(&tree).unwrap();
    assert_eq!(v["isDir"], true);
    assert_eq!(v["nodeCount"], 0);

    // Round-trip deserialization.
    let back: IndexProgress = serde_json::from_value(serde_json::to_value(&progress).unwrap()).unwrap();
    assert_eq!(back, progress);
}

fn get_map_from_json() -> MapPayload {
    MapPayload {
        root: "".into(),
        depth: 2,
        modules: vec![ModuleNode {
            id: "mod:a".into(),
            label: "a".into(),
            path: "a".into(),
            file_count: 1,
            symbol_count: 2,
            dependents: 0,
            files: vec![FileRef { path: "a/x.ts".into(), name: "x.ts".into() }],
        }],
        links: vec![ModuleLink {
            source: "mod:a".into(),
            target: "mod:b".into(),
            count: 1,
            declared: 1,
            kinds: BTreeMap::from([("imports".to_string(), 1usize)]),
            pairs: vec![ModulePair { from: "x".into(), to: "y".into(), kind: "imports".into() }],
        }],
        total_files: 1,
        excluded_uncertain: 0,
    }
}

#[test]
fn jsonc_stripper_handles_comments_and_trailing_commas() {
    // strip_jsonc is private to resolve; exercise it through tsconfig loading behavior.
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    // Trailing comma + URL-like string containing "//" must survive.
    write_file(
        root,
        "tsconfig.json",
        r#"{
  // line comment
  "compilerOptions": {
    "baseUrl": "src", /* block */
    "paths": {
      "alias/*": ["lib/*"],
    },
  },
}
"#,
    );
    write_file(root, "src/lib/thing.ts", "export const thing = 1;\n");
    write_file(root, "src/main.ts", "import { thing } from \"alias/thing\";\nexport const use = thing;\n");
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.unresolved, 0, "errors: {:?}", summary.errors);
    let f_main = node_id_in_file(&db, "src/main.ts", "file", "src/main.ts");
    let f_thing = node_id_in_file(&db, "src/lib/thing.ts", "file", "src/lib/thing.ts");
    assert_eq!(edge_conf(&db, &f_main, &f_thing, "imports"), Some(1.0));
}

// ---------------------------------------------------------------------------
// Entry points & entry paths
// ---------------------------------------------------------------------------

#[test]
fn entry_points_and_paths_follow_call_flow_from_top_level_and_tests() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(
        root,
        "src/leaf.ts",
        r#"export function leaf(): number {
  return 42;
}
"#,
    );
    write_file(
        root,
        "src/run.ts",
        r#"import { leaf } from "./leaf";

export function run(): number {
  return leaf();
}
"#,
    );
    write_file(
        root,
        "src/start.ts",
        r#"import { run } from "./run";

export function start(): number {
  return run();
}
"#,
    );
    write_file(
        root,
        "src/main.ts",
        r#"import { start } from "./start";

start();
"#,
    );
    write_file(
        root,
        "tests/run.test.ts",
        r#"import { run } from "../src/run";

run();
"#,
    );
    write_file(
        root,
        "src/standalone.ts",
        r#"export function standalone(): number {
  return 7;
}
"#,
    );

    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 6, "errors: {:?}", summary.errors);
    assert_eq!(summary.unresolved, 0, "errors: {:?}", summary.errors);

    let f_main = node_id_in_file(&db, "src/main.ts", "file", "src/main.ts");
    let f_run = node_id_in_file(&db, "src/run.ts", "file", "src/run.ts");
    let f_test = node_id_in_file(&db, "tests/run.test.ts", "file", "tests/run.test.ts");
    let start = node_id_in_file(&db, "start", "function", "src/start.ts");
    let run = node_id_in_file(&db, "run", "function", "src/run.ts");
    let leaf = node_id_in_file(&db, "leaf", "function", "src/leaf.ts");
    let standalone = node_id_in_file(&db, "standalone", "function", "src/standalone.ts");

    // --- get_file_node ---
    let file_node = get_file_node(&db, "src/run.ts").unwrap().unwrap();
    assert_eq!(file_node.id, f_run);
    assert_eq!(file_node.kind, "file");
    assert_eq!(file_node.file_path, "src/run.ts");
    // Normalization: backslashes and leading "./".
    assert_eq!(get_file_node(&db, "./src/run.ts").unwrap().unwrap().id, f_run);
    assert_eq!(get_file_node(&db, r"src\run.ts").unwrap().unwrap().id, f_run);
    assert!(get_file_node(&db, "src/missing.ts").unwrap().is_none());
    assert!(get_file_node(&db, "").unwrap().is_none());

    // --- get_entry_points ---
    let payload = get_entry_points(&db, 8).unwrap();
    let top_main = payload
        .top_level
        .iter()
        .find(|e| e.node.id == f_main)
        .unwrap_or_else(|| panic!("src/main.ts missing from topLevel: {:?}", payload.top_level));
    assert!(top_main.call_count >= 1);
    assert_eq!(top_main.call_count, 1);
    assert_eq!(top_main.reaches, 3, "start, run, leaf reachable from main.ts");
    assert_eq!(payload.top_level[0].node.id, f_main);

    let test_entry = payload
        .tests
        .iter()
        .find(|e| e.node.id == f_test)
        .unwrap_or_else(|| panic!("tests/run.test.ts missing from tests: {:?}", payload.tests));
    assert_eq!(test_entry.call_count, 1);
    assert_eq!(test_entry.reaches, 2, "run and leaf reachable from the test file");
    assert_eq!(payload.tests.len(), 1);

    let run_hub = payload
        .hubs
        .iter()
        .find(|h| h.node.id == run)
        .unwrap_or_else(|| panic!("run missing from hubs: {:?}", payload.hubs));
    assert_eq!(run_hub.dependents, 2, "called by start and the test file");
    assert_eq!(payload.hubs[0].node.id, run);
    let leaf_hub = payload.hubs.iter().find(|h| h.node.id == leaf).unwrap();
    assert_eq!(leaf_hub.dependents, 1);
    assert!(payload.hubs.iter().all(|h| h.node.kind != "file"));

    // Limit applies to all three sections.
    let limited = get_entry_points(&db, 1).unwrap();
    assert_eq!(limited.top_level.len(), 1);
    assert_eq!(limited.tests.len(), 1);
    assert_eq!(limited.hubs.len(), 1);

    // --- get_entry_paths for leaf ---
    let paths = get_entry_paths(&db, &leaf, 6).unwrap();
    assert_eq!(paths.len(), 2, "paths: {paths:?}");
    let test_path = paths
        .iter()
        .find(|p| p.entry.id == f_test)
        .unwrap_or_else(|| panic!("missing test entry path: {paths:?}"));
    assert_eq!(test_path.root_kind, "test");
    assert_eq!(test_path.path.from.id, f_test);
    assert_eq!(test_path.path.to.id, leaf);
    assert_eq!(
        test_path.path.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
        vec![f_test.as_str(), run.as_str(), leaf.as_str()]
    );
    let top_path = paths
        .iter()
        .find(|p| p.entry.id == f_main)
        .unwrap_or_else(|| panic!("missing top-level entry path: {paths:?}"));
    assert_eq!(top_path.root_kind, "top-level");
    assert_eq!(top_path.path.from.id, f_main);
    assert_eq!(top_path.path.to.id, leaf);
    assert_eq!(
        top_path.path.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
        vec![f_main.as_str(), start.as_str(), run.as_str(), leaf.as_str()]
    );

    for p in &paths {
        assert!(["test", "top-level", "root"].contains(&p.root_kind.as_str()));
        assert_eq!(p.path.from.id, p.entry.id);
        assert_eq!(p.path.nodes.first().map(|n| &n.id), Some(&p.entry.id));
        assert_eq!(p.path.nodes.last().map(|n| n.id.as_str()), Some(leaf.as_str()));
        assert_eq!(p.path.edges.len(), p.path.nodes.len() - 1);
        for (i, edge) in p.path.edges.iter().enumerate() {
            assert_eq!(edge.source, p.path.nodes[i].id);
            assert_eq!(edge.target, p.path.nodes[i + 1].id);
            assert!(["calls", "references", "instantiates"].contains(&edge.kind.as_str()));
        }
    }
    // Sorting: test before top-level before root; then path length asc, then name.
    let rank = |kind: &str| match kind {
        "test" => 0u8,
        "top-level" => 1,
        _ => 2,
    };
    for pair in paths.windows(2) {
        let ra = rank(&pair[0].root_kind);
        let rb = rank(&pair[1].root_kind);
        assert!(ra <= rb, "root kind order violated: {paths:?}");
        if ra == rb {
            let la = pair[0].path.edges.len();
            let lb = pair[1].path.edges.len();
            assert!(la < lb || (la == lb && pair[0].entry.name <= pair[1].entry.name));
        }
    }

    // max_paths == 0 falls back to the default (6); explicit limit is respected.
    assert_eq!(get_entry_paths(&db, &leaf, 0).unwrap().len(), 2);
    let one = get_entry_paths(&db, &leaf, 1).unwrap();
    assert_eq!(one.len(), 1);
    assert_eq!(one[0].entry.id, f_test, "shortest/test path wins first");

    // Standalone uncalled function is its own single root entry.
    let standalone_paths = get_entry_paths(&db, &standalone, 6).unwrap();
    assert_eq!(standalone_paths.len(), 1);
    let sp = &standalone_paths[0];
    assert_eq!(sp.entry.id, standalone);
    assert_eq!(sp.root_kind, "root");
    assert_eq!(sp.path.from.id, standalone);
    assert_eq!(sp.path.to.id, standalone);
    assert_eq!(sp.path.nodes.len(), 1);
    assert_eq!(sp.path.nodes[0].id, standalone);
    assert!(sp.path.edges.is_empty());

    // A file node target yields a single zero-length top-level entry.
    let main_paths = get_entry_paths(&db, &f_main, 6).unwrap();
    assert_eq!(main_paths.len(), 1);
    assert_eq!(main_paths[0].entry.id, f_main);
    assert_eq!(main_paths[0].root_kind, "top-level");
    assert_eq!(main_paths[0].path.nodes.len(), 1);
    assert!(main_paths[0].path.edges.is_empty());

    // Test target files classify as "test".
    let test_file_paths = get_entry_paths(&db, &f_test, 6).unwrap();
    assert_eq!(test_file_paths.len(), 1);
    assert_eq!(test_file_paths[0].root_kind, "test");

    // Nonexistent target -> empty vec, not an error.
    assert!(get_entry_paths(&db, "does-not-exist", 6).unwrap().is_empty());

    // Wire shape of the new structs.
    let v = serde_json::to_value(&get_entry_points(&db, 8).unwrap()).unwrap();
    assert!(v["topLevel"].is_array());
    assert!(v["tests"].is_array());
    assert!(v["hubs"][0]["dependents"].is_number());
    assert!(v["topLevel"][0]["callCount"].is_number());
    assert!(v["topLevel"][0]["reaches"].is_number());
    let v = serde_json::to_value(&paths[0]).unwrap();
    assert!(v["entry"]["id"].is_string());
    assert!(v["rootKind"].is_string());
    assert!(v["path"]["nodes"].is_array());
}

// ---------------------------------------------------------------------------
// Call flow
// ---------------------------------------------------------------------------

#[test]
fn call_flow_branches_cycles_instantiates_and_caps() {
    use std::collections::HashSet;

    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    write_file(
        root,
        "src/flow.ts",
        r#"export interface FlowType {
  value: number;
}

export class Widget {
  label = "w";
}

export function start(): number {
  return alpha() + beta();
}

export function alpha(): number {
  return leaf();
}

export function beta(): number {
  return leaf() + gamma();
}

export function gamma(): number {
  return start();
}

export function leaf(): number {
  return 1;
}

export function annotate(input: FlowType): number {
  return input.value;
}

export function makeWidget(): void {
  new Widget();
}
"#,
    );
    write_file(
        root,
        "src/main.ts",
        r#"import { start, FlowType } from "./flow";

const config: FlowType = { value: 1 };

start();
"#,
    );

    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 2, "errors: {:?}", summary.errors);
    assert_eq!(summary.unresolved, 0, "errors: {:?}", summary.errors);

    let start = node_id_in_file(&db, "start", "function", "src/flow.ts");
    let alpha = node_id_in_file(&db, "alpha", "function", "src/flow.ts");
    let beta = node_id_in_file(&db, "beta", "function", "src/flow.ts");
    let gamma = node_id_in_file(&db, "gamma", "function", "src/flow.ts");
    let leaf = node_id_in_file(&db, "leaf", "function", "src/flow.ts");
    let flow_type = node_id_in_file(&db, "FlowType", "interface", "src/flow.ts");
    let widget = node_id_in_file(&db, "Widget", "class", "src/flow.ts");
    let annotate = node_id_in_file(&db, "annotate", "function", "src/flow.ts");
    let make_widget = node_id_in_file(&db, "makeWidget", "function", "src/flow.ts");
    let main_file = node_id_in_file(&db, "src/main.ts", "file", "src/main.ts");
    let flow_file = node_id_in_file(&db, "src/flow.ts", "file", "src/flow.ts");

    // Non-call edges exist in the graph but must not be traversed by call flow.
    assert_eq!(edge_conf(&db, &main_file, &flow_file, "imports"), Some(1.0));
    assert_eq!(edge_conf(&db, &annotate, &flow_type, "references"), Some(0.9));
    assert_eq!(edge_conf(&db, &make_widget, &widget, "instantiates"), Some(0.9));

    let node_pairs = |flow: &CallFlowPayload| -> Vec<(String, usize)> {
        flow.nodes.iter().map(|n| (n.node.id.clone(), n.depth)).collect()
    };
    let edge_triples = |flow: &CallFlowPayload| -> Vec<(String, String, String)> {
        flow.edges
            .iter()
            .map(|e| (e.source.clone(), e.target.clone(), e.kind.clone()))
            .collect()
    };
    let check_alignment = |flow: &CallFlowPayload| {
        let visited: HashSet<&str> = flow.nodes.iter().map(|n| n.node.id.as_str()).collect();
        assert_eq!(visited.len(), flow.nodes.len(), "duplicate node ids");
        assert_eq!(flow.nodes[0].node.id, flow.root.id, "root must be first");
        assert_eq!(flow.nodes[0].depth, 0);
        for edge in &flow.edges {
            assert!(
                visited.contains(edge.source.as_str()),
                "edge source not visited: {edge:?}"
            );
            assert!(
                visited.contains(edge.target.as_str()),
                "edge target not visited: {edge:?}"
            );
            assert!(["calls", "instantiates"].contains(&edge.kind.as_str()));
            assert_ne!(edge.source, edge.target);
            assert!(edge.line.is_some());
            assert!(edge.confidence > 0.0);
            assert_eq!(edge.provenance, "tree-sitter");
        }
        for pair in flow.edges.windows(2) {
            assert_ne!(
                (
                    &pair[0].source,
                    &pair[0].target,
                    &pair[0].kind,
                    pair[0].line,
                    pair[0].column
                ),
                (
                    &pair[1].source,
                    &pair[1].target,
                    &pair[1].kind,
                    pair[1].line,
                    pair[1].column
                ),
                "duplicate edge identity"
            );
        }
    };

    // --- depth 1 from start: only root + direct callees ---
    let flow1 = get_call_flow(&db, &start, 1, 0).unwrap();
    assert_eq!(flow1.depth, 1);
    assert_eq!(flow1.root.id, start);
    assert_eq!(
        node_pairs(&flow1),
        vec![
            (start.clone(), 0),
            (alpha.clone(), 1),
            (beta.clone(), 1),
        ]
    );
    assert!(flow1.truncated, "depth 1 cuts alpha/beta callees");
    assert_eq!(
        edge_triples(&flow1),
        vec![
            (start.clone(), alpha.clone(), "calls".into()),
            (start.clone(), beta.clone(), "calls".into()),
        ]
    );
    check_alignment(&flow1);

    // --- depth 2: leaf and gamma join; cycle edge gamma -> start is present ---
    let flow2 = get_call_flow(&db, &start, 2, 0).unwrap();
    assert_eq!(flow2.depth, 2);
    assert_eq!(
        node_pairs(&flow2),
        vec![
            (start.clone(), 0),
            (alpha.clone(), 1),
            (beta.clone(), 1),
            (gamma.clone(), 2),
            (leaf.clone(), 2),
        ]
    );
    assert!(!flow2.truncated, "only back-edge gamma->start remains at depth 2");
    assert_eq!(
        edge_triples(&flow2),
        vec![
            (alpha.clone(), leaf.clone(), "calls".into()),
            (beta.clone(), gamma.clone(), "calls".into()),
            (beta.clone(), leaf.clone(), "calls".into()),
            (gamma.clone(), start.clone(), "calls".into()),
            (start.clone(), alpha.clone(), "calls".into()),
            (start.clone(), beta.clone(), "calls".into()),
        ]
    );
    check_alignment(&flow2);
    assert_eq!(get_call_flow(&db, &start, 2, 0).unwrap(), flow2);

    // depth == 0 defaults to 3; fixture is fully explored by depth 2, no cycle loop.
    let defaulted = get_call_flow(&db, &start, 0, 0).unwrap();
    assert_eq!(defaulted.depth, 3);
    assert_eq!(defaulted.nodes, flow2.nodes);
    assert_eq!(defaulted.edges, flow2.edges);
    assert!(!defaulted.truncated);
    // Depth is clamped to 1..=6.
    assert_eq!(get_call_flow(&db, &start, 99, 0).unwrap().depth, 6);

    // --- imports/references are not followed (main file -> start only) ---
    let from_file = get_call_flow(&db, &main_file, 2, 0).unwrap();
    let file_node_ids: Vec<&str> = from_file.nodes.iter().map(|n| n.node.id.as_str()).collect();
    assert!(file_node_ids.contains(&main_file.as_str()));
    assert!(file_node_ids.contains(&start.as_str()));
    assert!(!file_node_ids.contains(&flow_file.as_str()), "imports followed");
    assert!(!file_node_ids.contains(&flow_type.as_str()), "references followed");
    assert!(from_file.edges.iter().all(|e| e.kind == "calls"));
    assert!(from_file.truncated);
    check_alignment(&from_file);

    // --- instantiates edges ARE followed ---
    let inst = get_call_flow(&db, &make_widget, 1, 0).unwrap();
    assert_eq!(
        node_pairs(&inst),
        vec![(make_widget.clone(), 0), (widget.clone(), 1)]
    );
    assert_eq!(
        edge_triples(&inst),
        vec![(make_widget.clone(), widget.clone(), "instantiates".into())]
    );
    assert!(!inst.truncated);
    check_alignment(&inst);

    // --- references-only node does not pull in the referenced interface ---
    let refs_only = get_call_flow(&db, &annotate, 3, 0).unwrap();
    assert_eq!(node_pairs(&refs_only), vec![(annotate.clone(), 0)]);
    assert!(refs_only.edges.is_empty());
    assert!(!refs_only.truncated);

    // --- max_nodes cap cuts expansion, edges stay within visited set ---
    let capped = get_call_flow(&db, &start, 2, 3).unwrap();
    assert_eq!(
        node_pairs(&capped),
        vec![
            (start.clone(), 0),
            (alpha.clone(), 1),
            (beta.clone(), 1),
        ]
    );
    assert!(capped.truncated, "node cap cuts leaf/gamma");
    assert_eq!(
        edge_triples(&capped),
        vec![
            (start.clone(), alpha.clone(), "calls".into()),
            (start.clone(), beta.clone(), "calls".into()),
        ]
    );
    check_alignment(&capped);

    // Root always fits even with max_nodes == 1, and is reported as truncated.
    let root_only = get_call_flow(&db, &start, 2, 1).unwrap();
    assert_eq!(node_pairs(&root_only), vec![(start.clone(), 0)]);
    assert!(root_only.edges.is_empty());
    assert!(root_only.truncated);
    check_alignment(&root_only);

    // --- unknown id errors ---
    let err = get_call_flow(&db, "missing-node-id", 2, 0).unwrap_err();
    assert!(err.to_string().contains("node not found: missing-node-id"));

    // --- wire shape ---
    let v = serde_json::to_value(&flow2).unwrap();
    assert_eq!(v["root"]["id"], serde_json::json!(start));
    assert_eq!(v["depth"], 2);
    assert_eq!(v["truncated"], false);
    assert_eq!(v["nodes"][0]["node"]["name"], "start");
    assert_eq!(v["nodes"][0]["depth"], 0);
    assert!(v["edges"][0]["source"].is_string());
    assert_eq!(v["edges"][0]["provenance"], "tree-sitter");
}

// ---------------------------------------------------------------------------
// Graph diff (base index vs worktree index)
// ---------------------------------------------------------------------------

const DIFF_BASE_LIB_TS: &str = r#"export function unchanged(x: number): number {
  return x + 1;
}

export function helper(): number {
  return 7;
}

export function bodyChanged(x: number): number {
  return x + 1;
}

export function sigChanged(x: number): number {
  return x;
}

export function deletedFn(x: number): number {
  return x * 2;
}

export class Widget {
  render(): string {
    return "v1";
  }

  stable(): number {
    return 1;
  }
}

export function caller(): number {
  return bodyChanged(1) + sigChanged(2);
}
"#;

const DIFF_HEAD_LIB_TS: &str = r#"export function unchanged(x: number): number {
  return x + 1;
}

export function helper(): number {
  return 7;
}

export function bodyChanged(x: number): number {
  return x + 2;
}

export function sigChanged(x: number, y?: number): number {
  return x;
}

export class Widget {
  render(): string {
    return "v2";
  }

  stable(): number {
    return 1;
  }
}

export function caller(): number {
  return bodyChanged(1) + sigChanged(2);
}
"#;

const DIFF_NEW_TS: &str = r#"import { helper, bodyChanged } from "./lib";

export function addedFn(): number {
  return helper() + bodyChanged(1);
}
"#;

const DIFF_LEGACY_TS: &str = r#"import { deletedFn } from "./lib";

export function legacyCaller(): number {
  return deletedFn(1);
}
"#;

const DIFF_EXTRA_TS: &str = r#"export function stableExtra(): number {
  return 5;
}
"#;

#[test]
fn diff_graphs_reports_symbol_changes_and_neighborhood() {
    let tmp = tempfile::tempdir().unwrap();
    let base_root = tmp.path().join("base");
    let head_root = tmp.path().join("head");
    for (path, content) in [
        ("src/lib.ts", DIFF_BASE_LIB_TS),
        (
            "src/old.ts",
            "export function removedFileFn(): number {\n  return 9;\n}\n",
        ),
        ("src/legacy.ts", DIFF_LEGACY_TS),
        ("src/extra.ts", DIFF_EXTRA_TS),
    ] {
        write_file(&base_root, path, content);
    }
    for (path, content) in [
        ("src/lib.ts", DIFF_HEAD_LIB_TS),
        ("src/new.ts", DIFF_NEW_TS),
        ("src/legacy.ts", DIFF_LEGACY_TS),
        ("src/extra.ts", DIFF_EXTRA_TS),
    ] {
        write_file(&head_root, path, content);
    }
    let base_db = tmp.path().join("base.db");
    let head_db = tmp.path().join("head.db");
    let base_summary = index_project(&base_root, &base_db, &|_| {}).unwrap();
    let head_summary = index_project(&head_root, &head_db, &|_| {}).unwrap();
    assert!(base_summary.errors.is_empty(), "{:?}", base_summary.errors);
    assert!(head_summary.errors.is_empty(), "{:?}", head_summary.errors);

    let payload = diff_graphs(&base_db, &base_root, &head_db, &head_root).unwrap();
    assert_eq!(payload.symbols.len(), 7, "symbols: {payload:?}");

    let find = |qname: &str| {
        payload
            .symbols
            .iter()
            .find(|s| s.node.qualified_name == qname)
            .unwrap_or_else(|| panic!("missing changed symbol {qname}: {payload:?}"))
    };

    // Modified body (same signature): exact counts + condensed diff with line numbers.
    let body = find("bodyChanged");
    assert_eq!(body.change, "modified");
    assert_eq!((body.additions, body.deletions), (1, 1));
    let kinds: Vec<&str> = body.diff.iter().map(|d| d.kind.as_str()).collect();
    assert_eq!(kinds, vec!["ctx", "del", "add", "ctx"]);
    assert_eq!(body.diff[0].old_line, Some(1));
    assert_eq!(body.diff[0].new_line, Some(1));
    assert_eq!(body.diff[1].old_line, Some(2));
    assert_eq!(body.diff[1].new_line, None);
    assert_eq!(body.diff[2].old_line, None);
    assert_eq!(body.diff[2].new_line, Some(2));
    assert_eq!(body.diff[3].old_line, Some(3));
    assert_eq!(body.diff[3].new_line, Some(3));
    assert!(body.diff[1].text.contains("x + 1"));
    assert!(body.diff[2].text.contains("x + 2"));

    // Signature changed, body line identical -> still modified; only 1 ctx line kept.
    let sig = find("sigChanged");
    assert_eq!(sig.change, "modified");
    assert_eq!((sig.additions, sig.deletions), (1, 1));
    assert!(sig.node.signature.as_deref().unwrap_or("").contains("y?: number"));
    let kinds: Vec<&str> = sig.diff.iter().map(|d| d.kind.as_str()).collect();
    assert_eq!(kinds, vec!["del", "add", "ctx"]);
    assert_eq!(sig.diff[0].old_line, Some(1));
    assert_eq!(sig.diff[1].new_line, Some(1));
    assert_eq!(sig.diff[2].old_line, Some(2));
    assert_eq!(sig.diff[2].new_line, Some(2));
    assert_eq!(sig.diff[2].text.trim(), "return x;");

    // Deleted function: base NodeRef, all lines deleted, additions 0.
    let deleted = find("deletedFn");
    assert_eq!(deleted.change, "deleted");
    assert_eq!((deleted.additions, deleted.deletions), (0, 3));
    assert_eq!(deleted.node.file_path, "src/lib.ts");
    assert_eq!(deleted.diff.len(), 3);
    assert!(deleted.diff.iter().all(|d| d.kind == "del" && d.new_line.is_none()));
    assert_eq!(
        deleted.diff.iter().map(|d| d.old_line).collect::<Vec<_>>(),
        vec![Some(1), Some(2), Some(3)]
    );

    // Class + method changed; unchanged method excluded.
    let widget = find("Widget");
    assert_eq!(widget.change, "modified");
    assert_eq!((widget.additions, widget.deletions), (1, 1));
    let render = find("Widget.render");
    assert_eq!(render.change, "modified");
    assert_eq!((render.additions, render.deletions), (1, 1));
    assert!(render.node.kind == "method");
    let stable = "Widget.stable";
    assert!(payload
        .symbols
        .iter()
        .all(|s| s.node.qualified_name != stable));

    // Added function in new file: head NodeRef, all lines added.
    let added = find("addedFn");
    assert_eq!(added.change, "added");
    assert_eq!((added.additions, added.deletions), (3, 0));
    assert_eq!(added.node.file_path, "src/new.ts");
    assert_eq!(added.diff.len(), 3);
    assert!(added.diff.iter().all(|d| d.kind == "add" && d.old_line.is_none()));
    assert_eq!(
        added.diff.iter().map(|d| d.new_line).collect::<Vec<_>>(),
        vec![Some(1), Some(2), Some(3)]
    );

    // Deleted file's symbol reported as deleted.
    let removed = find("removedFileFn");
    assert_eq!(removed.change, "deleted");
    assert_eq!(removed.node.file_path, "src/old.ts");
    assert_eq!((removed.additions, removed.deletions), (0, 3));
    assert!(removed.diff.iter().all(|d| d.kind == "del"));

    // Unchanged symbols are excluded.
    for qname in ["unchanged", "helper", "caller", "legacyCaller", "stableExtra"] {
        assert!(
            payload.symbols.iter().all(|s| s.node.qualified_name != qname && s.node.name != qname),
            "unchanged symbol {qname} should not be reported"
        );
    }

    // Deterministic sort by (file_path, start_line, name, id).
    for pair in payload.symbols.windows(2) {
        let a = &pair[0].node;
        let b = &pair[1].node;
        assert!(
            (&a.file_path, a.start_line, &a.name, &a.id)
                <= (&b.file_path, b.start_line, &b.name, &b.id),
            "symbols not sorted: {a:?} before {b:?}"
        );
    }

    // Neighborhood: callers/callees around changed symbols, never changed symbols themselves.
    let changed_ids: std::collections::HashSet<&str> =
        payload.symbols.iter().map(|s| s.node.id.as_str()).collect();
    assert!(
        payload.neighbors.iter().all(|n| !changed_ids.contains(n.id.as_str())),
        "neighbors must not include changed symbols"
    );
    let neighbor = |name: &str| {
        payload
            .neighbors
            .iter()
            .find(|n| n.name == name)
            .unwrap_or_else(|| panic!("missing neighbor {name}: {:?}", payload.neighbors))
    };
    let caller = neighbor("caller");
    assert_eq!(caller.kind, "function");
    assert_eq!(caller.file_path, "src/lib.ts");
    // Head NodeRef is preferred: caller moved up in head because deletedFn was removed.
    let head_caller = get_node(&head_db, &head_root, &caller.id).unwrap().node;
    let base_caller = get_node(&base_db, &base_root, &caller.id).unwrap().node;
    assert_eq!(caller.start_line, head_caller.start_line);
    assert_ne!(head_caller.start_line, base_caller.start_line);
    assert!(payload.neighbors.iter().any(|n| n.name == "helper"));
    // Base-only edge reaches legacyCaller, which still exists in head (unchanged source).
    assert!(payload.neighbors.iter().any(|n| n.name == "legacyCaller"));

    // Edges connect changed <-> neighbor and changed <-> changed.
    let node_id = |name: &str| -> String {
        payload
            .symbols
            .iter()
            .find(|s| s.node.name == name)
            .map(|s| s.node.id.clone())
            .or_else(|| payload.neighbors.iter().find(|n| n.name == name).map(|n| n.id.clone()))
            .unwrap_or_else(|| panic!("no node named {name}"))
    };
    let has_edge = |src: &str, tgt: &str, kind: &str| -> bool {
        let (s, t) = (node_id(src), node_id(tgt));
        payload
            .edges
            .iter()
            .any(|e| e.source == s && e.target == t && e.kind == kind)
    };
    assert!(has_edge("addedFn", "bodyChanged", "calls"), "changed<->changed edge");
    assert!(has_edge("addedFn", "helper", "calls"), "head edge to neighbor");
    assert!(has_edge("caller", "bodyChanged", "calls"), "caller -> changed");
    assert!(has_edge("caller", "sigChanged", "calls"), "caller -> changed (sig)");
    assert!(has_edge("legacyCaller", "deletedFn", "calls"), "base edge to neighbor");

    let allowed: std::collections::HashSet<&str> = changed_ids
        .iter()
        .copied()
        .chain(payload.neighbors.iter().map(|n| n.id.as_str()))
        .collect();
    for edge in &payload.edges {
        assert!(
            allowed.contains(edge.source.as_str()) && allowed.contains(edge.target.as_str()),
            "edge endpoint outside changed ∪ neighbors: {edge:?}"
        );
    }
    // Deterministic edge order.
    for pair in payload.edges.windows(2) {
        let a = &pair[0];
        let b = &pair[1];
        assert!(
            (&a.source, &a.target, &a.kind, a.line, a.column)
                <= (&b.source, &b.target, &b.kind, b.line, b.column),
            "edges not sorted: {a:?} before {b:?}"
        );
    }

    // Calling again yields the same payload.
    let again = diff_graphs(&base_db, &base_root, &head_db, &head_root).unwrap();
    assert_eq!(payload, again);

    // Wire shape: camelCase fields with null Option lines.
    let json = serde_json::to_value(&payload).unwrap();
    assert_eq!(json["symbols"][0]["change"], "modified");
    assert!(json["symbols"][0]["node"]["filePath"].is_string());
    let add_line = payload
        .symbols
        .iter()
        .flat_map(|s| s.diff.iter())
        .find(|d| d.kind == "add")
        .unwrap();
    let v = serde_json::to_value(add_line).unwrap();
    assert_eq!(v["oldLine"], serde_json::Value::Null);
    assert!(v["newLine"].is_number());
}

// ---------------------------------------------------------------------------
// Multi-language indexing: Python, Go, C/C++ and Rust
// ---------------------------------------------------------------------------

#[test]
fn walker_detects_python_go_cpp_and_rust_extensions() {
    assert_eq!(walker::candidate_language("a.py"), Some("python"));
    assert_eq!(walker::candidate_language("a.pyi"), Some("python"));
    assert_eq!(walker::candidate_language("a.go"), Some("go"));
    assert_eq!(walker::candidate_language("a.rs"), Some("rust"));
    assert_eq!(walker::candidate_language("a.cpp"), Some("cpp"));
    assert_eq!(walker::candidate_language("a.cc"), Some("cpp"));
    assert_eq!(walker::candidate_language("a.cxx"), Some("cpp"));
    assert_eq!(walker::candidate_language("a.hpp"), Some("cpp"));
    assert_eq!(walker::candidate_language("a.hh"), Some("cpp"));
    assert_eq!(walker::candidate_language("a.h"), Some("cpp"));
    assert_eq!(walker::candidate_language("a.c"), Some("cpp"));
    assert_eq!(walker::candidate_language("a.md"), None);
    assert_eq!(walker::candidate_language("a.ts"), Some("typescript"));

    let project = tempfile::tempdir().unwrap();
    write_file(project.path(), "app.py", "x = 1\n");
    write_file(project.path(), "app.go", "package main\n");
    write_file(project.path(), "app.rs", "fn main() {}\n");
    write_file(project.path(), "app.cpp", "int main() { return 0; }\n");
    write_file(project.path(), "app.md", "not indexed\n");
    let walk = walker::walk_project(project.path(), &IndexOptions::default()).unwrap();
    let langs: Vec<(&str, &str)> = walk.files.iter().map(|f| (f.path.as_str(), f.language.as_str())).collect();
    assert!(langs.contains(&("app.py", "python")));
    assert!(langs.contains(&("app.go", "go")));
    assert!(langs.contains(&("app.rs", "rust")));
    assert!(langs.contains(&("app.cpp", "cpp")));
    assert_eq!(walk.files.len(), 4);
}

const PY_INIT: &str = "\n";

const PY_REL: &str = r#""""Helpers."""

class Base:
    """Base class."""

    def greet(self):
        return "hello"


def helper(x):
    """Double the input."""
    return x * 2
"#;

const PY_APP: &str = r#""""Application module."""

from .rel import helper, Base
import os

MAX_SIZE = 100

def _private():
    return 1

def process(items):
    """Process items."""
    return helper(len(items))

class Greeter(Base):
    """Greets people."""

    greeting = "hi"

    def __init__(self, name):
        self.name = name

    def notify(self):
        return self.greeting

    def greet(self):
        self.notify()
        return helper(self.name)
"#;

#[test]
fn python_indexing_symbols_docs_and_resolution() {
    let project = tempfile::tempdir().unwrap();
    write_file(project.path(), "pkg/__init__.py", PY_INIT);
    write_file(project.path(), "pkg/rel.py", PY_REL);
    write_file(project.path(), "pkg/app.py", PY_APP);
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(project.path(), &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 3);

    let db = db.as_path();
    let root = project.path();

    // Module docstring lands on the file node.
    let app_file = node_id_in_file(db, "pkg/app.py", "file", "pkg/app.py");
    let app_file_node = get_node(db, root, &app_file).unwrap();
    assert_eq!(app_file_node.node.docstring.as_deref(), Some("Application module."));
    assert_eq!(app_file_node.node.language, "python");

    // Function with docstring; private helper gets visibility and no export.
    let process_id = node_id_in_file(db, "process", "function", "pkg/app.py");
    let process = get_node(db, root, &process_id).unwrap();
    assert_eq!(process.node.docstring.as_deref(), Some("Process items."));
    assert!(process.node.is_exported);
    assert_eq!(process.node.signature.as_deref(), Some("def process(items)"));

    let private_row: (Option<String>, i64) = conn(db)
        .query_row(
            "SELECT visibility, is_exported FROM nodes WHERE qualified_name = '_private' AND kind = 'function' AND file_path = 'pkg/app.py'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(private_row.0.as_deref(), Some("private"));
    assert_eq!(private_row.1, 0);

    // Class with docstring, property and methods; contains edges.
    let greeter_id = node_id_in_file(db, "Greeter", "class", "pkg/app.py");
    let greeter = get_node(db, root, &greeter_id).unwrap();
    assert_eq!(greeter.node.docstring.as_deref(), Some("Greets people."));
    assert_eq!(greeter.node.signature.as_deref(), Some("class Greeter(Base)"));
    let contained: Vec<String> = greeter
        .outgoing
        .iter()
        .filter(|r| r.edge.kind == "contains")
        .map(|r| format!("{}:{}", r.node.kind, r.node.qualified_name))
        .collect();
    assert!(contained.contains(&"method:Greeter.__init__".to_string()), "{contained:?}");
    assert!(contained.contains(&"method:Greeter.notify".to_string()));
    assert!(contained.contains(&"method:Greeter.greet".to_string()));
    assert!(contained.contains(&"property:Greeter.greeting".to_string()));

    // Base class reference resolves cross-file through the named import.
    let base_id = node_id_in_file(db, "Base", "class", "pkg/rel.py");
    assert!(
        edge_conf(db, &greeter_id, &base_id, "extends").is_some(),
        "Greeter(Base) should resolve to the imported Base class"
    );

    // Relative import resolves to pkg/rel.py and cross-file call resolves.
    let rel_file = node_id_in_file(db, "pkg/rel.py", "file", "pkg/rel.py");
    let app_file2 = app_file.clone();
    assert!(edge_conf(db, &app_file2, &rel_file, "imports").is_some());

    let helper_id = node_id_in_file(db, "helper", "function", "pkg/rel.py");
    let greet_id = node_id_in_file(db, "Greeter.greet", "method", "pkg/app.py");
    assert!(
        edge_conf(db, &greet_id, &helper_id, "calls").is_some(),
        "call to imported helper should resolve cross-file"
    );

    // Same-file member call via self resolves to the enclosing class method.
    let notify_id = node_id_in_file(db, "Greeter.notify", "method", "pkg/app.py");
    assert!(
        edge_conf(db, &greet_id, &notify_id, "calls").is_some(),
        "self.notify() should resolve to Greeter.notify"
    );

    // External stdlib import stays unresolved but indexed as a failed ref.
    let unresolved: i64 = conn(db)
        .query_row("SELECT COUNT(*) FROM unresolved_refs", [], |r| r.get(0))
        .unwrap();
    assert!(unresolved >= 1, "os import should remain unresolved");
}

const GO_MOD: &str = "module example.com/app\n\ngo 1.22\n";

const GO_UTIL: &str = r#"package util

// DoThing does a thing.
func DoThing(n int) int {
	return n + 1
}
"#;

const GO_MAIN: &str = r#"package main

import (
	"fmt"
	"example.com/app/pkg/util"
)

// Greeter holds a name.
type Greeter struct {
	Name string
}

// Notifier is implemented by Greeter.
type Notifier interface {
	Notify() string
}

type Alias = int

const MaxSize = 100

var count = 0

// NewGreeter builds a Greeter.
func NewGreeter(name string) *Greeter {
	return &Greeter{Name: name}
}

func (g *Greeter) Greet() string {
	util.DoThing(1)
	return g.Name
}

func main() {
	g := NewGreeter("x")
	fmt.Println(g.Greet())
}
"#;

const GO_OTHER: &str = r#"package other

import "example.com/app/pkg/util"

// Use calls the util package through a single-form import.
func Use() int {
	return util.DoThing(2)
}
"#;

#[test]
fn go_indexing_symbols_docs_and_resolution() {
    let project = tempfile::tempdir().unwrap();
    write_file(project.path(), "go.mod", GO_MOD);
    write_file(project.path(), "main.go", GO_MAIN);
    write_file(project.path(), "pkg/util/util.go", GO_UTIL);
    write_file(project.path(), "pkg/other/other.go", GO_OTHER);
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(project.path(), &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 3);

    let db = db.as_path();
    let root = project.path();

    let greeter_id = node_id_in_file(db, "Greeter", "class", "main.go");
    let greeter = get_node(db, root, &greeter_id).unwrap();
    assert_eq!(greeter.node.docstring.as_deref(), Some("Greeter holds a name."));
    assert!(greeter.node.is_exported);
    let contained: Vec<String> = greeter
        .outgoing
        .iter()
        .filter(|r| r.edge.kind == "contains")
        .map(|r| format!("{}:{}", r.node.kind, r.node.qualified_name))
        .collect();
    assert!(contained.contains(&"property:Greeter.Name".to_string()), "{contained:?}");

    let notifier_id = node_id_in_file(db, "Notifier", "interface", "main.go");
    let notifier = get_node(db, root, &notifier_id).unwrap();
    let iface_members: Vec<String> = notifier
        .outgoing
        .iter()
        .filter(|r| r.edge.kind == "contains")
        .map(|r| r.node.qualified_name.clone())
        .collect();
    assert!(iface_members.contains(&"Notifier.Notify".to_string()));

    assert!(node_id_in_file(db, "Alias", "type_alias", "main.go").len() > 0);
    assert!(node_id_in_file(db, "MaxSize", "constant", "main.go").len() > 0);
    let count_id = node_id_in_file(db, "count", "variable", "main.go");
    let count = get_node(db, root, &count_id).unwrap();
    assert!(!count.node.is_exported);

    // Method qualified by receiver.
    let greet_id = node_id_in_file(db, "Greeter.Greet", "method", "main.go");
    let greet = get_node(db, root, &greet_id).unwrap();
    assert_eq!(greet.node.docstring, None);
    assert!(
        greet.node.signature.as_deref().unwrap_or_default().contains("func (g *Greeter) Greet() string")
    );

    // Import resolves through the go.mod module prefix.
    let util_file = node_id_in_file(db, "pkg/util/util.go", "file", "pkg/util/util.go");
    let main_file = node_id_in_file(db, "main.go", "file", "main.go");
    assert!(edge_conf(db, &main_file, &util_file, "imports").is_some());

    // Cross-package member call resolves: util.DoThing -> pkg/util/util.go.
    let do_thing_id = node_id_in_file(db, "DoThing", "function", "pkg/util/util.go");
    assert!(
        edge_conf(db, &greet_id, &do_thing_id, "calls").is_some(),
        "util.DoThing call should resolve to the imported package function"
    );

    // Constructor-style composite literal creates an instantiates ref.
    let new_greeter_id = node_id_in_file(db, "NewGreeter", "function", "main.go");
    assert!(edge_conf(db, &new_greeter_id, &greeter_id, "instantiates").is_some());

    // Single-form import (`import "path"`, no parens) also resolves and links.
    let other_file = node_id_in_file(db, "pkg/other/other.go", "file", "pkg/other/other.go");
    assert!(edge_conf(db, &other_file, &util_file, "imports").is_some());
    let use_id = node_id_in_file(db, "Use", "function", "pkg/other/other.go");
    let use_fn = get_node(db, root, &use_id).unwrap();
    assert_eq!(use_fn.node.docstring.as_deref(), Some("Use calls the util package through a single-form import."));
    assert!(edge_conf(db, &use_id, &do_thing_id, "calls").is_some());
}

const CPP_WIDGET_H: &str = r#"#pragma once

class Base {
public:
    virtual void run() = 0;
};

// A widget.
class Widget : public Base {
public:
    Widget(int size);
    void run();
    int getSize() const;

protected:
    int size_;
};

struct Point {
    int x;
};

// A generic box.
template <typename T>
struct Box {
    T value;
};

template <typename T>
T identity(T x) {
    return x;
}
"#;

const CPP_MAIN_CPP: &str = r#"#include "widget.h"

int plain;
int initialized = 5;

void helper(int x) {
}

void Widget::run() {
    helper(1);
}

int main() {
    Widget w;
    return 0;
}
"#;

#[test]
fn cpp_indexing_symbols_docs_and_resolution() {
    let project = tempfile::tempdir().unwrap();
    write_file(project.path(), "include/widget.h", CPP_WIDGET_H);
    write_file(project.path(), "src/main.cpp", CPP_MAIN_CPP);
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(project.path(), &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 2);

    let db = db.as_path();
    let root = project.path();

    let widget_id = node_id_in_file(db, "Widget", "class", "include/widget.h");
    let widget = get_node(db, root, &widget_id).unwrap();
    assert_eq!(widget.node.docstring.as_deref(), Some("A widget."));
    assert_eq!(widget.node.signature.as_deref(), Some("class Widget : public Base"));
    let contained: Vec<String> = widget
        .outgoing
        .iter()
        .filter(|r| r.edge.kind == "contains")
        .map(|r| format!("{}:{}", r.node.kind, r.node.qualified_name))
        .collect();
    assert!(contained.contains(&"method:Widget.Widget".to_string()), "{contained:?}");
    assert!(contained.contains(&"method:Widget.run".to_string()));
    assert!(contained.contains(&"method:Widget.getSize".to_string()));
    assert!(contained.contains(&"property:Widget.size_".to_string()));

    let vis_of = |qname: &str| -> Option<String> {
        conn(db)
            .query_row(
                "SELECT visibility FROM nodes WHERE qualified_name = ?1 AND file_path = 'include/widget.h'",
                params![qname],
                |r| r.get(0),
            )
            .unwrap()
    };
    assert_eq!(vis_of("Widget.Widget").as_deref(), Some("public"));
    assert_eq!(vis_of("Widget.run").as_deref(), Some("public"));
    assert_eq!(vis_of("Widget.size_").as_deref(), Some("protected"));

    // Inheritance edge from the class to Base.
    let base_id = node_id_in_file(db, "Base", "class", "include/widget.h");
    assert!(
        edge_conf(db, &widget_id, &base_id, "extends").is_some(),
        "Widget : public Base should resolve to the Base class"
    );

    // struct defaults to public members.
    let point_x_vis: Option<String> = conn(db)
        .query_row(
            "SELECT visibility FROM nodes WHERE qualified_name = 'Point.x' AND kind = 'property' AND file_path = 'include/widget.h'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(point_x_vis.as_deref(), Some("public"));

    // Quoted include resolves via suffix match to include/widget.h.
    let main_file = node_id_in_file(db, "src/main.cpp", "file", "src/main.cpp");
    let widget_file = node_id_in_file(db, "include/widget.h", "file", "include/widget.h");
    assert!(edge_conf(db, &main_file, &widget_file, "imports").is_some());

    // Out-of-line method definition is a method owned by its class; the call
    // inside resolves to the same-file helper.
    let run_def_id = node_id_in_file(db, "Widget.run", "method", "src/main.cpp");
    let helper_id = node_id_in_file(db, "helper", "function", "src/main.cpp");
    assert!(edge_conf(db, &run_def_id, &helper_id, "calls").is_some());

    // Type reference in a local declaration resolves to the class in the
    // included header.
    let main_fn_id = node_id_in_file(db, "main", "function", "src/main.cpp");
    assert!(edge_conf(db, &main_fn_id, &widget_id, "references").is_some());

    // Initializer-less variable declarations produce nodes.
    let plain_id = node_id_in_file(db, "plain", "variable", "src/main.cpp");
    let plain = get_node(db, root, &plain_id).unwrap();
    assert_eq!(plain.node.signature.as_deref(), Some("int plain"));
    assert!(node_id_in_file(db, "initialized", "variable", "src/main.cpp").len() > 0);

    // Template declarations are unwrapped: struct + member, function.
    let box_id = node_id_in_file(db, "Box", "class", "include/widget.h");
    let box_node = get_node(db, root, &box_id).unwrap();
    assert_eq!(box_node.node.docstring.as_deref(), Some("A generic box."));
    let box_members: Vec<String> = box_node
        .outgoing
        .iter()
        .filter(|r| r.edge.kind == "contains")
        .map(|r| r.node.qualified_name.clone())
        .collect();
    assert!(box_members.contains(&"Box.value".to_string()), "{box_members:?}");
    assert!(node_id_in_file(db, "identity", "function", "include/widget.h").len() > 0);
}

const RUST_LIB_RS: &str = r#"//! Demo crate root.

pub mod greet;
pub mod util;

pub use crate::util::do_thing;
"#;

const RUST_UTIL_RS: &str = r#"//! Utility helpers.

/// Doubles a number.
pub fn do_thing(n: i32) -> i32 {
    n * 2
}

/// A helper trait.
pub trait Base {
    fn run(&self) -> i32;
}

/// A drawable trait.
pub trait Drawable: Base {
    fn draw(&self);
}

/// A shape.
#[derive(Debug)]
pub struct Shape {
    /// width field
    pub width: usize,
    height: usize,
}

impl Shape {
    /// Build a shape.
    pub fn new(width: usize, height: usize) -> Self {
        Self { width, height }
    }

    /// Compute area.
    pub fn area(&self) -> usize {
        self.width * self.height
    }

    /// Build a square through the associated constructor.
    pub fn square(size: usize) -> Self {
        Self::new(size, size)
    }
}

impl Base for Shape {
    fn run(&self) -> i32 {
        self.area() as i32
    }
}

pub enum Color {
    Red,
    Rgb(u8, u8, u8),
}

pub type Size = usize;
pub const MAX_SIZE: usize = 100;
static mut COUNTER: i32 = 0;
"#;

const RUST_GREET_RS: &str = r#"//! Greeting module.

pub mod helpers;

use crate::do_thing;
use crate::util::{do_thing as double, Shape};
use crate::util::Shape as S;

/// Greets using imported items.
pub async fn greet() -> i32 {
    let shape = Shape::new(1, 2);
    let other = S::new(3, 4);
    let w = Shape { width: 1, height: 2 };
    shape.area();
    do_thing(1);
    double(2);
    greet_inner();
    helpers::shout();
    other.area();
    0
}

pub(crate) fn greet_inner() -> i32 {
    let _ = w_placeholder();
    crate::util::do_thing(2)
}

fn w_placeholder() -> i32 {
    0
}
"#;

const RUST_HELPERS_RS: &str = r#"use super::greet_inner;
use super::super::util::Size;
use crate::util;

/// Shouts a greeting.
pub fn shout() -> i32 {
    let s: Size = 3;
    util::do_thing(1);
    greet_inner()
}
"#;

#[test]
fn rust_indexing_symbols_docs_and_resolution() {
    let project = tempfile::tempdir().unwrap();
    write_file(project.path(), "src/lib.rs", RUST_LIB_RS);
    write_file(project.path(), "src/util.rs", RUST_UTIL_RS);
    write_file(project.path(), "src/greet.rs", RUST_GREET_RS);
    write_file(project.path(), "src/greet/helpers.rs", RUST_HELPERS_RS);
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let summary = index_project(project.path(), &db, &|_| {}).unwrap();
    assert_eq!(summary.files_indexed, 4);

    let db = db.as_path();
    let root = project.path();
    let vis_of = |file: &str, qname: &str| -> Option<String> {
        conn(db)
            .query_row(
                "SELECT visibility FROM nodes WHERE qualified_name = ?1 AND file_path = ?2",
                params![qname, file],
                |r| r.get(0),
            )
            .unwrap()
    };
    let lib_file = node_id_in_file(db, "src/lib.rs", "file", "src/lib.rs");
    let lib_node = get_node(db, root, &lib_file).unwrap();
    assert_eq!(lib_node.node.docstring.as_deref(), Some("Demo crate root."));
    assert_eq!(lib_node.node.language, "rust");

    // Struct with docs, pub visibility and fields as properties.
    let shape_id = node_id_in_file(db, "Shape", "class", "src/util.rs");
    let shape = get_node(db, root, &shape_id).unwrap();
    assert_eq!(shape.node.docstring.as_deref(), Some("A shape."));
    assert!(shape.node.is_exported);
    assert_eq!(vis_of("src/util.rs", "Shape").as_deref(), Some("pub"));
    let contained: Vec<String> = shape
        .outgoing
        .iter()
        .filter(|r| r.edge.kind == "contains")
        .map(|r| format!("{}:{}", r.node.kind, r.node.qualified_name))
        .collect();
    assert!(contained.contains(&"property:Shape.width".to_string()), "{contained:?}");
    assert!(contained.contains(&"property:Shape.height".to_string()));
    assert!(contained.contains(&"method:Shape.new".to_string()));
    assert!(contained.contains(&"method:Shape.area".to_string()));
    assert!(contained.contains(&"method:Shape.square".to_string()));
    assert!(contained.contains(&"method:Shape.run".to_string()));

    let width_id = node_id_in_file(db, "Shape.width", "property", "src/util.rs");
    let width = get_node(db, root, &width_id).unwrap();
    assert_eq!(width.node.docstring.as_deref(), Some("width field"));
    assert_eq!(vis_of("src/util.rs", "Shape.width").as_deref(), Some("pub"));
    let height_id = node_id_in_file(db, "Shape.height", "property", "src/util.rs");
    let _height = get_node(db, root, &height_id).unwrap();
    assert_eq!(vis_of("src/util.rs", "Shape.height").as_deref(), Some("private"));

    let new_id = node_id_in_file(db, "Shape.new", "method", "src/util.rs");
    let new_node = get_node(db, root, &new_id).unwrap();
    assert_eq!(new_node.node.docstring.as_deref(), Some("Build a shape."));
    assert!(new_node.node.signature.as_deref().unwrap_or_default().contains("pub fn new(width: usize, height: usize) -> Self"));

    // Trait/interface, supertrait extends, and impl Trait for Type implements.
    let base_id = node_id_in_file(db, "Base", "interface", "src/util.rs");
    assert!(edge_conf(db, &base_id, &base_id, "extends").is_none());
    let drawable_id = node_id_in_file(db, "Drawable", "interface", "src/util.rs");
    assert!(
        edge_conf(db, &drawable_id, &base_id, "extends").is_some(),
        "Drawable: Base should resolve to Base interface"
    );
    assert!(
        edge_conf(db, &shape_id, &base_id, "implements").is_some(),
        "impl Base for Shape should link Shape to Base"
    );

    // self.area() inside impl resolves to Shape.area; Self::new() resolves via
    // the enclosing impl type.
    let run_id = node_id_in_file(db, "Shape.run", "method", "src/util.rs");
    let area_id = node_id_in_file(db, "Shape.area", "method", "src/util.rs");
    assert!(edge_conf(db, &run_id, &area_id, "calls").is_some());
    let square_id = node_id_in_file(db, "Shape.square", "method", "src/util.rs");
    assert!(
        edge_conf(db, &square_id, &new_id, "calls").is_some(),
        "Self::new() should resolve to Shape.new"
    );

    // Other symbols and docs.
    let do_thing_id = node_id_in_file(db, "do_thing", "function", "src/util.rs");
    let do_thing = get_node(db, root, &do_thing_id).unwrap();
    assert_eq!(do_thing.node.docstring.as_deref(), Some("Doubles a number."));
    assert!(node_id_in_file(db, "Color", "enum", "src/util.rs").len() > 0);
    assert!(node_id_in_file(db, "Color.Red", "constant", "src/util.rs").len() > 0);
    assert!(node_id_in_file(db, "Size", "type_alias", "src/util.rs").len() > 0);
    let max_id = node_id_in_file(db, "MAX_SIZE", "constant", "src/util.rs");
    let max_node = get_node(db, root, &max_id).unwrap();
    assert!(max_node.node.is_exported);
    let counter_id = node_id_in_file(db, "COUNTER", "variable", "src/util.rs");
    let counter = get_node(db, root, &counter_id).unwrap();
    assert!(!counter.node.is_exported);
    assert_eq!(counter.node.signature.as_deref(), Some("static mut COUNTER: i32 = 0"));

    // `pub mod util;` imports edge from lib.rs to util.rs.
    let util_file = node_id_in_file(db, "src/util.rs", "file", "src/util.rs");
    assert!(edge_conf(db, &lib_file, &util_file, "imports").is_some());

    // Greet: async flag, docs, re-exported call, alias call, method resolution, instantiates.
    let greet_id = node_id_in_file(db, "greet", "function", "src/greet.rs");
    let greet_node = get_node(db, root, &greet_id).unwrap();
    assert!(greet_node.node.is_async);
    assert_eq!(greet_node.node.docstring.as_deref(), Some("Greets using imported items."));
    assert!(greet_node.node.signature.as_deref().unwrap_or_default().contains("pub async fn greet"));
    assert!(
        edge_conf(db, &greet_id, &new_id, "calls").is_some(),
        "Shape::new() and S::new() should resolve to Shape.new"
    );
    assert!(
        edge_conf(db, &greet_id, &do_thing_id, "calls").is_some(),
        "do_thing() through pub use re-export should resolve"
    );
    assert!(
        edge_conf(db, &greet_id, &area_id, "calls").is_some(),
        "shape.area() should resolve to the imported class method"
    );
    assert!(
        edge_conf(db, &greet_id, &shape_id, "instantiates").is_some(),
        "Shape {{ ... }} literal should instantiate Shape"
    );
    let inner_id = node_id_in_file(db, "greet_inner", "function", "src/greet.rs");
    assert!(edge_conf(db, &greet_id, &inner_id, "calls").is_some());
    let shout_id = node_id_in_file(db, "shout", "function", "src/greet/helpers.rs");
    assert!(
        edge_conf(db, &greet_id, &shout_id, "calls").is_some(),
        "helpers::shout() through `pub mod helpers;` should resolve"
    );
    assert!(
        edge_conf(db, &inner_id, &do_thing_id, "calls").is_some(),
        "crate::util::do_thing() should resolve through the local module path"
    );
    let inner_node = get_node(db, root, &inner_id).unwrap();
    assert!(inner_node.node.is_exported);
    assert_eq!(vis_of("src/greet.rs", "greet_inner").as_deref(), Some("pub(crate)"));

    // helpers.rs: super::greet_inner, util module use and Size via super::super.
    let shout = get_node(db, root, &shout_id).unwrap();
    assert_eq!(shout.node.docstring.as_deref(), Some("Shouts a greeting."));
    assert!(
        edge_conf(db, &shout_id, &inner_id, "calls").is_some(),
        "super::greet_inner() should resolve to greet.rs"
    );
    assert!(
        edge_conf(db, &shout_id, &do_thing_id, "calls").is_some(),
        "util::do_thing() through `use crate::util;` should resolve"
    );
    let size_id = node_id_in_file(db, "Size", "type_alias", "src/util.rs");
    assert!(
        edge_conf(db, &shout_id, &size_id, "references").is_some(),
        "Size type reference should resolve via super::super::util"
    );
    let helpers_file = node_id_in_file(db, "src/greet/helpers.rs", "file", "src/greet/helpers.rs");
    let greet_file = node_id_in_file(db, "src/greet.rs", "file", "src/greet.rs");
    assert!(edge_conf(db, &greet_file, &helpers_file, "imports").is_some());
}

#[test]
fn incremental_index_reuses_unchanged_files_and_cleans_deleted_ones() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    let math_v1 = r#"export function add(a: number, b: number) { return a + b; }
export function mul(a: number, b: number) { return a * b; }
"#;
    let greet_v1 = r#"import { add } from "./math";

export function greet(n: number) {
  return add(n, 1);
}

export function unused(n: number) {
  return n;
}
"#;
    let main_v1 = r#"import { greet } from "./lib/greet";

export function run() {
  return greet(1);
}
"#;
    write_file(root, "src/lib/math.ts", math_v1);
    write_file(root, "src/lib/greet.ts", greet_v1);
    write_file(root, "src/main.ts", main_v1);

    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    let first = index_project(root, &db, &|_| {}).unwrap();
    assert_eq!(first.files_indexed, 3);
    assert!(first.errors.is_empty(), "{:?}", first.errors);

    let add_id = node_id_in_file(&db, "add", "function", "src/lib/math.ts");
    let mul_id = node_id_in_file(&db, "mul", "function", "src/lib/math.ts");
    let greet_id = node_id_in_file(&db, "greet", "function", "src/lib/greet.ts");
    let run_id = node_id_in_file(&db, "run", "function", "src/main.ts");
    assert_eq!(edge_conf(&db, &greet_id, &add_id, "calls"), Some(0.9));
    assert_eq!(edge_conf(&db, &run_id, &greet_id, "calls"), Some(0.9));

    let greet_updated = |db: &Path, id: &str| -> i64 {
        conn(db)
            .query_row(
                "SELECT updated_at FROM nodes WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap()
    };
    let math_before = greet_updated(&db, &add_id);
    let greet_before = greet_updated(&db, &greet_id);
    let run_before = greet_updated(&db, &run_id);

    // No-op sync reuses every file (no node timestamps change).
    let noop = index_project_incremental(root, &db, &|_| {}).unwrap();
    assert_eq!(noop.files_indexed, first.files_indexed);
    assert_eq!(noop.nodes, first.nodes);
    assert_eq!(noop.edges, first.edges);
    assert_eq!(noop.unresolved, first.unresolved);
    assert_eq!(greet_updated(&db, &add_id), math_before);
    assert_eq!(greet_updated(&db, &greet_id), greet_before);
    assert_eq!(greet_updated(&db, &run_id), run_before);

    std::thread::sleep(std::time::Duration::from_millis(8));
    write_file(
        root,
        "src/lib/greet.ts",
        r#"import { add } from "./math";

export function greet(n: number) {
  return add(n, 2);
}

export function unused(n: number) {
  return n;
}
"#,
    );
    let inc1 = index_project_incremental(root, &db, &|_| {}).unwrap();
    assert!(inc1.errors.is_empty(), "{:?}", inc1.errors);
    assert_eq!(inc1.files_indexed, 3);
    assert_eq!(inc1.nodes, first.nodes);
    assert_eq!(inc1.edges, first.edges);
    assert_eq!(inc1.unresolved, first.unresolved);
    assert!(greet_updated(&db, &greet_id) > greet_before);
    assert_eq!(greet_updated(&db, &add_id), math_before);
    assert_eq!(greet_updated(&db, &run_id), run_before);
    assert_eq!(edge_conf(&db, &greet_id, &add_id, "calls"), Some(0.9));
    assert_eq!(edge_conf(&db, &run_id, &greet_id, "calls"), Some(0.9));

    // Replacing a symbol in a first-party file drops stale nodes and re-links refs.
    std::thread::sleep(std::time::Duration::from_millis(8));
    write_file(
        root,
        "src/lib/math.ts",
        r#"export function add(a: number, b: number) { return a + b; }
// mul replaced below
export function sub(a: number, b: number) { return a - b; }
"#,
    );
    let inc2 = index_project_incremental(root, &db, &|_| {}).unwrap();
    assert!(inc2.errors.is_empty(), "{:?}", inc2.errors);
    let sub_id = node_id_in_file(&db, "sub", "function", "src/lib/math.ts");
    assert_ne!(sub_id, mul_id);
    let mul_left: i64 = conn(&db)
        .query_row("SELECT COUNT(*) FROM nodes WHERE id = ?1", params![mul_id], |r| r.get(0))
        .unwrap();
    assert_eq!(mul_left, 0);
    assert_eq!(edge_conf(&db, &greet_id, &add_id, "calls"), Some(0.9));

    // Adding a file creates its nodes and resolves imports against existing modules.
    std::thread::sleep(std::time::Duration::from_millis(8));
    write_file(
        root,
        "src/lib/extra.ts",
        r#"import { sub } from "./math";

export function run2() {
  return sub(3, 1);
}
"#,
    );
    let inc3 = index_project_incremental(root, &db, &|_| {}).unwrap();
    assert!(inc3.errors.is_empty(), "{:?}", inc3.errors);
    assert_eq!(inc3.files_indexed, 4);
    let run2_id = node_id_in_file(&db, "run2", "function", "src/lib/extra.ts");
    assert_eq!(edge_conf(&db, &run2_id, &sub_id, "calls"), Some(0.9));

    // Deleting a file removes its symbols/edges and turns remaining refs into failures.
    std::thread::sleep(std::time::Duration::from_millis(8));
    fs::remove_file(root.join("src/lib/greet.ts")).unwrap();
    let inc4 = index_project_incremental(root, &db, &|_| {}).unwrap();
    assert!(inc4.errors.is_empty(), "{:?}", inc4.errors);
    assert_eq!(inc4.files_indexed, 3);
    let greet_left: i64 = conn(&db)
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE file_path = 'src/lib/greet.ts'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(greet_left, 0);
    assert_eq!(edge_conf(&db, &run_id, &greet_id, "calls"), None);
    let failed_greet: i64 = conn(&db)
        .query_row(
            "SELECT COUNT(*) FROM unresolved_refs WHERE status = 'failed' AND reference_name = 'greet' AND file_path = 'src/main.ts'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(failed_greet, 1);

    // Incremental state matches a clean full rebuild of the final project.
    let fresh_db = dbdir.path().join("fresh.db");
    let fresh = index_project(root, &fresh_db, &|_| {}).unwrap();
    assert_eq!(inc4.files_indexed, fresh.files_indexed);
    assert_eq!(inc4.nodes, fresh.nodes);
    assert_eq!(inc4.edges, fresh.edges);
    assert_eq!(inc4.unresolved, fresh.unresolved);
    let node_ids = |path: &Path| -> Vec<String> {
        let c = conn(path);
        let mut stmt = c.prepare("SELECT id FROM nodes ORDER BY id").unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.map(|r| r.unwrap()).collect()
    };
    assert_eq!(node_ids(&db), node_ids(&fresh_db));
    let edge_tuples = |path: &Path| -> Vec<(String, String, String, i64, Option<i64>, i64)> {
        let c = conn(path);
        let mut stmt = c
            .prepare(
                "SELECT source, target, kind, CAST(confidence * 1000 AS INTEGER), line, col
                 FROM edges ORDER BY source, target, kind, line, col",
            )
            .unwrap();
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get::<_, Option<i64>>(5)?.unwrap_or(-1)))
            })
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    };
    assert_eq!(edge_tuples(&db), edge_tuples(&fresh_db));
}

#[test]
fn schema_migration_versions_db_and_preserves_explain_tables() {
    let project = fixture_project();
    let dbdir = tempfile::tempdir().unwrap();
    let db = dbdir.path().join("graph.db");
    index_project(project.path(), &db, &|_| {}).unwrap();

    // Simulate an older generation database that predates extracted_refs and
    // already contains explain-owned data.
    {
        let c = conn(&db);
        assert_eq!(
            c.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            store::DB_USER_VERSION
        );
        c.execute_batch(
            "DROP TABLE extracted_refs;
             PRAGMA user_version = 1;
             CREATE TABLE annotations (id TEXT PRIMARY KEY, note TEXT NOT NULL);
             INSERT INTO annotations(id, note) VALUES ('keep-me', 'survives');",
        )
        .unwrap();
    }

    let summary = index_project_incremental(project.path(), &db, &|_| {}).unwrap();
    assert!(summary.errors.is_empty(), "{:?}", summary.errors);
    let c = conn(&db);
    assert_eq!(
        c.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        store::DB_USER_VERSION
    );
    let extracted_table: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='extracted_refs'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(extracted_table, 1);
    let note: String = c
        .query_row("SELECT note FROM annotations WHERE id='keep-me'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(note, "survives");

    // An extractor-version change also transparently triggers a full rebuild.
    c.execute(
        "UPDATE meta SET value = 'legacy-extractor' WHERE key = 'extractor_version'",
        [],
    )
    .unwrap();
    let rebuilt = index_project_incremental(project.path(), &db, &|_| {}).unwrap();
    assert_eq!(rebuilt.files_indexed, summary.files_indexed);
    let version: String = c
        .query_row("SELECT value FROM meta WHERE key='extractor_version'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, store::EXTRACTOR_VERSION);
}

#[test]
fn learn_graph_is_compact_live_and_connected() {
    use std::collections::HashSet;

    let idx = index_fixture();
    let db = idx.db.as_path();
    let graph = get_learn_graph(db, 6).unwrap();
    assert!(graph.nodes.len() >= 2, "nodes = {}", graph.nodes.len());
    assert!(graph.nodes.len() <= 6, "nodes = {}", graph.nodes.len());
    assert!(!graph.edges.is_empty());
    assert!(graph.edges.iter().any(|e| e.kind == "calls"));
    assert!(graph.edges.len() <= 19);

    // Every edge connects selected nodes and all node names are unique + readable.
    let ids: HashSet<&str> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
    let names: HashSet<&str> = graph.nodes.iter().map(|n| n.name.as_str()).collect();
    assert_eq!(ids.len(), graph.nodes.len());
    assert_eq!(names.len(), graph.nodes.len());
    for edge in &graph.edges {
        assert!(ids.contains(edge.source.as_str()), "missing source {}", edge.source);
        assert!(ids.contains(edge.target.as_str()), "missing target {}", edge.target);
        assert_ne!(edge.source, edge.target);
        assert!(matches!(
            edge.kind.as_str(),
            "calls" | "instantiates" | "imports" | "references" | "exports"
        ));
    }

    // Deterministic and clamped.
    assert_eq!(graph, get_learn_graph(db, 6).unwrap());
    let small = get_learn_graph(db, 2).unwrap();
    assert!(small.nodes.len() <= 2);
    assert!(get_learn_graph(db, 0).unwrap().nodes.len() <= 2);

    // camelCase wire shape.
    let value = serde_json::to_value(&graph).unwrap();
    assert!(value["nodes"][0]["filePath"].is_string());
    assert!(value["nodes"][0]["startLine"].is_number());
    assert!(value["edges"][0]["source"].is_string());
    assert!(value["edges"][0]["kind"].is_string());

    // A project with no function-to-function calls yields an empty slice (no fake data).
    let project = tempfile::tempdir().unwrap();
    write_file(project.path(), "src/solo.ts", "export const only = 1;\n");
    let dbdir = tempfile::tempdir().unwrap();
    let empty_db = dbdir.path().join("graph.db");
    index_project(project.path(), &empty_db, &|_p| {}).unwrap();
    let empty = get_learn_graph(&empty_db, 6).unwrap();
    assert!(empty.nodes.is_empty());
    assert!(empty.edges.is_empty());
}
