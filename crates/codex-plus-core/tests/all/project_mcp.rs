use std::fs;

use codex_plus_core::codex_app_state::single_active_workspace_root;
use codex_plus_core::project_mcp::{from_config_read, inspect_static_toml};
use codex_plus_core::relay_config::apply_relay_profile_to_home_with_switch_rules;
use codex_plus_core::settings::{RelayMode, RelayProfile};
use serde_json::json;

#[test]
fn scope_buttons_toggle_global_and_move_enabled_definitions_between_projects() {
    use codex_plus_core::project_mcp::{McpScopeChange, change_scope};
    use codex_plus_core::settings::SettingsStore;

    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let project = temp.path().join("workspace");
    fs::create_dir_all(project.join(".codex")).unwrap();
    fs::create_dir(&home).unwrap();
    let global = home.join("config.toml");
    let local = project.join(".codex/config.toml");
    let body = "[mcp_servers.fixture]\ncommand = 'fixture'\nargs = ['dummy-value']\n[mcp_servers.fixture.env]\nKEEP = 'untouched'\n";
    fs::write(&global, format!("# global\n{body}")).unwrap();
    fs::write(&local, "# project\n[features]\nfixture = true\n").unwrap();
    let store = SettingsStore::new(home.join("manager.json"));
    let mut settings = store.load().unwrap();
    settings.relay_context_config_contents = body.into();
    store.save(&settings).unwrap();

    let other = temp.path().join("other");
    fs::create_dir_all(other.join(".codex")).unwrap();
    let other_config = other.join(".codex/config.toml");
    let inspect = |cwd: &std::path::Path| from_config_read(&json!({ "config": {}, "layers": [
        { "name": { "type": "project", "dotCodexFolder": cwd.join(".codex") }, "config": {} }
    ] }), Some(cwd.to_path_buf()), "").unwrap();
    let change = |from: &str, to: &str, enabled: bool, cwd: &std::path::Path, target: Option<&std::path::Path>| {
        let request: McpScopeChange = serde_json::from_value(json!({
            "id": "fixture", "cwd": cwd, "from": from, "to": to, "enabled": enabled,
            "destination": target.map(|path| json!({"cwd": path, "root": path})),
        })).unwrap();
        change_scope(&home, &store, &request, &inspect(cwd), target.map(inspect).as_ref())
    };
    change("global", "global", false, &project, None).unwrap();
    assert!(fs::read_to_string(&global).unwrap().contains("enabled = false"));
    change("global", "global", true, &project, None).unwrap();
    let enabled = fs::read_to_string(&global).unwrap();
    fs::write(&local, "[mcp_servers.fixture]\ncommand = 'other'\n").unwrap();
    assert!(change("global", "project", true, &other, Some(&project)).is_err());
    assert_eq!(fs::read_to_string(&global).unwrap(), enabled);
    assert!(fs::read_to_string(&local).unwrap().contains("other"));

    fs::write(&local, "# project\n[features]\nfixture = true\n").unwrap();
    change("global", "project", true, &other, Some(&project)).unwrap();
    assert!(!fs::read_to_string(&global).unwrap().contains("command"));
    assert!(!store.load().unwrap().relay_context_config_contents.contains("[mcp_servers.fixture]"));
    let local_config: toml::Value = fs::read_to_string(&local).unwrap().parse().unwrap();
    assert_eq!(local_config["mcp_servers"]["fixture"]["env"]["KEEP"].as_str(), Some("untouched"));
    assert_eq!(local_config["features"]["fixture"].as_bool(), Some(true));
    change("project", "project", true, &project, Some(&other)).unwrap();
    assert!(!fs::read_to_string(&local).unwrap().contains("command"));
    assert!(fs::read_to_string(&other_config).unwrap().contains("dummy-value"));
    change("project", "global", true, &other, None).unwrap();
    let restored: toml::Value = fs::read_to_string(&global).unwrap().parse().unwrap();
    assert_eq!(restored["mcp_servers"]["fixture"]["enabled"].as_bool(), Some(true));
    assert_eq!(restored["mcp_servers"]["fixture"]["args"][0].as_str(), Some("dummy-value"));
    assert!(!fs::read_to_string(&other_config).unwrap().contains("command"));
}

