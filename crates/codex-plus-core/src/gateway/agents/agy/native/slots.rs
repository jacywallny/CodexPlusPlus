//! 只切换 AGY 选择槽位的标志。凭据留在各自的 Windows 槽位，不落明文文件。
//! 与模型目录的版本下限分离，按实际桌面版本判断 2.40 宿主能力。
use super::cred::Slot;
use anyhow::{Context, ensure};
use std::{fs, path::{Path, PathBuf}};

fn dual(version: Option<&str>) -> bool {
    use crate::codex_cli_version::CodexVersion;
    version.and_then(CodexVersion::parse)
        .is_some_and(|v| v >= CodexVersion::parse("2.40.0").unwrap())
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Selection {
    primary: PathBuf,
    flags: Vec<PathBuf>,
    dual: bool,
}

impl Selection {
    pub(super) fn read(home: &Path, profile: &Path, version: Option<&str>) -> anyhow::Result<Self> {
        let root = home.join(".gemini");
        let sub = root.join("antigravity");
        let primary = root.join("antigravity-unified-session");
        let mut paths = vec![primary.clone(), root.join("jetski-standalone-oauth-token-unified-session"),
                             sub.join("antigravity-unified-session")];
        for dir in [profile, sub.as_path()] {
            let file = dir.join("credential-user-scope");
            if !file.try_exists()? { continue; }
            let m = fs::symlink_metadata(&file)?;
            ensure!(m.is_file() && m.len() <= 128, "无法确认 AGY 用户范围");
            let scope = fs::read_to_string(file)?;
            let scope = scope.trim();
            if scope.is_empty() { continue; }
            ensure!(scope.len() <= 64 && scope.bytes().all(|b|
                    b.is_ascii_alphanumeric() || b"-_.".contains(&b)), "AGY 用户范围无效");
            let name = format!("antigravity-{scope}-unified-session");
            paths.push(root.join(&name));
            paths.push(sub.join(name));
            break;
        }
        let mut flags = vec![];
        for p in paths {
            if !p.try_exists()? { continue; }
            ensure!(fs::symlink_metadata(&p)?.is_file(), "AGY 槽位标记异常");
            flags.push(p);
        }
        Ok(Self { primary, flags, dual: dual(version) })
    }

    pub fn active(&self) -> Slot {
        if self.flags.is_empty() { Slot::Classic } else { Slot::Unified }
    }

    pub fn target(&self, slot: Slot) -> anyhow::Result<Self> {
        let mut next = self.clone();
        ensure!(self.dual || (self.active() == Slot::Classic && slot == Slot::Classic),
                "无法确认 AGY 2.40 或更新版本，未调整 Unified 登录");
        if self.active() != slot {
            if slot == Slot::Unified {
                next.flags.push(self.primary.clone());
            } else {
                ensure!(self.flags.len() == 1, "存在多个 AGY 登录标记，请先在官方客户端核对");
                check_empty(&self.flags[0])?;
                next.flags.clear();
            }
        }
        Ok(next)
    }

    // 两个方向只涉及一个空标记。回滚使用同一检查，绝不删掉携带内容的文件。
    pub fn change_to(&self, next: &Self) -> anyhow::Result<()> {
        if self == next { return Ok(()); }
        if let [path] = self.flags.as_slice() {
            ensure!(next.flags.is_empty(), "AGY 槽位状态冲突");
            check_empty(path)?;
            fs::remove_file(path).context("无法切换 AGY 登录标记")?;
        } else {
            let [path] = next.flags.as_slice() else { anyhow::bail!("AGY 槽位状态冲突") };
            check_parent(path)?;
            fs::OpenOptions::new().create_new(true).write(true).open(path)
                .context("无法建立 AGY 登录标记")?;
        }
        Ok(())
    }
}

fn check_parent(p: &Path) -> anyhow::Result<()> {
    let folder = p.parent().context("AGY 标记路径无效")?;
    ensure!(fs::symlink_metadata(folder)?.is_dir(), "AGY 登录目录无效");
    Ok(())
}

fn check_empty(p: &Path) -> anyhow::Result<()> {
    check_parent(p)?;
    let m = fs::symlink_metadata(p)?;
    ensure!(m.is_file() && m.len() == 0, "登录标记包含其他数据，未切换");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_native_host_version_and_scoped_marker_are_independent_of_catalog() {
        assert!(!dual(None) && !dual(Some("0.9.5")) && !dual(Some("2.39.99")));
        assert!(dual(Some("2.40.0")) && dual(Some("2.100.0")) && dual(Some("3.0.0")));
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".gemini");
        fs::create_dir_all(dir.join("antigravity")).unwrap();
        fs::write(tmp.path().join("credential-user-scope"), "demo").unwrap();
        let flag = dir.join("antigravity/antigravity-demo-unified-session");
        let read = || Selection::read(tmp.path(), tmp.path(), Some("2.40.0")).unwrap();
        assert_eq!(read().active(), Slot::Classic);
        fs::write(&flag, "").unwrap();
        let old = read();
        assert_eq!(old.active(), Slot::Unified);
        let target = old.target(Slot::Classic).unwrap();
        old.change_to(&target).unwrap();
        assert_eq!(read().active(), Slot::Classic);
        target.change_to(&old).unwrap();
        assert!(flag.exists());
        fs::write(&flag, "foreign").unwrap();
        assert!(read().target(Slot::Classic).is_err());
        assert!(old.change_to(&target).is_err());
        assert_eq!(fs::read_to_string(&flag).unwrap(), "foreign");
    }
}
