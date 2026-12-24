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
    pub destination: Option<McpProjectDestination>,
}

#[derive(Deserialize)]
pub struct McpProjectDestination {
    pub cwd: PathBuf,
    root: PathBuf,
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

/// Only access a unique, active declaration. Never expose complete definitions in list responses.
pub fn project_entry(home: &Path, report: &EffectiveMcp, id: &str, action: &str,
    expected: Option<&str>, body: Option<&str>) -> anyhow::Result<String> {
    ensure!(report.trust == "trusted", "请先在 Codex 中信任项目");
    let declarations: Vec<_> = report.project_entries.iter().filter(|d| d.id == id).collect();
    ensure!(declarations.len() == 1 && declarations[0].active, "项目配置未生效或存在同名冲突");
    let global = Config::read(home.join("config.toml"))?;
    ensure!(entry(&global.doc, id).is_none(), "全局存在同名 MCP");
    let mut configs = project_configs(report)?;
    ensure!(configs.iter().filter(|c| entry(&c.doc, id).is_some()).count() == 1, "项目配置已变化");
    let file = configs.iter_mut().find(|c| entry(&c.doc, id).is_some()).context("找不到项目条目")?;
    ensure!(file.path.canonicalize()? == declarations[0].source_path.canonicalize()?
        && global.path.canonicalize().ok() != Some(file.path.canonicalize()?), "项目配置路径已变化");
    let original = entry(&file.doc, id).context("找不到项目条目")?;
    let table = original.as_table_like().context("项目条目必须是 TOML 表")?;
    let mut document = DocumentMut::new();
    for (key, item) in table.iter() { document.insert(key, item.clone()); }
    let current = document.to_string();
    if action == "read" { return Ok(current); }
    ensure!(expected == Some(current.as_str()), "条目已变化，请重新打开");
    let next = match action {
        "delete" => None,
        "save" => {
            let doc = parse(body.context("缺少配置")?)?;
            ensure!(["command", "url"].into_iter().filter(|k| doc.get(k).and_then(Item::as_str)
                .is_some_and(|v| !v.trim().is_empty())).count() == 1, "请配置命令或 URL");
            Some(Item::Table(doc.as_table().clone()))
        }
        _ => anyhow::bail!("未知操作"),
    };
    global.unchanged()?;
    let backup = home.join("backups").join("mcp-scope").join(uuid::Uuid::new_v4().to_string());
    fs::create_dir_all(&backup)?;
    atomic_write(&backup.join("source-path.txt"), file.path.to_string_lossy().as_bytes())?;
    atomic_write(&backup.join("source.toml"), file.before.as_deref().context("项目配置不存在")?.as_bytes())?;
    replace(&mut file.doc, id, next);
    file.write()?;
    Ok(String::new())
}

/// Edit only the selected definition. A project destination can be created at
/// the trusted project root, or an existing declaration edited at its own layer.
/// Settings ownership and both TOML snapshots participate in the same commit.
pub fn change_scope(
    home: &Path,
    store: &SettingsStore,
    request: &McpScopeChange,
    report: &EffectiveMcp,
    destination: Option<&EffectiveMcp>,
) -> anyhow::Result<(String, String)> {
    let id = request.id.as_str();
    ensure!(!id.trim().is_empty(), "MCP 名称不能为空");
    ensure!(request.cwd == report.cwd, "项目已更改，请刷新后重试");
    if let Some(selection) = &request.destination {
        let target = destination.context("找不到目标项目")?;
        ensure!(request.to == Scope::Project && target.cwd.as_ref() == Some(&selection.cwd)
            && target.project_root.as_ref() == Some(&selection.root), "目标项目已更改，请重新选择目录");
    }
    let target = destination.unwrap_or(report);
    for (must_be_trusted, config) in [(request.from == Scope::Project, report), (request.to == Scope::Project, target)] {
        ensure!(!must_be_trusted || (config.trust == "trusted" && config.project_root.is_some()), "请先在 Codex 中信任项目");
        ensure!(!config.entries.iter().any(|entry| entry.id == id && entry.sources.iter().any(|origin| origin.source == "system" || origin.source == "runtime")),
            "该 MCP 包含系统或运行时配置，不能在此切换");
    }

    let global = Config::read(home.join("config.toml"))?;
    let mut settings = store.load()?;
    let mut common = parse(&settings.relay_context_config_contents)?;
    let projects = project_configs(report)?;
    let matching: Vec<_> = projects.iter().filter(|config| entry(&config.doc, id).is_some()).collect();
    let managed = entry(&common, id).is_some();
    let global_live = entry(&global.doc, id).is_some();
    let global_entry = entry(&global.doc, id).or_else(|| entry(&common, id));
    ensure!(matching.len() <= 1 && !(global_entry.is_some() && !matching.is_empty()),
        "检测到同名 MCP 配置，请先处理冲突");
    let source_project = matching.first().copied();
    let original = match request.from {
        Scope::Global => global_entry,
        Scope::Project => source_project.and_then(|config| entry(&config.doc, id)),
    }.context("配置已更改，请刷新后重试")?;
    let targets = if destination.is_some() { project_configs(target)? } else { Vec::new() };
    let target_stack = if destination.is_some() { &targets } else { &projects };
    let source_path = match request.from {
        Scope::Global => global.path.clone(),
        Scope::Project => source_project.context("找不到源项目配置")?.path.clone(),
    };
    let scoped_path = match request.to {
        Scope::Global => global.path.clone(),
        Scope::Project => {
            ensure!(target_stack.iter().all(|config| config.path == source_path || entry(&config.doc, id).is_none()),
                "目标项目已有同名 MCP，已保留原配置");
            target_stack.iter().find(|config| config.path == source_path).or_else(|| target_stack.last())
                .context("找不到项目配置目录")?.path.clone()
        }
    };
    let moving = source_path != scoped_path;
    ensure!(!moving || request.enabled, "迁移时必须启用目标范围");
    let mut definition = original.clone();
    let table = definition.as_table_like_mut().context("MCP 条目必须是 TOML 表")?;
    ensure!(table.get("command").and_then(Item::as_str).is_some_and(|text| !text.trim().is_empty())
        || table.get("url").and_then(Item::as_str).is_some_and(|text| !text.trim().is_empty()),
        "该 MCP 配置缺少连接方式，不能切换");
    table.insert("enabled", value(request.enabled));

    let global_path = global.path.canonicalize().ok();
    ensure!(projects.iter().chain(&targets).all(|config| global_path.as_ref() != Some(&config.path)),
        "项目配置与全局配置指向同一文件");
    let mut configs = std::collections::BTreeMap::new();
    for config in std::iter::once(global).chain(projects).chain(targets) {
        if let Some(existing) = configs.insert(config.path.clone(), config) {
            ensure!(existing.before == configs[&existing.path].before, "配置已更改，请刷新后重试");
        }
    }
    let remove_source = moving && (request.from == Scope::Project || global_live);
    if remove_source {
        replace(&mut configs.get_mut(&source_path).context("找不到源配置")?.doc, id, None);
    }
    replace(&mut configs.get_mut(&scoped_path).context("找不到目标配置")?.doc, id, Some(definition.clone()));
    let sync_common = managed
        || (request.to == Scope::Global && !settings.relay_context_config_contents.trim().is_empty());
    if sync_common {
        replace(&mut common, id, (request.to == Scope::Global).then_some(definition));
    }

    let before_common = settings.relay_context_config_contents.clone();
    let mut created_backups: Vec<PathBuf> = Vec::new();
    let mut publish = || -> anyhow::Result<()> {
        for config in configs.values() { config.unchanged()?; }
        // Remove the source before enabling the destination. Restore it if the second write fails.
        let first = remove_source.then(|| &configs[&source_path]);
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
            created_backups.push(directory.clone());
            Some(directory)
        } else { None };
        if let Some(config) = first { config.write()?; }
        if let Err(error) = configs[&scoped_path].write() {
            if let Some(source) = first {
                let path = recovery.as_deref().unwrap_or(home);
                source.restore().with_context(|| format!("MCP 迁移中断，源配置备份位于 {}", path.display()))?;
            }
            return Err(error);
        }
        Ok(())
    };
    if sync_common {
        settings.relay_context_config_contents = common.to_string();
        settings.settings_revision = store.save_with_commit(&settings, |_| publish())?;
    } else {
        publish()?;
    }
    // 仅在文件发布与 settings.json 提交全部成功后才清理含明文凭据的临时备份目录。
    for directory in created_backups {
        let _ = std::fs::remove_file(directory.join("source-path.txt"));
        let _ = std::fs::remove_file(directory.join("source.toml"));
        let _ = std::fs::remove_dir(&directory);
    }
    Ok((settings.relay_context_config_contents, settings.settings_revision))
}