#[test]
fn project_report_preserves_native_precedence_and_ignores_disabled_layers() {
    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().join("PMUT_layout");
    let child = project.join("sub");
    fs::create_dir_all(&child).unwrap();
    fs::write(project.join(".fixture-project"), "").unwrap();
    let home = temp.path().join("codex-home");
    let response = json!({
        "config": {"mcp_servers": {"ledit": {"command":"fixture-ledit", "args":["secret-value"], "enabled":true}}},
        "origins": {
            "mcp_servers.ledit.command": {"name":{"type":"user","file":home.join("config.toml")}},
            "mcp_servers.ledit.args.0": {"name":{"type":"project","dotCodexFolder":project.join(".codex")}}
        },
        "layers": [
            {"name":{"type":"project", "dotCodexFolder":child.join(".codex")},
             "disabledReason":"untrusted", "config":{"mcp_servers":{"another":{"command":"ignore"}}}},
            {"name":{"type":"project","dotCodexFolder":project.join(".codex")},
             "disabledReason":null, "config":{"mcp_servers":{"ledit":{"args":["secret-value"]}}}},
            {"name":{"type":"user","file":home.join("config.toml")},
             "disabledReason":null, "config":{"project_root_markers":[".fixture-project"],
             "mcp_servers":{"ledit":{"command":"fixture-ledit"}}}}
        ]
    });
    let scope = from_config_read(&response, Some(child), "[mcp_servers.ledit]\ncommand='template'").unwrap();
    assert_eq!(scope.project_root, Some(project.clone()));
    assert_eq!(scope.trust, "mixed");
    assert_eq!(scope.entries.len(), 1);
    let entry = &scope.entries[0];
    assert_eq!(entry.id, "ledit");
    assert_eq!(entry.origin.source, "project");
    assert_eq!(entry.origin.source_path, Some(project.join(".codex/config.toml")));
    assert_eq!(entry.sources.iter().map(|source| source.source).collect::<Vec<_>>(),
        ["project", "global", "provider"]);
    assert!(entry.field_sources.iter().any(|field| field.field == "args" && field.origin.source == "project"));
    assert!(entry.field_sources.iter().any(|field| field.field == "command" && field.origin.source == "global"));
    assert!(!serde_json::to_string(&scope).unwrap().contains("secret-value"));
    let reopened = from_config_read(&response, scope.cwd, "").unwrap();
    assert_eq!(entry.effective_config_hash, reopened.entries[0].effective_config_hash);
}

#[test]
fn preservation_preference_keeps_public_mcp_layer_when_replaying_profile() {
    let _state = crate::common::global_state_lock();
    let temp = tempfile::tempdir().unwrap();
    fs::write(temp.path().join("config.toml"), "[mcp_servers.ledit]\ncommand = 'old-global'\n").unwrap();
    let common = "[mcp_servers.ledit]\ncommand = 'edited-global'\n";
    codex_plus_core::relay_config::apply_relay_profile_with_preservation(
        temp.path(), &provider(), common, 57321, true,
    ).unwrap();
    let config: toml::Value = fs::read_to_string(temp.path().join("config.toml")).unwrap().parse().unwrap();
    assert_eq!(config["mcp_servers"]["ledit"]["command"].as_str(), Some("edited-global"));
    assert!(config["mcp_servers"]["ledit"].get("url").is_none());
    assert!(config["mcp_servers"].get("virtuoso").is_none());
}

