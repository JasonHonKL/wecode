//! Dev helper: index a project into WeCode's app-data store and make it the last-opened project,
//! so launching the app lands directly in an indexed workspace.
//!
//! Usage:
//!   cargo run -p wecode --example load_project -- <project-root> <app-data-dir>/dev.wecode.app

use std::path::PathBuf;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!("usage: load_project <project-root> <app-data-dir>");
        std::process::exit(2);
    }
    let root = std::fs::canonicalize(&args[1]).expect("project root not found");
    if !root.is_dir() {
        eprintln!("not a directory: {}", root.display());
        std::process::exit(2);
    }
    let data_dir = PathBuf::from(&args[2]);
    std::fs::create_dir_all(&data_dir).expect("create app data dir");

    let db = wecode_lib::project_db_path(&data_dir, &root);
    if let Some(parent) = db.parent() {
        std::fs::create_dir_all(parent).expect("create db dir");
    }

    let started = Instant::now();
    let last_phase = std::sync::Mutex::new(String::new());
    let summary = wecode_core::index_project(&root, &db, &|p| {
        let mut prev = last_phase.lock().unwrap();
        if *prev != p.phase {
            eprintln!("[{}] 0/{}", p.phase, p.total.max(p.current));
            *prev = p.phase.clone();
        }
    })
    .expect("index_project failed");

    std::fs::write(
        data_dir.join("last_project.txt"),
        root.to_string_lossy().as_bytes(),
    )
    .expect("write last_project.txt");

    // Default to Claude Code (verified working on this machine) if no preference saved yet.
    let settings_path = data_dir.join("settings.json");
    if !settings_path.exists() {
        std::fs::write(&settings_path, "{\n  \"defaultAgent\": \"claude\"\n}\n")
            .expect("write settings.json");
    }

    println!("project: {}", root.display());
    println!("db:      {}", db.display());
    println!(
        "indexed: {} files, {} nodes, {} edges, {} unresolved in {} ms ({} skipped, {} errors)",
        summary.files_indexed,
        summary.nodes,
        summary.edges,
        summary.unresolved,
        summary.duration_ms,
        summary.files_skipped,
        summary.errors.len()
    );
    println!("total:   {} ms", started.elapsed().as_millis());

    match wecode_core::get_entry_points(&db, 5) {
        Ok(ep) => {
            println!("\nentry files (top-level calls):");
            for e in &ep.top_level {
                println!("  {}  calls={} reaches={}", e.node.file_path, e.call_count, e.reaches);
            }
            println!("tests:");
            for e in &ep.tests {
                println!("  {}  calls={} reaches={}", e.node.file_path, e.call_count, e.reaches);
            }
            println!("hubs:");
            for h in &ep.hubs {
                println!("  {}  dependents={}  {}:{}", h.node.name, h.dependents, h.node.file_path, h.node.start_line);
            }
            if let Some(hub) = ep.hubs.first() {
                match wecode_core::get_entry_paths(&db, &hub.node.id, 3) {
                    Ok(paths) => {
                        println!("\nentry paths into {}:", hub.node.name);
                        for p in &paths {
                            let chain: Vec<&str> = p.path.nodes.iter().map(|n| n.name.as_str()).collect();
                            println!("  [{}] {}", p.root_kind, chain.join(" -> "));
                        }
                    }
                    Err(e) => println!("entry paths error: {e}"),
                }
            }
        }
        Err(e) => println!("entry points error: {e}"),
    }
}
