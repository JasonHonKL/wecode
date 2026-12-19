//! Harness side panel: a native child webview embedded on the right side of the main window
//! (Tauri multi-webview, `unstable` feature).
//!
//! Security: only `http`/`https` URLs are accepted; the child webview has no capability entry
//! (no custom commands are exposed to remote pages) and uses default browser behavior.

use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Url, WebviewBuilder, WebviewUrl};

/// Label of the embedded Harness child webview.
pub const HARNESS_WEBVIEW_LABEL: &str = "harness-webview";

const MAX_COORD: f64 = 100_000.0;
const MIN_SIZE: f64 = 1.0;
const MAX_SIZE: f64 = 10_000.0;

/// Normalize a user-supplied URL into an `http`/`https` [`Url`].
///
/// Trims whitespace; adds an `https://` scheme when no scheme is present; rejects empty input,
/// non-http(s) schemes (`javascript:`, `file:`, `data:`, `tauri:`, `about:`, `ftp:`, ...), URLs
/// without a host, and malformed URLs.
pub fn normalize_http_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL is required".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();

    // Reject explicit unsafe schemes up front (even when written without `//`).
    for scheme in [
        "javascript:",
        "file:",
        "data:",
        "tauri:",
        "about:",
        "vbscript:",
        "blob:",
        "mailto:",
        "chrome:",
        "resource:",
    ] {
        if lower.starts_with(scheme) {
            return Err(format!(
                "Unsupported URL scheme `{}` (only http and https are allowed)",
                scheme.trim_end_matches(':')
            ));
        }
    }

    // Detect generic explicit schemes (`foo:`) while allowing host:port (`example.com:8080`).
    if let Some(colon) = trimmed.find(':') {
        let before = &trimmed[..colon];
        let after = &trimmed[colon + 1..];
        let looks_like_scheme = !before.is_empty()
            && before
                .chars()
                .next()
                .map(|c| c.is_ascii_alphabetic())
                .unwrap_or(false)
            && before
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
        let first_segment = after.split(['/', '?', '#']).next().unwrap_or("");
        let port_like = !first_segment.is_empty()
            && first_segment.chars().all(|c| c.is_ascii_digit());
        if looks_like_scheme && !port_like {
            let scheme = before.to_ascii_lowercase();
            if scheme != "http" && scheme != "https" {
                return Err(format!(
                    "Unsupported URL scheme `{scheme}` (only http and https are allowed)"
                ));
            }
        }
    }

    let has_scheme = lower.contains("://")
        || lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("http:")
        || lower.starts_with("https:");
    let candidate = if has_scheme {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };

    let url = Url::parse(&candidate).map_err(|e| format!("Invalid URL: {e}"))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "Unsupported URL scheme `{other}` (only http and https are allowed)"
            ))
        }
    }
    let host = url.host_str().map(str::trim).unwrap_or("");
    if host.is_empty() {
        return Err("URL must include a host".to_string());
    }
    Ok(url)
}

/// Sanitized logical bounds (CSS pixels) for the embedded Harness webview.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HarnessBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

fn sanitize_coord(v: f64) -> f64 {
    if !v.is_finite() {
        0.0
    } else {
        v.clamp(-MAX_COORD, MAX_COORD)
    }
}

fn sanitize_size(v: f64) -> f64 {
    if !v.is_finite() {
        MIN_SIZE
    } else {
        v.clamp(MIN_SIZE, MAX_SIZE)
    }
}

/// Clamp coordinates to `-100000..=100000` (non-finite → `0`) and sizes to `1..=10000`
/// (non-finite → `1`).
pub fn sanitize_bounds(x: f64, y: f64, width: f64, height: f64) -> HarnessBounds {
    HarnessBounds {
        x: sanitize_coord(x),
        y: sanitize_coord(y),
        width: sanitize_size(width),
        height: sanitize_size(height),
    }
}

/// Supported in-page navigation actions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HarnessAction {
    Back,
    Forward,
    Reload,
}