#[test]
fn ordinary_and_untrusted_directories_keep_only_global_mcp() {
    let temp = tempfile::tempdir().unwrap();
    let work = temp.path().join("virtuoso_design");
    fs::create_dir(&work).unwrap();
    let global = json!({"name":{"type":"user","file":temp.path().join("config.toml")},
        "config":{"mcp_servers":{"analog-canvas":{"command":"fixture"}}}});
    let effective = json!({"mcp_servers":{"analog-canvas":{"command":"fixture","enabled":true}}});
    let ordinary = from_config_read(&json!({"config":effective, "layers":[global]}), Some(work.clone()), "").unwrap();
    assert_eq!(ordinary.project_root, None);
    assert_eq!(ordinary.trust, "none");
    assert_eq!(ordinary.entries[0].origin.source, "global");
    let response = json!({"config":effective, "layers":[
        {"name":{"type":"project","dotCodexFolder":work.join(".codex")}, "disabledReason":"untrusted",
         "config":{"mcp_servers":{"virtuoso":{"command":"fixture-virtuoso"}}}},
        global
    ]});
    let untrusted = from_config_read(&response, Some(work), "").unwrap();
    assert_eq!(untrusted.trust, "untrusted");
    assert_eq!(untrusted.entries.len(), 1);
    assert_eq!(untrusted.entries[0].id, "analog-canvas");
}

#[test]
fn static_toml_fallback_reads_global_and_project_layers_with_trust_rules() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("codex-home");
    let trusted_proj = temp.path().join("trusted_proj");
    let untrusted_proj = temp.path().join("untrusted_proj");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(trusted_proj.join(".git")).unwrap();
    fs::create_dir_all(trusted_proj.join(".codex")).unwrap();
    fs::create_dir_all(untrusted_proj.join(".git")).unwrap();
    fs::create_dir_all(untrusted_proj.join(".codex")).unwrap();

    let trusted_key = trusted_proj.to_string_lossy().replace('\\', "\\\\");
    fs::write(
        home.join("config.toml"),
        format!(
            r#"[mcp_servers.global_srv]
command = "node"
args = ["server.js"]

[projects."{trusted_key}"]
trust_level = "trusted"
"#
        ),
    )
    .unwrap();
    fs::write(
        trusted_proj.join(".codex/config.toml"),
        "[mcp_servers.local_srv]\ncommand = 'python'\nargs = ['bridge.py']\n",
    )
    .unwrap();
    fs::write(
        untrusted_proj.join(".codex/config.toml"),
        "[mcp_servers.untrusted_srv]\ncommand = 'python'\n",
    )
    .unwrap();

    let trusted_report = inspect_static_toml(&home, Some(trusted_proj.clone()), "").unwrap();
    assert_eq!(trusted_report.trust, "trusted");
    assert_eq!(trusted_report.project_root, Some(trusted_proj.clone()));
    assert_eq!(trusted_report.project_entries.len(), 1);
    assert_eq!(trusted_report.project_entries[0].id, "local_srv");
    assert!(trusted_report.project_entries[0].active);
    assert!(trusted_report.entries.iter().any(|e| e.id == "global_srv" && e.origin.source == "global"));
    assert!(trusted_report.entries.iter().any(|e| e.id == "local_srv" && e.origin.source == "project"));

    let untrusted_report = inspect_static_toml(&home, Some(untrusted_proj.clone()), "").unwrap();
    assert_eq!(untrusted_report.trust, "untrusted");
    assert_eq!(untrusted_report.project_entries.len(), 1);
    assert!(!untrusted_report.project_entries[0].active);
    use codex_plus_core::project_mcp::project_entry;
    assert!(project_entry(&home, &untrusted_report, "untrusted_srv", "read", None, None).is_err());
    let original = project_entry(&home, &trusted_report, "local_srv", "read", None, None).unwrap();
    assert!(original.contains("bridge.py"));
    let edited = original.replace("bridge.py", "changed.py");
    project_entry(&home, &trusted_report, "local_srv", "save", Some(&original), Some(&edited)).unwrap();
    assert!(project_entry(&home, &trusted_report, "local_srv", "delete", Some(&original), None).is_err());
    let updated = project_entry(&home, &trusted_report, "local_srv", "read", None, None).unwrap();
    assert!(updated.contains("changed.py"));
    project_entry(&home, &trusted_report, "local_srv", "delete", Some(&updated), None).unwrap();
    assert!(!fs::read_to_string(trusted_proj.join(".codex/config.toml")).unwrap().contains("local_srv"));
    assert!(fs::read_to_string(home.join("config.toml")).unwrap().contains("global_srv"));
    assert!(untrusted_report.entries.iter().any(|e| e.id == "global_srv"));
    assert!(!untrusted_report.entries.iter().any(|e| e.id == "untrusted_srv"));
}

