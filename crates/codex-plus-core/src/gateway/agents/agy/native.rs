//! Only the desktop companion owns Google sessions. This local mailbox carries
//! a one-use request ID, opaque account handles and sanitized display metadata.
use super::direct_state;
use crate::gateway::apply::ApplyContext;
use anyhow::{Context, ensure};
use serde::{Deserialize, Serialize};
use std::{fs, io::{Read, Write}, path::Path, time::{Duration, SystemTime, UNIX_EPOCH}};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeAccount {
    id: String,
    label: String,
    available: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeStatus {
    state: String,
    session: String,
    active: String,
    accounts: Vec<NativeAccount>,
    models: Vec<String>,
}

fn handle(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate(status: &NativeStatus) -> anyhow::Result<()> {
    ensure!(handle(&status.session) && (status.active.is_empty() || handle(&status.active))
        && matches!(status.state.as_str(), "ready" | "busy" | "cancelled" | "pending" | "failed" | "stale" | "unavailable"),
        "AGY 账号组件状态无效");
    ensure!(status.accounts.len() <= 128 && status.models.len() <= 256
        && status.accounts.iter().all(|a| handle(&a.id) && a.label.contains("***")
            && a.label.len() <= 96 && !a.label.chars().any(char::is_control))
        && status.models.iter().all(|m| m.len() <= 160 && !m.contains('@') && !m.chars().any(char::is_control)),
        "AGY 账号组件返回的数据无效");
    Ok(())
}

fn exchange(dir: &Path, session: Option<&str>, target: Option<&str>) -> anyhow::Result<NativeStatus> {
    ensure!(matches!((session, target), (None, None))
        || (session.is_some_and(handle) && target.is_some_and(handle)), "请刷新账号列表");
    ensure!(dir.is_dir() && !dir.is_symlink(), "请先启动带有原生账号组件的 AGY");
    let id = uuid::Uuid::new_v4().simple().to_string();
    let request = dir.join(format!("{id}.request"));
    let response = dir.join(format!("{id}.response"));
    let staging = dir.join(format!("{id}.tmp"));
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
    let data = serde_json::json!({"v":1, "at":now, "session":session, "target":target});
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&staging)?;
    let result = (|| {
        file.write_all(data.to_string().as_bytes())?;
        drop(file);
        fs::rename(&staging, &request)?;
        let start = std::time::Instant::now();
        let limit = Duration::from_secs(if target.is_some() { 100 } else { 8 });
        while start.elapsed() < limit {
            if response.try_exists()? {
                ensure!(!response.is_symlink(), "AGY 账号组件响应无效");
                let mut raw = Vec::new();
                fs::File::open(&response)?.take(65537).read_to_end(&mut raw)?;
                ensure!(raw.len() <= 65536, "AGY 账号组件响应过大");
                let status = serde_json::from_slice(&raw).context("AGY 账号组件响应无效")?;
                validate(&status)?;
                return Ok(status);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        anyhow::bail!("AGY 未及时响应，请核对原生登录状态后刷新")
    })();
    for path in [staging, request, response] { let _ = fs::remove_file(path); }
    result
}

pub fn accounts(ctx: &ApplyContext, session: Option<&str>, target: Option<&str>) -> anyhow::Result<NativeStatus> {
    ensure!(direct_state(ctx).0 == "native"
        && !ctx.gateway.load()?.bindings.get("agy").is_some_and(|b| b.enabled),
        "请先恢复 AGY 原生登录并重启");
    let dir = ctx.agent_env.home.join(".gemini/antigravity/codex-plus-native-v1");
    exchange(&dir, session, target)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn agy_native_rejects_invalid_target_and_unmasked_account() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(exchange(tmp.path(), None, Some("../bad")).is_err());
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0);
        let mut status = NativeStatus { session: "1".repeat(32), active: "2".repeat(32),
            state: "ready".into(), models: vec!["Gemini 4 Neon".into()],
            accounts: vec![NativeAccount { id: "2".repeat(32), label: "full@example.invalid".into(), available: true }] };
        assert!(validate(&status).is_err());
        status.accounts[0].label = "f***l@example.invalid".into();
        validate(&status).unwrap();
    }
}
