//! Windows 桌面原生账号。与网关订阅和旧的 Prism 邮箱完全分开。
use crate::gateway::apply::ApplyContext;
use serde::Serialize;
use anyhow::{bail, ensure};
#[cfg(windows)]
mod cred;
#[cfg(windows)]
mod engine;
#[cfg(windows)]
mod host;
#[cfg(windows)]
mod oauth;
#[cfg(windows)]
mod store;
#[cfg(windows)]
mod slots;

#[derive(Serialize)]
pub struct NativeAccount {
    id: String,
    label: String,
    saved: bool,
    slot: &'static str,
    available: bool,
    reason: &'static str,
}

#[derive(Serialize)]
pub struct NativeStatus {
    state: &'static str,
    session: String,
    active: String,
    login_slot: &'static str,
    accounts: Vec<NativeAccount>,
    models: Vec<String>,
}

fn valid(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

// 同一个管理器中，登录、移除、切号和读取列表不能交错。取消登录不排队。
pub(super) static ACTION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 仅在用户明确请求重启现有桌面时调用。首次启动没有需要保护的任务。
#[cfg(windows)]
pub async fn ensure_idle_for_restart(ctx: &ApplyContext) -> anyhow::Result<()> {
    engine::live_allowed()?;
    host::DaemonLiveHostProbe::for_home(&ctx.agent_env.home)?.ensure_idle_for_restart().await
}

pub async fn accounts(ctx: &ApplyContext, session: Option<&str>, target: Option<&str>)
    -> anyhow::Result<NativeStatus>
{
    // 只读列表查询不占用全局互斥锁，避免与登录/切号互相阻塞；实际切号仍独占 ACTION 锁。
    let _guard = if session.is_some() || target.is_some() {
        Some(ACTION.try_lock().map_err(|_| anyhow::anyhow!("账号操作正在进行中"))?)
    } else {
        None
    };
    #[cfg(windows)]
    return engine::accounts(ctx, session, target).await;
    #[cfg(not(windows))]
    {
        let _ = (ctx, session, target);
        bail!("原生账号切换当前仅支持 Windows 桌面版")
    }
}

pub async fn manage(ctx: &ApplyContext, action: &str, id: Option<&str>) -> anyhow::Result<()> {
    #[cfg(windows)]
    {
        if action == "cancel" {
            ensure!(oauth::cancel_login(None), "授权回调已完成，请等待核验");
            return Ok(());
        }
        let _guard = ACTION.try_lock().map_err(|_| anyhow::anyhow!("账号操作正在进行中"))?;
        engine::check_mode(ctx)?;
        engine::live_allowed()?;
        let vault = store::NativeAccountVault::from_apply_context(ctx);
        match (action, id) {
            ("remove", Some(target)) if valid(target) => {
                ensure!(vault.remove_by_id(target)?, "账号已不存在");
                Ok(())
            }
            ("login", target) => {
                ensure!(target.is_none_or(valid), "原生账号操作无效");
                let existing = match target {
                    Some(target_id) => vault.find_by_id(target_id)?,
                    None => None,
                };
                let hint = existing.as_ref().map(|a| a.email.clone());
                let preferred_slot = existing.as_ref().map(|a| a.credential.metadata.slot);
                let http = engine::client()?;
                let pending = oauth::begin_login_with_hint_and_slot(hint.as_deref(), preferred_slot).await?;
                if crate::windows_open_url(&pending.open_url).is_err() {
                    oauth::cancel_login(Some(&pending.login_id));
                    bail!("未能打开 Google 授权页面");
                }
                let (email, cred) = oauth::finish_login(&http, &pending.login_id).await?;
                if let Some(expected_id) = target {
                    ensure!(
                        store::account_id(&email) == expected_id,
                        "浏览器登录的账号（{}）与所选账号不一致，请在 Google 页面选择该账号重新授权",
                        store::mask_email(&email)
                    );
                }
                engine::check_mode(ctx)?;
                vault.upsert(&email, &cred, store::AccountSource::OauthLogin,
                    crate::gateway::subscriptions::oauth::now_ms())?;
                Ok(())
            }
            _ => bail!("原生账号操作无效"),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (ctx, action, id);
        bail!("原生账号管理当前仅支持 Windows 桌面版")
    }
}

#[test]
fn agy_native_rejects_invalid_target() {
    assert!(!valid("../bad"));
    assert!(!valid("alice@example.invalid"));
    assert!(valid(&"a".repeat(32)));
}