#[test]
fn active_workspace_detection_defers_ambiguous_selection() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    let state = temp.path().join(".codex-global-state.json");
    fs::write(&state, json!({"active-workspace-roots":[workspace]}).to_string()).unwrap();
    assert_eq!(
        single_active_workspace_root(temp.path()),
        Some(workspace.clone())
    );
    fs::write(&state, json!({"active-workspace-roots":[workspace,temp.path()]}).to_string()).unwrap();
    assert_eq!(single_active_workspace_root(temp.path()), None);
}

#[test]
fn follow_uses_the_current_accounts_selected_local_project() {
    let temp = tempfile::tempdir().unwrap();
    let pmut = temp.path().join("PMUT_Research");
    let other = temp.path().join("other");
    fs::create_dir(&pmut).unwrap();
    fs::create_dir(&other).unwrap();
    let state_file = temp.path().join(".codex-global-state.json");
    let mut state = json!({
        "electron-renderer-content-owner": "current",
        "electron-owner-value:selected-project:current": {"type":"local","projectId":"pmut"},
        "electron-owner-value:selected-project:other": {"type":"local","projectId":"other"},
        "active-workspace-roots": [other],
        "local-projects": {
            "pmut": {"id":"pmut","rootPaths":[pmut]},
            "other": {"id":"other","rootPaths":[other]},
        },
    });
    let read = |state: &serde_json::Value| {
        fs::write(&state_file, state.to_string()).unwrap();
        single_active_workspace_root(temp.path())
    };
    assert_eq!(read(&state), Some(pmut.clone()));

    // The selected project's primary directory wins over a stale active root.
    state["local-projects"]["pmut"]["rootPaths"] = json!([pmut, other]);
    state["electron-owner-value:active-workspace-roots:current"] = json!([other]);
    assert_eq!(read(&state), Some(pmut.clone()));
    state["local-projects"]["pmut"]["rootPaths"] = json!([temp.path().join("missing"), other]);
    assert_eq!(read(&state), None);

    state["electron-owner-value:selected-project:current"] = json!({"type":"remote","projectId":"pmut"});
    assert_eq!(read(&state), None);
    state["electron-owner-value:selected-project:current"] = serde_json::Value::Null;
    assert_eq!(read(&state), None);
    state.as_object_mut().unwrap().remove("electron-owner-value:selected-project:current");
    assert_eq!(read(&state), Some(other));
    state.as_object_mut().unwrap().remove("electron-owner-value:active-workspace-roots:current");
    assert_eq!(read(&state), None);
}

#[test]
fn follow_reads_live_sqlite_preferences_instead_of_stale_json() {
    let temp = tempfile::tempdir().unwrap();
    let pmut = temp.path().join("PMUT_Research");
    let old = temp.path().join("old");
    fs::create_dir(&pmut).unwrap();
    fs::create_dir(&old).unwrap();
    fs::write(temp.path().join(".codex-global-state.json"), json!({
        "active-workspace-roots": [old],
    }).to_string()).unwrap();
    let db = rusqlite::Connection::open(temp.path().join(".codex-global-state.sqlite")).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE settings (
           scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
           PRIMARY KEY (scope, key)
         ) WITHOUT ROWID;",
    ).unwrap();
    let selection_key = "electron-owner-value:selected-project:current";
    for (scope, key, value) in [
        ("global", "electron-renderer-content-owner", json!("current")),
        ("global", selection_key, json!({"type":"local","projectId":"pmut"})),
        ("global", "electron-owner-value:active-workspace-roots:current", json!([old])),
        ("global", "local-projects", json!({"pmut":{"rootPaths":[pmut, old]}})),
        ("other", selection_key, json!(null)),
    ] {
        db.execute("INSERT INTO settings VALUES (?1, ?2, ?3)", (scope, key, value.to_string())).unwrap();
    }
    assert_eq!(single_active_workspace_root(temp.path()), Some(pmut));
    db.execute("UPDATE settings SET value = 'null' WHERE scope = 'global' AND key = ?1", [selection_key]).unwrap();
    assert_eq!(single_active_workspace_root(temp.path()), None);
}