/// Validate an action name; only `"back"`, `"forward"` and `"reload"` are accepted.
pub fn parse_harness_action(action: &str) -> Result<HarnessAction, String> {
    match action.trim() {
        "back" => Ok(HarnessAction::Back),
        "forward" => Ok(HarnessAction::Forward),
        "reload" => Ok(HarnessAction::Reload),
        _ => Err("Unknown harness action".to_string()),
    }
}

fn harness_webview(app: &AppHandle) -> Option<tauri::Webview> {
    app.get_webview(HARNESS_WEBVIEW_LABEL)
}

/// Open (or navigate/reposition) the embedded Harness child webview.
pub fn harness_open(
    app: AppHandle,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let parsed = normalize_http_url(&url)?;
    let bounds = sanitize_bounds(x, y, width, height);

    if let Some(wv) = harness_webview(&app) {
        wv.navigate(parsed)
            .map_err(|e| format!("Failed to navigate harness web view: {e}"))?;
        wv.set_position(LogicalPosition::new(bounds.x, bounds.y))
            .map_err(|e| format!("Failed to position harness web view: {e}"))?;
        wv.set_size(LogicalSize::new(bounds.width, bounds.height))
            .map_err(|e| format!("Failed to resize harness web view: {e}"))?;
        return Ok(());
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;
    let builder = WebviewBuilder::new(HARNESS_WEBVIEW_LABEL, WebviewUrl::External(parsed));
    let _webview = window
        .add_child(
            builder,
            LogicalPosition::new(bounds.x, bounds.y),
            LogicalSize::new(bounds.width, bounds.height),
        )
        .map_err(|e| format!("Failed to create harness web view: {e}"))?;
    Ok(())
}

/// Move / resize the Harness webview; no-op when it is not open.
pub fn harness_set_bounds(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let bounds = sanitize_bounds(x, y, width, height);
    let Some(wv) = harness_webview(&app) else {
        return Ok(());
    };
    wv.set_position(LogicalPosition::new(bounds.x, bounds.y))
        .map_err(|e| format!("Failed to position harness web view: {e}"))?;
    wv.set_size(LogicalSize::new(bounds.width, bounds.height))
        .map_err(|e| format!("Failed to resize harness web view: {e}"))?;
    Ok(())
}

/// Navigate the open Harness webview to a new http(s) URL.
pub fn harness_navigate(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = normalize_http_url(&url)?;
    let Some(wv) = harness_webview(&app) else {
        return Err("Harness web view is not open".to_string());
    };
    wv.navigate(parsed)
        .map_err(|e| format!("Failed to navigate harness web view: {e}"))
}

/// Run a history/reload action inside the open Harness webview.
pub fn harness_action(app: AppHandle, action: String) -> Result<(), String> {
    let parsed_action = parse_harness_action(&action)?;
    let Some(wv) = harness_webview(&app) else {
        return Err("Harness web view is not open".to_string());
    };
    let js = match parsed_action {
        HarnessAction::Back => "window.history.back()",
        HarnessAction::Forward => "window.history.forward()",
        HarnessAction::Reload => "window.location.reload()",
    };
    wv.eval(js)
        .map_err(|e| format!("Failed to run harness action: {e}"))
}

/// Destroy the embedded Harness webview; no-op when it is not open.
pub fn harness_close(app: AppHandle) -> Result<(), String> {
    let Some(wv) = harness_webview(&app) else {
        return Ok(());
    };
    wv.close()
        .map_err(|e| format!("Failed to close harness web view: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_url_adds_https_and_accepts_http_urls() {
        let u = normalize_http_url("example.com/docs?q=1#frag").unwrap();
        assert_eq!(u.scheme(), "https");
        assert_eq!(u.host_str(), Some("example.com"));
        assert_eq!(u.path(), "/docs");
        assert_eq!(u.query(), Some("q=1"));
        assert_eq!(u.fragment(), Some("frag"));
        assert_eq!(u.as_str(), "https://example.com/docs?q=1#frag");

        let u = normalize_http_url("  https://example.org/a/b  ").unwrap();
        assert_eq!(u.as_str(), "https://example.org/a/b");

        let u = normalize_http_url("http://localhost:3000/x?y=1").unwrap();
        assert_eq!(u.scheme(), "http");
        assert_eq!(u.host_str(), Some("localhost"));
        assert_eq!(u.port(), Some(3000));
        assert_eq!(u.path(), "/x");
        assert_eq!(u.query(), Some("y=1"));

        // Host with explicit port but no scheme still gets https://.
        let u = normalize_http_url("example.com:8080/path").unwrap();
        assert_eq!(u.scheme(), "https");
        assert_eq!(u.host_str(), Some("example.com"));
        assert_eq!(u.port(), Some(8080));
        assert_eq!(u.path(), "/path");

        let u = normalize_http_url("EXAMPLE.com").unwrap();
        assert_eq!(u.scheme(), "https");
        assert_eq!(u.host_str(), Some("example.com"));

        let u = normalize_http_url("HTTP://Example.com/Path").unwrap();
        assert_eq!(u.scheme(), "http");
        assert_eq!(u.host_str(), Some("example.com"));
    }

    #[test]
    fn normalize_url_rejects_unsafe_schemes_and_garbage() {
        for bad in [
            "",
            "   ",
            "\t\n",
            "javascript:alert(1)",
            "javascript:123",
            "JavaScript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<h1>hi</h1>",
            "tauri://localhost",
            "about:blank",
            "vbscript:msgbox(1)",
            "blob:https://example.com/uuid",
            "mailto:user@example.com",
            "ftp://example.com/file",
            "chrome://settings",
            "http://",
            "https://",
            "://example.com",
            "not a url",
            "example.com:abc",
        ] {
            assert!(
                normalize_http_url(bad).is_err(),
                "expected rejection for {bad:?}"
            );
        }
        assert_eq!(normalize_http_url("  ").unwrap_err(), "URL is required");
        let err = normalize_http_url("ftp://example.com").unwrap_err();
        assert!(err.contains("http") && err.contains("https"), "{err}");
    }

    #[test]
    fn bounds_sanitizer_clamps_and_handles_non_finite_values() {
        assert_eq!(
            sanitize_bounds(10.0, 20.0, 300.0, 400.0),
            HarnessBounds {
                x: 10.0,
                y: 20.0,
                width: 300.0,
                height: 400.0
            }
        );
        // Non-finite coordinates fall back to 0; sizes fall back to 1.
        let b = sanitize_bounds(f64::NAN, f64::INFINITY, f64::NAN, f64::NEG_INFINITY);
        assert_eq!((b.x, b.y), (0.0, 0.0));
        assert_eq!((b.width, b.height), (1.0, 1.0));
        // Coordinate clamping.
        let b = sanitize_bounds(-200_000.0, 200_000.0, 0.0, 20_000.0);
        assert_eq!((b.x, b.y), (-100_000.0, 100_000.0));
        assert_eq!((b.width, b.height), (1.0, 10_000.0));
        // Negative / tiny sizes clamp to 1.0.
        let b = sanitize_bounds(0.0, 0.0, -5.0, 0.25);
        assert_eq!((b.width, b.height), (1.0, 1.0));
    }

    #[test]
    fn action_validation_and_label() {
        assert_eq!(parse_harness_action("back").unwrap(), HarnessAction::Back);
        assert_eq!(parse_harness_action(" forward ").unwrap(), HarnessAction::Forward);
        assert_eq!(parse_harness_action("reload").unwrap(), HarnessAction::Reload);
        for bad in ["", "stop", "BACK", "Back", "jump", "back/../"] {
            assert_eq!(
                parse_harness_action(bad).unwrap_err(),
                "Unknown harness action",
                "action {bad:?}"
            );
        }
        assert_eq!(HARNESS_WEBVIEW_LABEL, "harness-webview");
    }
}
