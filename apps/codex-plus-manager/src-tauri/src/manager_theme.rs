use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ThemePreference {
    System,
    Dark,
    Light,
}

fn path() -> PathBuf {
    codex_plus_core::paths::default_app_state_dir().join("manager-theme.json")
}

fn save(path: &Path, preference: ThemePreference) -> Result<(), String> {
    let bytes = serde_json::to_vec(&preference).map_err(|error| error.to_string())?;
    codex_plus_core::settings::atomic_write(path, &bytes).map_err(|error| error.to_string())
}

fn load(path: &Path, legacy: Option<ThemePreference>) -> Result<Option<ThemePreference>, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|error| error.to_string()),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if let Some(preference) = legacy {
                save(path, preference)?;
            }
            Ok(legacy)
        }
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub(crate) fn load_manager_theme(
    legacy: Option<ThemePreference>,
) -> Result<Option<ThemePreference>, String> {
    load(&path(), legacy)
}

#[tauri::command]
pub(crate) fn save_manager_theme(preference: ThemePreference) -> Result<(), String> {
    save(&path(), preference)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_survives_empty_or_stale_webview_storage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("manager-theme.json");
        assert_eq!(load(&path, None).unwrap(), None);
        assert_eq!(
            load(&path, Some(ThemePreference::Dark)).unwrap(),
            Some(ThemePreference::Dark)
        );
        assert_eq!(
            load(&path, Some(ThemePreference::Light)).unwrap(),
            Some(ThemePreference::Dark)
        );
        for choice in [ThemePreference::Light, ThemePreference::System, ThemePreference::Dark] {
            save(&path, choice).unwrap();
            assert_eq!(load(&path, None).unwrap(), Some(choice));
        }
    }
}