fn provider() -> RelayProfile {
    RelayProfile {
        id: "fixture-relay".into(),
        relay_mode: RelayMode::PureApi,
        config_contents: r#"model = "fixture"
model_provider = "custom"
project_root_markers = [".wrong-marker"]

[model_providers.custom]
name = "fixture"
wire_api = "responses"
base_url = "https://fixture.invalid/v1"
requires_openai_auth = true

[mcp_servers.ledit]
url = "https://fixture.invalid/mcp"

[mcp_servers.virtuoso]
url = "https://fixture.invalid/virtuoso"

[projects."/snapshot"]
trust_level = "trusted"
"#.into(),
        auth_contents: r#"{"OPENAI_API_KEY":"fixture-only"}"#.into(),
        ..RelayProfile::default()
    }
}

#[test]
fn profile_apply_preserves_global_and_project_references_on_switch_and_restart() {
    let _state = crate::common::global_state_lock();
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let project = temp.path().join("virtuoso_design/.codex");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&project).unwrap();
    let project_config = project.join("config.toml");
    let bytes = b"# independent project\n[mcp_servers.virtuoso]\ncommand = 'fixture'\n";
    fs::write(&project_config, bytes).unwrap();
    fs::write(home.join("config.toml"), r#"project_root_markers = [".fixture-project"]
[mcp_servers.ledit]
command = "fixture-ledit"
enabled = false
[projects."/user"]
trust_level = "untrusted"
"#).unwrap();
    for _ in 0..2 {
        apply_relay_profile_to_home_with_switch_rules(&home, &provider(), "").unwrap();
        let config = fs::read_to_string(home.join("config.toml")).unwrap();
        let config: toml::Value = toml::from_str(&config).unwrap();
        let ledit = &config["mcp_servers"]["ledit"];
        assert_eq!(ledit["command"].as_str(), Some("fixture-ledit"));
        assert_eq!(ledit["enabled"].as_bool(), Some(false));
        assert!(ledit.get("url").is_none());
        assert!(config["mcp_servers"].get("virtuoso").is_none());
        assert_eq!(config["projects"]["/user"]["trust_level"].as_str(), Some("untrusted"));
        assert!(config["projects"].get("/snapshot").is_none());
        assert_eq!(config["project_root_markers"][0].as_str(), Some(".fixture-project"));
        assert_eq!(fs::read(&project_config).unwrap(), bytes);
    }
}

#[test]
fn switching_aborts_before_writing_corrupt_global_config() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("config.toml");
    let invalid = b"[mcp_servers.ledit\ncommand = 'broken'\n";
    fs::write(&path, invalid).unwrap();
    assert!(apply_relay_profile_to_home_with_switch_rules(temp.path(), &provider(), "").is_err());
    assert_eq!(fs::read(path).unwrap(), invalid);
    assert!(!temp.path().join("auth.json").exists());
}

#[test]
fn generated_provider_config_keeps_project_discovery_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let config = temp.path().join("config.toml");
    fs::write(&config, r#"project_root_markers = [".test-project"]
[projects."/test"]
trust_level = "untrusted"
[mcp_servers.global]
command = "fixture"
"#).unwrap();
    codex_plus_core::relay_config::apply_pure_api_config_to_home(
        temp.path(), "https://fixture.invalid/v1", "fixture-only",
    ).unwrap();
    let config: toml::Value = fs::read_to_string(config).unwrap().parse().unwrap();
    assert_eq!(config["project_root_markers"][0].as_str(), Some(".test-project"));
    assert_eq!(config["projects"]["/test"]["trust_level"].as_str(), Some("untrusted"));
    assert_eq!(config["mcp_servers"]["global"]["command"].as_str(), Some("fixture"));
}
