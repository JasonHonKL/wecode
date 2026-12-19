//! Dev smoke: run the real Manager chat against this repo with a real CLI.
//! Usage: cargo run -p wecode --example manager_smoke -- <project-root> <db-path> <agent> "<message>"

use std::path::PathBuf;
use std::sync::Arc;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 5 {
        eprintln!("usage: manager_smoke <project-root> <db-path> <agent> <message>");
        std::process::exit(2);
    }
    let root = PathBuf::from(&args[1]);
    let db = PathBuf::from(&args[2]);
    let agent = &args[3];
    let message = &args[4];
    let emit: wecode_lib::agents::ManagerEmit = Arc::new(|ev| match ev.event_type.as_str() {
        "status" => eprintln!("[status] {:?}", ev.message),
        "done" => eprintln!("[done]"),
        "error" => eprintln!("[error] {:?}", ev.message),
        _ => {}
    });
    let started = std::time::Instant::now();
    match wecode_lib::agents::manager_chat_core(
        &root, &db, "smoke-req", message, &[], agent, None, Some("en"), emit,
    ) {
        Ok(reply) => {
            eprintln!("elapsed: {:.1}s", started.elapsed().as_secs_f32());
            println!("REPLY:\n{}", reply.reply);
            println!("\nTASKS: {}", reply.tasks.len());
            for t in &reply.tasks {
                println!("- [{}] {} :: {}\n  prompt: {}", t.agent.as_deref().unwrap_or("-"), t.title, t.slug.as_deref().unwrap_or("-"), t.prompt.chars().take(160).collect::<String>());
            }
        }
        Err(e) => {
            eprintln!("ERROR after {:.1}s: {e}", started.elapsed().as_secs_f32());
            std::process::exit(1);
        }
    }
}
