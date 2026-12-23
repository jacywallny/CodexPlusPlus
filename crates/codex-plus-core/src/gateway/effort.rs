//! A model family is a view of existing routes. Never synthesize an upstream model.
use serde_json::Value;

pub(super) const LEVELS: [&str; 4] = ["low", "medium", "high", "xhigh"];

pub(super) fn split(id: &str) -> Option<(&str, &str)> {
    if !(id.starts_with("gemini-") || id.starts_with("claude-")) || id.contains('/') {
        return None;
    }
    match id.rsplit_once('-') {
        Some((base, level)) if LEVELS.contains(&level) => Some((base, level)),
        _ => Some((id, "")),
    }
}

pub(super) fn requested(request: &Value) -> Option<&str> {
    request
        .pointer("/reasoning/effort")
        .or_else(|| request.get("reasoning_effort"))
        .and_then(Value::as_str)
        .filter(|level| LEVELS.contains(level))
}
