use std::{fs, io::ErrorKind, path::{Path, PathBuf}};

use anyhow::{Context, ensure};
use serde::Deserialize;
use toml_edit::{DocumentMut, Item, value};

use super::EffectiveMcp;
use crate::settings::{SettingsStore, atomic_write};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Scope {
    Global,
    Project,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpScopeChange {
    pub id: String,
    pub cwd: Option<PathBuf>,
    from: Scope,
    to: Scope,
    enabled: bool,
}

struct Config {
    path: PathBuf,
    before: Option<String>,
    doc: DocumentMut,
}

impl Config {
    fn read(path: PathBuf) -> anyhow::Result<Self> {
        let before = read(&path)?;
        let doc = parse(before.as_deref().unwrap_or_default())?;
        Ok(Self { path, before, doc })
    }

    fn unchanged(&self) -> anyhow::Result<()> {
        ensure!(read(&self.path)? == self.before, "配置已更改，请刷新后重试");
        Ok(())
    }

    fn write(&self) -> anyhow::Result<()> {
        self.unchanged()?;
        atomic_write(&self.path, self.doc.to_string().as_bytes())
            .map_err(|_| anyhow::anyhow!("无法写入 MCP 配置：{}", self.path.display()))
    }

    fn restore(&self) -> anyhow::Result<()> {
        let written = self.doc.to_string();
        ensure!(read(&self.path)?.as_deref() == Some(written.as_str()),
            "源配置已被其他程序更新，未覆盖新配置：{}", self.path.display());
        // A migration source always exists on disk, except for a parked entry
        // in common settings. In that case the global file is never written.
        let before = self.before.as_deref().context("找不到原配置")?;
        atomic_write(&self.path, before.as_bytes())
            .map_err(|_| anyhow::anyhow!("无法恢复 MCP 配置：{}", self.path.display()))
    }
}

fn read(path: &Path) -> anyhow::Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => anyhow::bail!("无法读取配置：{}", path.display()),
    }
}

fn parse(text: &str) -> anyhow::Result<DocumentMut> {
    let doc = text.parse::<DocumentMut>().map_err(|_| anyhow::anyhow!("配置 TOML 无法解析"))?;
    ensure!(doc.get("mcp_servers").is_none_or(|item| item.as_table_like().is_some()), "MCP 配置必须是 TOML 表");
    Ok(doc)
}

fn entry<'a>(doc: &'a DocumentMut, id: &str) -> Option<&'a Item> {
    doc.get("mcp_servers")?.as_table_like()?.get(id)
}

fn replace(doc: &mut DocumentMut, id: &str, next: Option<Item>) {
    if next.is_some() && doc.get("mcp_servers").is_none() {
        doc["mcp_servers"] = toml_edit::table();
    }
    if let Some(servers) = doc.get_mut("mcp_servers").and_then(Item::as_table_like_mut) {
        if let Some(next) = next {
            servers.insert(id, next);
        } else {
            servers.remove(id);
        }
    }
}

fn project_configs(report: &EffectiveMcp) -> anyhow::Result<Vec<Config>> {
    let (Some(cwd), Some(root)) = (&report.cwd, &report.project_root) else { return Ok(Vec::new()); };
    let cwd = cwd.canonicalize().context("无法定位工作目录")?;
    let root = root.canonicalize().context("无法定位项目根目录")?;
    ensure!(cwd.starts_with(&root), "工作目录不在该项目中");
    let mut configs = Vec::new();
    for dir in cwd.ancestors().take_while(|dir| dir.starts_with(&root)) {
        let path = dir.join(".codex").join("config.toml");
        for candidate in [dir.join(".codex"), path.clone()] {
            match fs::symlink_metadata(&candidate) {
                Ok(_) => {
                    let resolved = candidate.canonicalize().context("无法定位项目配置")?;
                    ensure!(super::path_key(&resolved.to_string_lossy()) == super::path_key(&candidate.to_string_lossy()),
                        "项目配置指向其他位置，已停止写入");
                }
                Err(error) if error.kind() == ErrorKind::NotFound => {},
                Err(_) => anyhow::bail!("无法定位项目配置"),
            }
        }
        configs.push(Config::read(path)?);
    }
    Ok(configs)
}

