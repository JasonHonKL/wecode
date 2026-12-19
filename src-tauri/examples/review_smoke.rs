//! Dev helper: exercise the real Review overview on a linked worktree.
//! Usage: cargo run -p wecode --example review_smoke -- <project-root> <worktree-path> <app-data-dir>

use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 4 {
        eprintln!("usage: review_smoke <project-root> <worktree-path> <app-data-dir>");
        std::process::exit(2);
    }
    let root = std::fs::canonicalize(&args[1]).expect("project root");
    let data_dir = PathBuf::from(&args[3]);
    let base_db = wecode_lib::project_db_path(&data_dir, &root);
    match wecode_lib::worktree::review_overview(&root, &base_db, &data_dir, &args[2], None) {
        Ok(ov) => {
            println!("base: {}", ov.base);
            println!("files: {}", ov.files.len());
            println!("symbols: {}", ov.symbols.len());
            println!("neighbors: {}", ov.neighbors.len());
            println!("edges: {}", ov.edges.len());
            for s in ov.symbols.iter().take(8) {
                println!("  [{}] {} {} ({}:{}) +{} -{} diff_lines={}", s.change, s.node.kind, s.node.name, s.node.file_path, s.node.start_line, s.additions, s.deletions, s.diff.len());
            }
        }
        Err(e) => {
            println!("ERROR: {e}");
            std::process::exit(1);
        }
    }
}
