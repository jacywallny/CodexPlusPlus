use std::sync::OnceLock;

pub const VERSION: &str = env!("CODEX_PLUS_PUBLIC_VERSION");

static OVERRIDE_VERSION: OnceLock<&'static str> = OnceLock::new();

pub fn init_public_version(version: &'static str) {
    let _ = OVERRIDE_VERSION.set(version);
}

pub fn current() -> &'static str {
    OVERRIDE_VERSION.get().copied().unwrap_or(VERSION)
}

#[cfg(test)]
mod tests {
    use super::{VERSION, current};

    #[test]
    fn exposes_workspace_version() {
        let package_version = env!("CARGO_PKG_VERSION");
        if let Some((base, metadata)) = package_version.split_once('+')
            && !base.contains('-')
            && let Ok(revision) = metadata.parse::<u16>()
        {
            assert_eq!(VERSION, format!("{base}.{revision}"));
        } else {
            assert_eq!(VERSION, package_version);
        }
        assert_eq!(current(), VERSION);
    }
}
