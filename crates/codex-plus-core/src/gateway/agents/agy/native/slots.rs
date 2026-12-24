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

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Selection {
    root: PathBuf,
    profile: PathBuf,
    primary: PathBuf,
    sub_primary: PathBuf,
    flags: Vec<PathBuf>,
    scope: Option<String>,
    dual: bool,
}

impl Selection {
    pub(super) fn read(home: &Path, profile: &Path, version: Option<&str>) -> anyhow::Result<Self> {
        let root = home.join(".gemini");
        // Windows 用户可能将整个 .gemini 迁到另一块盘。把实际目录放入快照，
        // 这样退出期间联接改指向时，即使两边标记同名，也无法通过快照复核。
        #[cfg(windows)]
        let root = resolve_login_root(root)?;
        let sub = root.join("antigravity");
        let primary = root.join("antigravity-unified-session");
        let sub_primary = sub.join("antigravity-unified-session");
        let mut paths = vec![primary.clone(), root.join("jetski-standalone-oauth-token-unified-session"),
                             sub_primary.clone()];
        let mut scope_val = None;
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
            scope_val = Some(scope.to_owned());
            let name = format!("antigravity-{scope}-unified-session");
            paths.push(root.join(&name));
            paths.push(sub.join(name));
            break;
        }
        let mut flags = vec![];
        for p in paths {
            let metadata = match fs::symlink_metadata(&p) {
                Ok(metadata) => metadata,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            };
            ensure!(metadata.is_file(), "AGY 槽位标记异常");
            flags.push(p);
        }
        flags.sort();
        flags.dedup();
        Ok(Self {
            root,
            profile: profile.to_path_buf(),
            primary,
            sub_primary,
            flags,
            scope: scope_val,
            dual: dual(version),
        })
    }

    pub fn active(&self) -> Slot {
        if self.flags.is_empty() { Slot::Classic } else { Slot::Unified }
    }

    /// 重启核验仅比对登录根目录、双槽能力与标记文件；新账号登录后 AGY 可能更新 `credential-user-scope`。
    pub fn matches_post_launch(&self, expected: &Self) -> bool {
        self.root == expected.root
            && self.primary == expected.primary
            && self.flags == expected.flags
            && self.dual == expected.dual
    }

    pub fn scope(&self) -> Option<&str> {
        self.scope.as_deref()
    }

    pub fn app_storage_path(&self) -> PathBuf {
        self.profile.join("app_storage.json")
    }

    pub fn scope_file_paths(&self) -> [PathBuf; 2] {
        [
            self.profile.join("credential-user-scope"),
            self.root.join("antigravity").join("credential-user-scope"),
        ]
    }

    pub fn fallback_token_path(&self, slot: Slot) -> PathBuf {
        match slot {
            Slot::Classic => self.root.join("jetski-standalone-oauth-token"),
            Slot::Unified => self.root.join("jetski-standalone-oauth-token-unified"),
        }
    }

    pub fn target(&self, slot: Slot) -> anyhow::Result<Self> {
        let mut next = self.clone();
        ensure!(self.dual || (self.active() == Slot::Classic && slot == Slot::Classic),
                "无法确认 AGY 2.40 或更新版本，未调整 Unified 登录");
        if slot == Slot::Unified {
            check_parent(&self.primary)?;
            // 仅保留无后缀标记，清掉旧账号残留的 antigravity-<scope>-unified-session，
            // 让 AGY 2.40+ 从新写入的无后缀凭据干净派生新作用域。
            next.flags.clear();
            next.flags.push(self.primary.clone());
            if fs::metadata(self.root.join("antigravity")).is_ok_and(|m| m.is_dir()) {
                next.flags.push(self.sub_primary.clone());
            }
            next.flags.sort();
            next.flags.dedup();
        } else {
            for path in &self.flags {
                check_empty(path)?;
            }
            next.flags.clear();
        }
        Ok(next)
    }

    // 仅操作空标记文件的增删差集。回滚使用同一检查，绝不删掉携带内容的文件。
    pub fn change_to(&self, next: &Self) -> anyhow::Result<()> {
        if self == next { return Ok(()); }
        let to_remove: Vec<&PathBuf> = self.flags.iter().filter(|p| !next.flags.contains(p)).collect();
        let to_create: Vec<&PathBuf> = next.flags.iter().filter(|p| !self.flags.contains(p)).collect();
        for path in &to_remove {
            check_empty(path)?;
        }
        for path in &to_create {
            check_parent(path)?;
        }
        let mut removed: Vec<&PathBuf> = Vec::new();
        let mut created: Vec<&PathBuf> = Vec::new();
        let res = (|| -> anyhow::Result<()> {
            for path in to_remove {
                fs::remove_file(path).context("无法切换 AGY 登录标记")?;
                removed.push(path);
            }
            for path in to_create {
                fs::OpenOptions::new().create_new(true).write(true).open(path)
                    .context("无法建立 AGY 登录标记")?;
                created.push(path);
            }
            Ok(())
        })();
        if let Err(err) = res {
            for path in created.into_iter().rev() {
                let _ = fs::remove_file(path);
            }
            for path in removed.into_iter().rev() {
                let _ = fs::OpenOptions::new().create_new(true).write(true).open(path);
            }
            return Err(err);
        }
        Ok(())
    }
}

