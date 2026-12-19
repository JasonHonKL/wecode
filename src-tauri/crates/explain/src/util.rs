//! Small shared helpers (ids, timestamps, string clamping).

use std::fs::File;
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static COUNTER: AtomicU64 = AtomicU64::new(0);

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    let mut z = x;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// Unique, opaque string id (no external uuid dependency): timestamp + atomic counter + urandom mix.
pub fn new_id(prefix: &str) -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let nanos = now.as_nanos() as u64;
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut random = [0u8; 8];
    if let Ok(mut f) = File::open("/dev/urandom") {
        let _ = f.read_exact(&mut random);
    }
    let random_bits = u64::from_le_bytes(random);
    let mixed = splitmix64(nanos ^ counter.rotate_left(32) ^ random_bits);
    let mixed2 = splitmix64(mixed ^ counter.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    format!(
        "{prefix}_{:x}{:04x}{:016x}",
        now.as_millis(),
        counter & 0xffff,
        mixed2
    )
}

/// Truncate to at most `max_chars` Unicode scalar values, appending an ellipsis when cut.
pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Collapse all whitespace runs (including newlines) into single spaces and trim.
pub fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn ids_are_unique_and_prefixed() {
        let mut seen = HashSet::new();
        for _ in 0..2000 {
            let id = new_id("ann");
            assert!(id.starts_with("ann_"));
            assert!(seen.insert(id), "duplicate id generated");
        }
    }

    #[test]
    fn truncate_is_char_safe() {
        assert_eq!(truncate_chars("hello", 10), "hello");
        assert_eq!(truncate_chars("hello", 5), "hello");
        assert_eq!(truncate_chars("héllo wörld", 5), "héll…");
        assert_eq!(truncate_chars("hello", 1), "…");
        assert_eq!(truncate_chars("hello", 0), "");
    }

    #[test]
    fn one_line_collapses() {
        assert_eq!(one_line("  a\n\t b   c "), "a b c");
    }
}