/// Edit only the selected definition. A project destination can be created at
/// the trusted project root, or an existing declaration edited at its own layer.
/// Settings ownership and both TOML snapshots participate in the same commit.
pub fn change_scope(
    home: &Path,
    store: &SettingsStore,
    request: &McpScopeChange,
    report: &EffectiveMcp,
) -> anyhow::Result<(String, String)> {
    let id = request.id.as_str();
    ensure!(!id.trim().is_empty(), "MCP 名称不能为空");
    ensure!(request.cwd == report.cwd, "项目已更改，请刷新后重试");
    let uses_project = request.from == Scope::Project || request.to == Scope::Project;
    let moving = request.from != request.to;
    ensure!(!uses_project || (report.trust == "trusted" && report.project_root.is_some()), "请先在 Codex 中信任目标项目");
    ensure!(!report.entries.iter().any(|entry| entry.id == id && entry.sources.iter().any(|origin| origin.source == "system" || origin.source == "runtime")),
        "该 MCP 包含系统或运行时配置，不能在此切换");

    let mut global = Config::read(home.join("config.toml"))?;
    let mut settings = store.load()?;
    let mut common = parse(&settings.relay_context_config_contents)?;
    let mut projects = project_configs(report)?;
    let project_matches: Vec<_> = projects.iter().enumerate()
        .filter(|(_, config)| entry(&config.doc, id).is_some()).map(|(index, _)| index).collect();
    let managed = entry(&common, id).is_some();
    let global_live = entry(&global.doc, id).is_some();
    let global_entry = entry(&global.doc, id).or_else(|| entry(&common, id));
    ensure!(project_matches.len() <= 1 && !(global_entry.is_some() && !project_matches.is_empty()),
        "检测到同名 MCP 配置，请先处理冲突");

    let project_index = project_matches.first().copied().or_else(|| projects.len().checked_sub(1));
    let project_config = project_index.map(|index| &projects[index]);
    let original = match request.from {
        Scope::Global => global_entry,
        Scope::Project => project_config.and_then(|config| entry(&config.doc, id)),
    }.context("配置已更改，请刷新后重试")?;
    let mut definition = original.clone();
    let table = definition.as_table_like_mut().context("MCP 条目必须是 TOML 表")?;
    let enabled = table.get("enabled").and_then(Item::as_bool).unwrap_or(true);
    ensure!(!moving || (!enabled && request.enabled), "请先停用当前范围的 MCP，再启用目标范围");
    ensure!(table.get("command").and_then(Item::as_str).is_some_and(|text| !text.trim().is_empty())
        || table.get("url").and_then(Item::as_str).is_some_and(|text| !text.trim().is_empty()),
        "该 MCP 配置缺少连接方式，不能切换");
    table.insert("enabled", value(request.enabled));

    if uses_project {
        let project = project_config.context("找不到项目配置目录")?;
        let global_path = global.path.canonicalize().ok();
        ensure!(global_path.as_ref() != Some(&project.path), "项目配置与全局配置指向同一文件");
    }

    let write_global = request.to == Scope::Global || (moving && global_live);
    if write_global {
        replace(&mut global.doc, id, (request.to == Scope::Global).then(|| definition.clone()));
    }
    if uses_project {
        let project = &mut projects[project_index.context("找不到项目配置目录")?];
        replace(&mut project.doc, id, (request.to == Scope::Project).then(|| definition.clone()));
    }
    if managed {
        replace(&mut common, id, (request.to == Scope::Global).then_some(definition));
    }

    let before_common = settings.relay_context_config_contents.clone();
    let publish = || -> anyhow::Result<()> {
        global.unchanged()?;
        for config in &projects { config.unchanged()?; }
        let project = project_index.map(|index| &projects[index]);
        let write_project = if uses_project { project } else { None };
        // Remove the disabled source first. A failed second write restores it.
        let (first, second) = match request.to {
            Scope::Global => (write_project, write_global.then_some(&global)),
            Scope::Project => (write_global.then_some(&global), write_project),
        };
        let recovery = if moving {
            // Keep the original outside the project in case the manager exits mid-migration.
            let directory = home.join("backups").join("mcp-scope").join(uuid::Uuid::new_v4().to_string());
            let (path, contents) = match first {
                Some(config) => (config.path.to_string_lossy().into_owned(), config.before.as_deref().unwrap_or_default()),
                None => ("管理器公共 MCP 配置".to_owned(), before_common.as_str()),
            };
            atomic_write(&directory.join("source-path.txt"), path.as_bytes())
                .and_then(|_| atomic_write(&directory.join("source.toml"), contents.as_bytes()))
                .map_err(|_| anyhow::anyhow!("无法备份 MCP 源配置"))?;
            Some(directory)
        } else { None };
        if let Some(config) = first { config.write()?; }
        if let Some(config) = second {
            if let Err(error) = config.write() {
                if let Some(source) = first {
                    let path = recovery.as_deref().unwrap_or(home);
                    source.restore().with_context(|| format!("MCP 迁移中断，源配置备份位于 {}", path.display()))?;
                }
                return Err(error);
            }
        }
        Ok(())
    };
    if managed {
        settings.relay_context_config_contents = common.to_string();
        settings.settings_revision = store.save_with_commit(&settings, |_| publish())?;
    } else {
        publish()?;
    }
    Ok((settings.relay_context_config_contents, settings.settings_revision))
}