#[cfg(windows)]
fn resolve_login_root(root: PathBuf) -> anyhow::Result<PathBuf> {
    use std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use std::path::{Component, Prefix};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE, FileAttributeTagInfo,
            GetFileInformationByHandleEx,
        },
    };

    let metadata = fs::symlink_metadata(&root).context("无法读取 AGY 登录目录")?;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0 {
        ensure!(metadata.is_dir(), "AGY 登录目录无效");
        return Ok(root);
    }

    // 只接受目录联接。符号链接、云文件和其他重解析点不作为登录目录。
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xa000_0003;
    let handle = fs::OpenOptions::new()
        .access_mode(0)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0) // 查询期间禁止替换联接。
        .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
        .open(&root)?;
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    // SAFETY: handle 在调用期间有效，缓冲区与 FileAttributeTagInfo 的类型和长度一致。
    unsafe {
        GetFileInformationByHandleEx(
            HANDLE(handle.as_raw_handle()),
            FileAttributeTagInfo,
            std::ptr::from_mut(&mut info).cast(),
            std::mem::size_of_val(&info) as u32,
        )?;
    }
    ensure!(info.ReparseTag == IO_REPARSE_TAG_MOUNT_POINT, "AGY 登录目录不是有效的目录联接");
    let target = fs::canonicalize(&root).context("无法解析 AGY 登录目录联接")?;
    ensure!(matches!(target.components().next(), Some(Component::Prefix(p))
        if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        && target.parent().is_some() && fs::symlink_metadata(&target)?.is_dir(),
        "AGY 登录目录联接目标无效");
    Ok(target)
}

fn check_parent(p: &Path) -> anyhow::Result<()> {
    let folder = p.parent().context("AGY 标记路径无效")?;
    ensure!(
        fs::metadata(folder).is_ok_and(|m| m.is_dir()) && fs::canonicalize(folder).is_ok(),
        "AGY 登录目录无效"
    );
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

    #[cfg(windows)]
    #[test]
    fn agy_native_junction_selected_by_real_path_and_checked_on_rollback() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join(".gemini");
        let data = tmp.path().join("migrated data");
        fs::create_dir(&data).unwrap();
        let link = std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"]).arg(&root).arg(&data).output().unwrap();
        assert!(link.status.success(), "{link:?}");
        let flag = data.join("antigravity-unified-session");
        fs::write(&flag, "").unwrap();
        let read = || Selection::read(tmp.path(), tmp.path(), Some("2.40.1")).unwrap();
        let before = read();
        assert_eq!(before.active(), Slot::Unified);
        assert_eq!(
            before.primary,
            fs::canonicalize(&data).unwrap().join("antigravity-unified-session")
        );
        let after = before.target(Slot::Classic).unwrap();
        before.change_to(&after).unwrap();
        assert!(!flag.exists() && read() == after);
        let restore = read().target(Slot::Unified).unwrap();
        after.change_to(&restore).unwrap();
        assert!(flag.exists() && read() == before);

        fs::write(&flag, "foreign").unwrap();
        assert!(read().target(Slot::Classic).is_err());
        assert!(before.change_to(&after).is_err());
        assert_eq!(fs::read_to_string(&flag).unwrap(), "foreign");
        fs::rename(&root, tmp.path().join("previous")).unwrap();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("antigravity-unified-session"), "").unwrap();
        assert!(read() != before);
    }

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

    #[test]
    fn agy_native_syncs_and_clears_multiple_empty_unified_markers() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(".gemini");
        let sub = dir.join("antigravity");
        fs::create_dir_all(&sub).unwrap();
        let primary = dir.join("antigravity-unified-session");
        let sub_flag = sub.join("antigravity-unified-session");
        let read = || Selection::read(tmp.path(), tmp.path(), Some("2.43.1")).unwrap();
        let classic = read();
        let unified = classic.target(Slot::Unified).unwrap();
        classic.change_to(&unified).unwrap();
        assert!(primary.is_file() && sub_flag.is_file());
        assert_eq!(read(), unified);
        let back = unified.target(Slot::Classic).unwrap();
        unified.change_to(&back).unwrap();
        assert!(!primary.exists() && !sub_flag.exists());
        assert_eq!(read().active(), Slot::Classic);
    }
}
