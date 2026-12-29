//! 原生账号只接受用户主动 OAuth 授权。浏览列表不读取 Windows 的 AGY 凭据。
//! 先核验目标，再重新核验桌面会话。只在正常退出后提交，只在新会话核对后报告成功。
use super::super::{desktop, direct_state};
use super::cred::{
    DefaultSystemCredentialStore, Metadata, NativeCredential, Slot, SystemCredentialStore,
    atomic_write_text, encode_desktop_payload, payload_email, replace_checked,
    replace_scoped_checked,
};
use super::host::{Activity, DaemonLiveHostProbe, LiveHostSnapshot};
use super::oauth::{self, HttpNativeOAuthClient, NativeOAuthClient, RefreshError};
use super::store::{NativeAccountVault, account_id, mask_email};
use super::{NativeAccount, NativeStatus};
use crate::gateway::apply::ApplyContext;
use crate::gateway::subscriptions::oauth::now_ms;
use anyhow::{Context, bail, ensure};
use std::path::Path;
use std::time::Duration;

pub(super) fn check_mode(ctx: &ApplyContext) -> anyhow::Result<()> {
    ensure!(direct_state(ctx).0 == "native"
        && !ctx.gateway.load()?.bindings.get("agy").is_some_and(|b| b.enabled),
        "请先恢复 AGY 原生登录并重启");
    Ok(())
}

pub(super) fn live_allowed() -> anyhow::Result<()> {
    ensure!(std::env::var_os("CODEX_PLUS_AGY_USER_DATA_DIR").is_none(),
            "隔离配置不允许操作 Windows 共享登录");
    Ok(())
}

pub(super) fn client() -> anyhow::Result<reqwest::Client> {
    reqwest::Client::builder().timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none()).build().context("无法初始化登录客户端")
}

struct Session {
    desktop: String,
    windows: usize,
    live: LiveHostSnapshot,
}

impl Session {
    fn fingerprint(&self) -> String {
        account_id(&format!("{}:{}:{}", self.desktop, self.live.hub_pid,
            self.live.email().unwrap_or_default()))
    }
    // 切号和核验失败后的回滚都要保护窗口中的任务，与当前登录是否可识别无关。
    fn close_blocker(&self) -> Option<&'static str> {
        match (self.windows, self.live.activity) {
            (0, _) => Some("noWindow"),
            (2.., _) => Some("multipleWindows"),
            (1, Activity::Running) => Some("busy"),
            (1, Activity::Unknown) => Some("activityUnknown"),
            (1, Activity::Unavailable) => Some("activityUnavailable"),
            (1, Activity::Idle) => None,
        }
    }
    fn state(&self) -> &'static str {
        if let Some(blocker) = self.close_blocker() {
            return blocker;
        }
        match &self.live.personal_email {
            Ok(_) => "ready",
            Err(issue) => issue.state(),
        }
    }
}

// 关闭前用进程创建时间和 PID 再次核对。
#[async_trait::async_trait]
trait Desktop: Send + Sync {
    async fn observe(&self) -> anyhow::Result<Option<Session>>;
    async fn close(&self, current: &Session) -> anyhow::Result<()>;
    fn closed(&self) -> anyhow::Result<()>;
    async fn launch(&self) -> anyhow::Result<String>;
}

struct WindowsDesktop<'a> {
    ctx: &'a ApplyContext,
    probe: DaemonLiveHostProbe,
}

#[async_trait::async_trait]
impl Desktop for WindowsDesktop<'_> {
    async fn observe(&self) -> anyhow::Result<Option<Session>> {
        check_mode(self.ctx)?;
        let Some(before) = desktop::inspect_running()? else { return Ok(None) };
        let Some(live) = self.probe.probe(&before).await? else { return Ok(None) };
        let current = desktop::inspect_running()?.context("AGY 已退出，请重新检测")?;
        ensure!(before.identity() == current.identity(), "AGY 已重启，请重新检测");
        Ok(Some(Session { desktop: current.identity(), windows: current.window_count, live }))
    }
    async fn close(&self, current: &Session) -> anyhow::Result<()> {
        check_mode(self.ctx)?;
        live_allowed()?;
        let expected = current.desktop.clone();
        let hub = current.live.hub_pid;
        let port = current.live.http_port;
        tokio::task::spawn_blocking(move || {
            let now = desktop::inspect_running()?.context("AGY 已退出")?;
            ensure!(now.identity() == expected, "AGY 进程已改变，请重新检测");
            ensure!(desktop::owns_language_server(&now, hub, port), "AGY 本地服务已重启，请重新检测");
            desktop::close_gracefully(&now, Some(hub))
        }).await?
    }
    fn closed(&self) -> anyhow::Result<()> {
        check_mode(self.ctx)?;
        live_allowed()?;
        ensure!(desktop::inspect_running()?.is_none(), "AGY 已重新启动，未改写登录");
        Ok(())
    }
    async fn launch(&self) -> anyhow::Result<String> {
        self.closed()?;
        tokio::task::spawn_blocking(desktop::launch_desktop).await?
    }
}

fn snapshot(vault: &NativeAccountVault, session: Option<&Session>) -> anyhow::Result<NativeStatus> {
    let mut accounts = vault.list()?.into_iter().map(|a| {
        let available = a.available();
        let reason = a.unavailable_reason();
        NativeAccount {
            slot: a.credential.metadata.slot.label(),
            available,
            reason,
            id: a.id,
            label: a.label,
            saved: true,
        }
    }).collect::<Vec<_>>();
    let mut active = String::new();
    let mut models = vec![];
    let mut state = "offline";
    if let Some(s) = session {
        state = s.state();
        if let Ok(email) = &s.live.personal_email {
            active = account_id(email);
            models = s.live.models.clone();
            if !accounts.iter().any(|a| a.id == active) {
                accounts.push(NativeAccount {
                    slot: "",
                    id: active.clone(),
                    label: mask_email(email),
                    saved: false,
                    available: false,
                    reason: "",
                });
            }
            accounts.sort_by_key(|a| a.id != active);
        }
    }
    Ok(NativeStatus {
        login_slot: oauth::login_slot().label(), state, active, accounts, models, session: session.map(Session::fingerprint).unwrap_or_default(),
    })
}

fn desktop_metadata(v: &serde_json::Value, slot: Slot) -> Metadata {
    let mut meta = Metadata { slot, ..Default::default() };
    meta.inherit(&Metadata {
        slot,
        writer_id: v["writer_id"].as_str().unwrap_or_default().to_string(),
        auth_method: v["auth_method"].as_str().unwrap_or_default().to_string(),
    });
    meta
}

async fn backfill_legacy_scopes(vault: &NativeAccountVault, google: &dyn NativeOAuthClient) {
    let Ok(accounts) = vault.list() else { return };
    for account in accounts {
        if !account.available() || !account.credential.granted_scopes.is_empty() {
            continue;
        }
        let mut cred = account.credential.clone();
        if oauth::needs_refresh(&cred, now_ms()) {
            match google.refresh(cred.metadata.slot, &cred.refresh_token).await {
                Ok(mut next) if next.metadata.slot == cred.metadata.slot => {
                    next.metadata.inherit(&cred.metadata);
                    cred = next;
                    // 立即落盘可能轮换的 refresh_token，避免后续网络抖动丢新凭据。
                    let _ = vault.upsert(&account.email, &cred, account.source.clone(), now_ms());
                }
                Err(RefreshError::InvalidGrant(_)) => {
                    let _ = vault.mark_auth_invalid(&account.email, "invalid_grant");
                    continue;
                }
                Err(RefreshError::MissingScope(_)) => {
                    let _ = vault.mark_auth_invalid(&account.email, "missing_scope");
                    continue;
                }
                _ => continue,
            }
        }
        if cred.granted_scopes.is_empty() {
            let Ok(scopes) = google.token_scopes(&cred.access_token).await else {
                continue;
            };
            cred.granted_scopes = scopes;
        }
        let _ = vault.upsert(&account.email, &cred, account.source, now_ms());
        if !oauth::has_required_native_scopes(&cred.granted_scopes) {
            let _ = vault.mark_auth_invalid(&account.email, "missing_scope");
        }
    }
}

async fn prepare_target(
    vault: &NativeAccountVault, google: &dyn NativeOAuthClient, target: &str,
) -> anyhow::Result<(String, NativeCredential)> {
    let account = vault.find_by_id(target)?.context("账号已移除，请重新检测")?;
    if !account.available() {
        if account.missing_required_scopes() {
            bail!("该账号保存的旧授权缺少 Antigravity 桌面端必需权限（aicode），请重新授权后再切换");
        }
        bail!("请先重新授权此账号");
    }
    let mut cred = account.credential;
    if oauth::needs_refresh(&cred, now_ms()) {
        let previous_scopes = cred.granted_scopes.clone();
        cred = match google.refresh(cred.metadata.slot, &cred.refresh_token).await {
            Ok(mut new) => {
                ensure!(new.metadata.slot == cred.metadata.slot, "刷新返回的登录类型与目标不符");
                new.metadata.inherit(&cred.metadata);
                if new.granted_scopes.is_empty() {
                    new.granted_scopes = previous_scopes;
                }
                new
            },
            Err(RefreshError::InvalidGrant(_)) => {
                vault.mark_auth_invalid(&account.email, "invalid_grant")?;
                bail!("目标账号授权已失效，请重新授权");
            }
            Err(RefreshError::MissingScope(_)) => {
                vault.mark_auth_invalid(&account.email, "missing_scope")?;
                bail!("该账号保存的旧授权缺少 Antigravity 桌面端必需权限（aicode），已停用旧授权；请重新授权后再切换");
            }
            Err(_) => bail!("暂时无法刷新目标账号，请检查网络后重试"),
        };
        // 刷新成功立即持久化，防止后续 token_scopes/userinfo 抖动导致轮换后的 refresh_token 丢失。
        vault.upsert(&account.email, &cred, account.source.clone(), now_ms())?;
    }
    if cred.granted_scopes.is_empty() {
        cred.granted_scopes = google
            .token_scopes(&cred.access_token)
            .await
            .context("无法核验目标账号权限范围，未重启 AGY")?;
    }
    if !oauth::has_required_native_scopes(&cred.granted_scopes) {
        vault.upsert(&account.email, &cred, account.source, now_ms())?;
        vault.mark_auth_invalid(&account.email, "missing_scope")?;
        bail!("该账号保存的旧授权缺少 Antigravity 桌面端必需权限（aicode），已停用旧授权；请重新授权后再切换");
    }
    let verified = google.userinfo_email(&cred.access_token).await.context("无法核验目标账号，未重启 AGY")?;
    ensure!(verified == account.email, "Google 返回的账号与目标不符，未切换");
    vault.upsert(&verified, &cred, account.source, now_ms())?;
    Ok((verified, cred))
}

// 登录刚恢复时，账号与套餐可能分两轮 RPC 才返回。只在同一空闲窗口上短暂重读；
// 任务、窗口或服务发生变化时，交给调用者重新检查，不能用旧结果授权关闭。
async fn read_session(desktop: &dyn Desktop) -> anyhow::Result<Option<Session>> {
    let Some(mut first) = desktop.observe().await? else { return Ok(None) };
    for _ in 0..2 {
        if first.close_blocker().is_some() || first.live.personal_email.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(350)).await;
        let Some(next) = desktop.observe().await? else { return Ok(None) };
        ensure!(first.desktop == next.desktop && first.live.hub_pid == next.live.hub_pid
                && first.live.http_port == next.live.http_port, "AGY 本地服务已重启，请重新检测");
        first = next;
    }
    Ok(Some(first))
}

async fn checked_session(desktop: &dyn Desktop, expected: &str, target: &str) -> anyhow::Result<Session> {
    let s = read_session(desktop).await?.context("请先启动 AGY 并登录个人账号")?;
    ensure!(s.fingerprint() == expected, "AGY 会话已变化，请重新检测");
    ensure!(
        matches!(s.state(), "ready" | "unconfirmedTier" | "identityConflict"),
        "AGY 窗口或任务状态已变化，请重新检测后再切换"
    );
    ensure!(s.live.email().map(account_id).as_deref() != Some(target), "目标已是当前账号");
    Ok(s)
}

fn read_optional_regular(path: &Path) -> anyhow::Result<Option<String>> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    ensure!(meta.is_file(), "AGY 登录辅助文件类型异常");
    Ok(Some(std::fs::read_to_string(path)?))
}

fn plan_app_storage_email(raw: Option<&str>, email: &str) -> Option<String> {
    let mut doc: serde_json::Value = serde_json::from_str(raw?).ok()?;
    let obj = doc.as_object_mut()?;
    let current = obj.get("agy.onboarding.lastLoginUsername")?;
    if current.as_str().is_some_and(|v| v.eq_ignore_ascii_case(email)) {
        return None;
    }
    obj.insert(
        "agy.onboarding.lastLoginUsername".into(),
        serde_json::Value::String(email.to_owned()),
    );
    serde_json::to_string_pretty(&doc).ok()
}

// 回滚仅限未启动新实例且登录项仍是本次写入的情况。不能为了回滚强行关闭已启动的窗口。
async fn switch(
    desktop: &dyn Desktop, store: &dyn SystemCredentialStore, google: &dyn NativeOAuthClient,
    vault: &NativeAccountVault, expected: &str, target: &str, attempts: usize,
) -> anyhow::Result<NativeStatus> {
    checked_session(desktop, expected, target).await?;
    let (email, mut cred) = prepare_target(vault, google, target).await?;
    let slot = cred.metadata.slot;
    let other = slot.other();
    let current = checked_session(desktop, expected, target).await?;
    // 仅在用户确认后读取相关槽位。当前登录与宿主不一致时，不猜测也不改动系统凭据。
    let before = store.selection()?;
    let after = before.target(slot)?;
    let active = before.active();
    let original_unscoped = store.read_system_raw(active).context("无法确认当前登录，未重启 AGY")?;
    let previous = if active == slot { original_unscoped.clone() } else { store.read_system_raw(slot)? };
    let previous_other = if active == other { original_unscoped.clone() } else { store.read_system_raw(other)? };
    let scope = before.scope().map(str::to_owned);
    let previous_other_scoped = match scope.as_deref() {
        Some(s) => store.read_scoped_raw(other, s)?,
        None => None,
    };
    let previous_target_scoped = match scope.as_deref() {
        Some(s) => store.read_scoped_raw(slot, s)?,
        None => None,
    };
    let original = original_unscoped.clone().or_else(|| {
        if active == slot {
            previous_target_scoped.clone()
        } else {
            previous_other_scoped.clone()
        }
    });
    let current_email = current.live.email().map(str::to_owned);
    if current.state() == "ready" {
        let current_email = current_email.as_deref().context("无法核实当前账号")?;
        if let Some(raw) = original.as_deref() {
            let live: serde_json::Value = serde_json::from_str(raw).context("当前槽位格式异常，请在 AGY 核对登录")?;
            let owner = payload_email(&live);
            ensure!(owner.as_deref().is_none_or(|v| v == current_email)
                && (owner.is_some() || (live.get("id_token_email").is_none() && live.get("id_token").is_none()))
                && !(active == Slot::Classic && live["unified"] == true),
                "登录槽位与 AGY 当前账号不符，未重启");
            if owner.is_some() {
                if let Some(mut saved) = vault.find_by_id(&account_id(current_email))?
                    .filter(|a| a.available() && a.credential.metadata.slot == active) {
                    let mut meta = desktop_metadata(&live, active);
                    meta.inherit(&saved.credential.metadata);
                    if meta != saved.credential.metadata {
                        saved.credential.metadata = meta;
                        vault.upsert(current_email, &saved.credential, saved.source, now_ms())?;
                    }
                }
            }
        } else {
            bail!("没有可核实的活动登录槽位，请先在 AGY 中登录个人账号");
        }
    }
    if let Some(old) = previous.as_deref().and_then(|v| serde_json::from_str::<serde_json::Value>(v).ok())
        && payload_email(&old).as_deref() == Some(email.as_str()) {
        let mut meta = desktop_metadata(&old, slot);
        meta.inherit(&cred.metadata);
        cred.metadata = meta;
    }
    cred.metadata.normalize();
    let payload = encode_desktop_payload(&cred, &email, now_ms())?;
    vault.upsert(&email, &cred, super::store::AccountSource::OauthLogin, now_ms())?;
    let current = checked_session(desktop, expected, target).await?;
    desktop.close(&current).await?;
    desktop.closed()?;
    let scoped_unchanged = match scope.as_deref() {
        Some(s) => store.read_scoped_raw(other, s)? == previous_other_scoped
            && store.read_scoped_raw(slot, s)? == previous_target_scoped,
        None => true,
    };
    ensure!(store.selection()? == before
        && store.read_system_raw(active)? == original_unscoped
        && store.read_system_raw(slot)? == previous
        && store.read_system_raw(other)? == previous_other
        && scoped_unchanged,
        "退出期间 AGY 登录已改变，未覆盖。请在 AGY 重新核对");
    let app_storage_path = before.app_storage_path();
    let app_storage_before = read_optional_regular(&app_storage_path)?;
    let app_storage_after = plan_app_storage_email(app_storage_before.as_deref(), &email);
    let scope_paths = before.scope_file_paths();
    let scope_files_before: Vec<(std::path::PathBuf, String)> = scope_paths
        .into_iter()
        .filter_map(|p| read_optional_regular(&p).ok().flatten().map(|raw| (p, raw)))
        .collect();
    let active_fallback_path = before.fallback_token_path(slot);
    let other_fallback_path = before.fallback_token_path(other);
    let active_fallback_before = read_optional_regular(&active_fallback_path)?;
    let other_fallback_before = read_optional_regular(&other_fallback_path)?;

    let mut selected = false;
    let mut cleared_other = false;
    let mut cleared_other_scoped = false;
    let mut cleared_target_scoped = false;
    let mut removed_scope_files: Vec<(std::path::PathBuf, String)> = Vec::new();
    let mut wrote_app_storage = false;
    let mut wrote_active_fallback = false;
    let mut removed_other_fallback = false;
    let commit = (|| -> anyhow::Result<()> {
        replace_checked(store, slot, previous.as_deref(), Some(&payload))?;
        // 同步清理非活跃槽位凭据，严格匹配 AGY 2.40+ 双槽位契约，避免旧 Unified/Classic 凭据劫持或冲突。
        if previous_other.is_some() {
            replace_checked(store, other, previous_other.as_deref(), None)?;
            cleared_other = true;
        }
        if let Some(s) = scope.as_deref() {
            if previous_other_scoped.is_some() {
                replace_scoped_checked(store, other, s, previous_other_scoped.as_deref(), None)?;
                cleared_other_scoped = true;
            }
            if previous_target_scoped.is_some() {
                replace_scoped_checked(store, slot, s, previous_target_scoped.as_deref(), None)?;
                cleared_target_scoped = true;
            }
        }
        for (scope_path, scope_raw) in &scope_files_before {
            if scope_path.exists() {
                std::fs::remove_file(scope_path).context("无法清理旧的 AGY 作用域记录")?;
                removed_scope_files.push((scope_path.clone(), scope_raw.clone()));
            }
        }
        if active_fallback_before.is_some() {
            atomic_write_text(&active_fallback_path, &payload)?;
            wrote_active_fallback = true;
        }
        if other_fallback_before.is_some() {
            std::fs::remove_file(&other_fallback_path).context("无法清理旧的 AGY 备用凭据文件")?;
            removed_other_fallback = true;
        }
        desktop.closed()?;
        ensure!(store.selection()?.matches_post_launch(&before), "登录标记已变化");
        before.change_to(&after)?;
        selected = true;
        if let Some(updated) = app_storage_after.as_deref() {
            atomic_write_text(&app_storage_path, updated)?;
            wrote_app_storage = true;
        }
        ensure!(store.selection()?.matches_post_launch(&after)
            && store.read_system_raw(slot)?.as_deref() == Some(payload.as_str())
            && store.read_system_raw(other)?.is_none(),
            "未能核对 AGY 活动槽位");
        Ok(())
    })();
    let rollback_all = || -> anyhow::Result<()> {
        desktop.closed().context("AGY 启动状态不确定，请检查当前登录")?;
        let actual = store.read_system_raw(slot)?;
        ensure!(actual == previous || actual.as_deref() == Some(payload.as_str()),
                "登录已被其他客户端修改，未自动恢复");
        let actual_other = store.read_system_raw(other)?;
        ensure!(actual_other == previous_other || (cleared_other && actual_other.is_none()),
                "原登录已发生变化，未自动恢复");
        if wrote_app_storage
            && let (Some(orig), Some(written)) = (app_storage_before.as_deref(), app_storage_after.as_deref())
            && read_optional_regular(&app_storage_path)?.as_deref() == Some(written)
        {
            atomic_write_text(&app_storage_path, orig)
                .context("未能恢复 AGY 启动记录，请在 AGY 中核对账号")?;
        }
        if selected {
            ensure!(store.selection()?.matches_post_launch(&after), "登录标记已变化，未自动恢复");
            after.change_to(&before)?;
        }
        for (scope_path, scope_raw) in &removed_scope_files {
            if read_optional_regular(scope_path)?.is_none() {
                atomic_write_text(scope_path, scope_raw)
                    .context("未能恢复 AGY 作用域记录，请在 AGY 中核对账号")?;
            }
        }
        ensure!(store.selection()? == before, "无法确认原有登录标记");
        if removed_other_fallback
            && let Some(orig) = other_fallback_before.as_deref()
            && read_optional_regular(&other_fallback_path)?.is_none()
        {
            atomic_write_text(&other_fallback_path, orig)
                .context("未能恢复旧的 AGY 备用凭据文件")?;
        }
        if wrote_active_fallback
            && let Some(orig) = active_fallback_before.as_deref()
            && read_optional_regular(&active_fallback_path)?.as_deref() == Some(payload.as_str())
        {
            atomic_write_text(&active_fallback_path, orig)
                .context("未能恢复 AGY 备用凭据文件")?;
        }
        if let Some(s) = scope.as_deref() {
            if cleared_target_scoped && store.read_scoped_raw(slot, s)?.is_none() {
                replace_scoped_checked(store, slot, s, None, previous_target_scoped.as_deref())
                    .context("未能安全恢复原作用域登录，请在 AGY 中核对账号")?;
            }
            if cleared_other_scoped && store.read_scoped_raw(other, s)?.is_none() {
                replace_scoped_checked(store, other, s, None, previous_other_scoped.as_deref())
                    .context("未能安全恢复原作用域登录，请在 AGY 中核对账号")?;
            }
        }
        if cleared_other && actual_other != previous_other {
            replace_checked(store, other, None, previous_other.as_deref())
                .context("未能安全恢复原登录，请在 AGY 中核对账号")?;
        }
        if actual != previous {
            replace_checked(store, slot, Some(&payload), previous.as_deref())
                .context("未能安全恢复原登录，请在 AGY 中核对账号")?;
        }
        Ok(())
    };
    let started = match commit {
        Ok(()) => desktop.launch().await.context("未能启动新的 AGY 窗口"),
        Err(e) => Err(e.context("未能写入并核对 AGY 登录")),
    };
    let identity = match started {
        Ok(id) => id,
        Err(error) => {
            rollback_all()?;
            desktop.launch().await.context("已保留原登录，请手动启动 AGY")?;
            bail!("{error}，已恢复原登录并重新打开 AGY");
        }
    };
    // 启动中的第一次 RPC 可能只有缓存的用户资料。必须在同一桌面和同一
    // 语言服务上连续两次读到目标，期间再核对系统登录，避免提前显示成功。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(45);
    let mut confirmed_hub = None;
    let mut last_new_session: Option<Session> = None;
    let mut reason = "未读到新的 AGY 登录状态";
    for i in 0..attempts {
        if i != 0 { tokio::time::sleep(Duration::from_millis(900)).await; }
        if tokio::time::Instant::now() >= deadline { break; }
        let previous_hub = confirmed_hub.take();
        let Ok(Ok(Some(next))) = tokio::time::timeout_at(deadline, desktop.observe()).await else { continue };
        if next.desktop == current.desktop || next.live.hub_pid == current.live.hub_pid {
            continue;
        }
        ensure!(next.desktop == identity, "核验期间 AGY 又被重启，请在新窗口核对登录");
        last_new_session = Some(next);
        let next = last_new_session.as_ref().expect("just stored");
        if next.windows == 0 {
            reason = "AGY 新窗口尚未就绪";
            continue;
        }
        // 启动时不同 RPC 可能短暂返回前一轮的身份/登录方式。只读等待两次完整的成功核验。
        let Some(verified) = next.live.email() else {
            reason = if next.live.has_identity_conflict() {
                "新窗口的登录方式或身份仍不一致"
            } else {
                "新窗口未报告个人登录"
            };
            continue;
        };
        if verified != email {
            reason = if current_email.as_deref() == Some(verified) {
                "重启后 AGY 仍报告原账号"
            } else {
                "重启后 AGY 报告了其他账号"
            };
            continue;
        }
        ensure!(store.selection()?.matches_post_launch(&after), "重启后的活动登录槽位不符，请在 AGY 核对");
        let stored = store.read_system_raw(slot)?.context("重启后未找到目标槽位")?;
        let live: serde_json::Value = serde_json::from_str(&stored).context("未能核实重启后的目标凭据")?;
        ensure!(live["token"]["refresh_token"].as_str() == Some(cred.refresh_token.as_str())
            && payload_email(&live).as_deref() == Some(verified)
            && (slot != Slot::Unified || (live["unified"] == true
                && live["writer_id"].as_str() == Some(cred.metadata.writer_id.as_str()))),
            "重启后登录来源已变化，请重新检测");
        let hub = (next.live.hub_pid, next.live.http_port);
        if previous_hub != Some(hub) {
            confirmed_hub = Some(hub);
            reason = "AGY 目标账号尚未稳定";
            continue;
        }
        let _ = vault.mark_used(verified, now_ms());
        return snapshot(vault, Some(next));
    }
    // 核验超时后只读复查，避免依据旧快照关闭刚开始任务或已被替换的实例。
    if let Some(last) = last_new_session.as_ref()
        && last.close_blocker().is_none()
        && !last.live.has_identity_conflict()
        && let Ok(Some(fresh)) = desktop.observe().await
        && fresh.desktop == last.desktop
        && fresh.live.hub_pid == last.live.hub_pid
        && fresh.live.http_port == last.live.http_port
        && fresh.close_blocker().is_none()
        && !fresh.live.has_identity_conflict()
        && desktop.close(&fresh).await.is_ok()
        && rollback_all().is_ok()
    {
        let _ = desktop.launch().await;
        bail!("{reason}，切换未核实，已自动恢复原登录并重新打开 AGY");
    }
    bail!("{reason}，切换未核实。请在 AGY 检查登录并重新检测")
}

pub(super) async fn accounts(ctx: &ApplyContext, session: Option<&str>, target: Option<&str>)
    -> anyhow::Result<NativeStatus>
{
    check_mode(ctx)?;
    let vault = NativeAccountVault::from_apply_context(ctx);
    if live_allowed().is_err() && session.is_none() && target.is_none() {
        let mut view = snapshot(&vault, None)?;
        view.state = "isolated";
        return Ok(view);
    }
    live_allowed()?;
    let desktop = WindowsDesktop {
        ctx, probe: DaemonLiveHostProbe::for_home(&ctx.agent_env.home)?,
    };
    match (session, target) {
        (None, None) => {
            static BACKFILL_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
            if let Ok(http) = client()
                && !BACKFILL_IN_FLIGHT.swap(true, std::sync::atomic::Ordering::AcqRel)
            {
                let _ = tokio::time::timeout(
                    Duration::from_secs(5),
                    backfill_legacy_scopes(&vault, &HttpNativeOAuthClient::new(http)),
                )
                .await;
                BACKFILL_IN_FLIGHT.store(false, std::sync::atomic::Ordering::Release);
            }
            match read_session(&desktop).await {
                Ok(s) => snapshot(&vault, s.as_ref()),
                Err(_) => {
                    let mut view = snapshot(&vault, None)?;
                    view.state = "unknown";
                    Ok(view)
                }
            }
        },
        (Some(expected), Some(id)) if super::valid(expected) && super::valid(id) => {
            switch(&desktop, &DefaultSystemCredentialStore(&ctx.agent_env.home),
                &HttpNativeOAuthClient::new(client()?), &vault, expected, id, 51).await
        }
        _ => bail!("切换请求无效，请刷新账号列表"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::store::{DefaultSecretProtector, AccountSource};
    use std::sync::{Mutex, atomic::{AtomicBool, AtomicU32, Ordering::SeqCst}};

    const ORIGINAL: &str = r#"{"id_token_email":"alpha@example.invalid","auth_method":"consumer"}"#;
    const A: &str = "alpha@example.invalid";
    const B: &str = "bravo@example.invalid";

    struct Fixture {
        login: Mutex<Option<String>>,
        unified: Mutex<Option<String>>,
        scoped: Mutex<std::collections::BTreeMap<(String, String), String>>,
        home: tempfile::TempDir,
        login_page: AtomicBool,
        loading: AtomicBool,
        launches_observed: AtomicU32,
        stale_observation: AtomicU32,
        alter_observation: Option<(u32, fn(&mut Session))>,
        rewritten: AtomicBool,
        pid: AtomicU32,
        stops: AtomicU32,
        busy: AtomicBool,
        draft: AtomicBool,
        multiple: AtomicBool,
        reject: AtomicBool,
        wrong_user: AtomicBool,
        wrong_host: AtomicBool,
        missing_scope: AtomicBool,
        unconfirmed_restart: AtomicBool,
        fail_launch: AtomicBool,
        changed: AtomicBool,
    }
    impl Default for Fixture {
        fn default() -> Self {
            let home = tempfile::tempdir().unwrap();
            std::fs::create_dir(home.path().join(".gemini")).unwrap();
            Self {
                home, unified: Mutex::new(None), scoped: Mutex::new(std::collections::BTreeMap::new()),
                login_page: false.into(), loading: false.into(), rewritten: false.into(),
                launches_observed: 0.into(), stale_observation: 0.into(), alter_observation: None,
                login: Mutex::new(Some(ORIGINAL.into())), pid: AtomicU32::new(100),
                stops: AtomicU32::new(0), busy: false.into(), draft: false.into(),
                multiple: false.into(), reject: false.into(), wrong_user: false.into(),
                wrong_host: false.into(), missing_scope: false.into(),
                unconfirmed_restart: false.into(),
                fail_launch: false.into(), changed: false.into(),
            }
        }
    }
    impl Fixture {
        fn data(&self, slot: Slot) -> &Mutex<Option<String>> {
            if slot == Slot::Unified { &self.unified } else { &self.login }
        }
    }
    impl SystemCredentialStore for Fixture {
        fn selection(&self) -> anyhow::Result<super::super::slots::Selection> {
            super::super::slots::Selection::read(self.home.path(), self.home.path(), Some("2.40.0"))
        }
        fn read_system_raw(&self, slot: Slot) -> anyhow::Result<Option<String>> {
            Ok(self.data(slot).lock().unwrap().clone())
        }
        fn write_system_raw(&self, slot: Slot, value: &str) -> anyhow::Result<()> {
            assert_eq!(self.pid.load(SeqCst), 0, "旧进程退出前不得写登录");
            *self.data(slot).lock().unwrap() = Some(value.into());
            Ok(())
        }
        fn delete_system(&self, slot: Slot) -> anyhow::Result<()> {
            assert_eq!(self.pid.load(SeqCst), 0);
            *self.data(slot).lock().unwrap() = None;
            Ok(())
        }
        fn read_scoped_raw(&self, slot: Slot, scope: &str) -> anyhow::Result<Option<String>> {
            Ok(self.scoped.lock().unwrap().get(&(slot.label().into(), scope.into())).cloned())
        }
        fn write_scoped_raw(&self, slot: Slot, scope: &str, value: &str) -> anyhow::Result<()> {
            assert_eq!(self.pid.load(SeqCst), 0, "旧进程退出前不得写登录");
            self.scoped.lock().unwrap().insert((slot.label().into(), scope.into()), value.into());
            Ok(())
        }
        fn delete_scoped(&self, slot: Slot, scope: &str) -> anyhow::Result<()> {
            assert_eq!(self.pid.load(SeqCst), 0);
            self.scoped.lock().unwrap().remove(&(slot.label().into(), scope.into()));
            Ok(())
        }
    }

    #[async_trait::async_trait]
    impl NativeOAuthClient for Fixture {
        async fn refresh(&self, _: Slot, _: &str) -> Result<NativeCredential, RefreshError> {
            Err(RefreshError::InvalidGrant("expired".into()))
        }
        async fn userinfo_email(&self, access: &str) -> anyhow::Result<String> {
            if self.reject.load(SeqCst) { bail!("offline"); }
            Ok(if self.wrong_user.load(SeqCst) { A } else { access }.to_string())
        }
        async fn token_scopes(&self, access: &str) -> anyhow::Result<Vec<String>> {
            if self.reject.load(SeqCst) { bail!("offline"); }
            let mut scopes: Vec<String> = oauth::NATIVE_SCOPES.iter().map(|s| (*s).to_owned()).collect();
            if self.missing_scope.load(SeqCst) && access == B {
                scopes.retain(|s| !s.ends_with("/aicode"));
            }
            Ok(scopes)
        }
    }
    #[async_trait::async_trait]
    impl Desktop for Fixture {
        async fn observe(&self) -> anyhow::Result<Option<Session>> {
            let pid = self.pid.load(SeqCst);
            if pid == 0 { return Ok(None); }
            let stale = pid > 100 && self.launches_observed.fetch_add(1, SeqCst) + 1 == self.stale_observation.load(SeqCst);
            let is_b = self.data(self.selection()?.active()).lock().unwrap().as_deref().unwrap_or_default().contains(B)
                && !self.wrong_host.load(SeqCst) && !stale;
            let mut session = Session {
                desktop: pid.to_string(), windows: if self.multiple.load(SeqCst) { 2 } else { 1 },
                live: LiveHostSnapshot {
                    hub_pid: pid + 100, http_port: 2222,
                    personal_email: if pid > 100 && (self.login_page.load(SeqCst) || self.loading.swap(false, SeqCst)) {
                        Err(super::super::host::LoginIssue::MissingEmail)
                    } else if pid > 100 && self.unconfirmed_restart.load(SeqCst) {
                        Err(super::super::host::LoginIssue::UnconfirmedTier)
                    } else {
                        Ok(if is_b { B } else { A }.to_string())
                    },
                    models: vec![if is_b { "Carbon" } else { "Neon" }.to_string()],
                    activity: if self.busy.load(SeqCst) { Activity::Running } else { Activity::Idle },
                },
            };
            if let Some((probe, alter)) = self.alter_observation
                && self.launches_observed.load(SeqCst) == probe
            {
                alter(&mut session);
            }
            Ok(Some(session))
        }
        async fn close(&self, _: &Session) -> anyhow::Result<()> {
            ensure!(!self.draft.load(SeqCst), "veto");
            self.stops.fetch_add(1, SeqCst);
            self.pid.store(0, SeqCst);
            if self.changed.load(SeqCst) { self.write_system_raw(Slot::Classic, "external")?; }
            Ok(())
        }
        fn closed(&self) -> anyhow::Result<()> {
            ensure!(self.pid.load(SeqCst) == 0, "running");
            Ok(())
        }
        async fn launch(&self) -> anyhow::Result<String> {
            if self.fail_launch.swap(false, SeqCst) { bail!("launch failed"); }
            if self.rewritten.load(SeqCst) {
                self.write_system_raw(self.selection()?.active(), r#"{"id_token_email":"bravo@example.invalid"}"#)?;
            }
            let id = 100 + self.stops.load(SeqCst);
            self.pid.store(id, SeqCst);
            Ok(id.to_string())
        }
    }
    fn seed(tmp: &tempfile::TempDir, expires: u64) -> NativeAccountVault {
        let vault = NativeAccountVault::new(tmp.path().join("accounts.json"), Box::new(DefaultSecretProtector));
        for email in [A, B] {
            let c = NativeCredential { access_token: email.into(), refresh_token: "synthetic".into(),
                granted_scopes: Vec::new(), metadata: Default::default(), id_token: None, expires_at_ms: expires };
            vault.upsert(email, &c, AccountSource::OauthLogin, now_ms()).unwrap();
        }
        vault
    }
    async fn session(f: &Fixture) -> String {
        f.observe().await.unwrap().unwrap().fingerprint()
    }

    #[tokio::test]
    async fn agy_native_recovery_requires_one_idle_window_even_with_unconfirmed_identity() {
        use super::super::host::LoginIssue;
        let issues: [fn(&mut Session); 2] = [
            |s| s.live.personal_email = Err(LoginIssue::UnconfirmedTier),
            |s| s.live.personal_email = Err(LoginIssue::Conflict),
        ];
        for alter in issues {
            let f = Fixture { alter_observation: Some((0, alter)), ..Fixture::default() };
            let expected = session(&f).await;
            let target = account_id(B);
            let mut current = checked_session(&f, &expected, &target).await.unwrap();
            assert!(matches!(current.state(), "unconfirmedTier" | "identityConflict"));
            for (windows, activity, state) in [
                (0, Activity::Idle, "noWindow"),
                (2, Activity::Idle, "multipleWindows"),
                (1, Activity::Running, "busy"),
                (1, Activity::Unknown, "activityUnknown"),
                (1, Activity::Unavailable, "activityUnavailable"),
            ] {
                current.windows = windows;
                current.live.activity = activity;
                assert_eq!(current.state(), state);
            }
            f.busy.store(true, SeqCst);
            assert!(checked_session(&f, &expected, &target).await.is_err());
            assert_eq!(f.stops.load(SeqCst), 0);
        }
    }

    #[tokio::test]
    async fn agy_native_timeout_rechecks_the_new_desktop_before_rollback() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        let changes: [fn(&mut Session); 8] = [
            |s| s.live.activity = Activity::Running,
            |s| s.live.activity = Activity::Unknown,
            |s| s.live.activity = Activity::Unavailable,
            |s| s.windows = 0,
            |s| s.windows = 2,
            |s| s.desktop = "external".into(),
            |s| s.live.hub_pid += 1,
            |s| s.live.http_port += 1,
        ];
        for alter in changes {
            // 第一次读取新窗口时空闲但尚未登录。第二次是超时后关闭前的只读复查。
            let f = Fixture { alter_observation: Some((2, alter)), ..Fixture::default() };
            f.login_page.store(true, SeqCst);
            let expected = session(&f).await;
            assert!(switch(&f, &f, &f, &vault, &expected, &account_id(B), 1).await.is_err());
            assert_eq!(f.launches_observed.load(SeqCst), 2);
            assert_eq!(f.stops.load(SeqCst), 1, "仅允许关闭切号前的旧窗口");
            assert_eq!(f.pid.load(SeqCst), 101);
            assert!(f.read_system_raw(Slot::Classic).unwrap().unwrap().contains(B));
        }
    }

    #[tokio::test]
    async fn agy_native_never_confirms_a_target_that_reverts_to_the_original_account() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        let f = Fixture::default();
        f.stale_observation.store(2, SeqCst);
        let a = session(&f).await;
        let error = switch(&f, &f, &f, &vault, &a, &account_id(B), 2).await.err().unwrap();
        assert!(error.to_string().contains("原账号"));
        // 切号前停旧实例（1）+ 核验失败后安全停新实例并回滚（2）。
        assert_eq!(f.stops.load(SeqCst), 2);
        assert_eq!(vault.find_by_id(&account_id(B)).unwrap().unwrap().last_used_at_ms, 0);
    }

    #[tokio::test]
    async fn agy_native_rechecks_loading_identity_without_repeating_switch() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        let f = Fixture::default();
        f.loading.store(true, SeqCst);
        let a = session(&f).await;
        f.stale_observation.store(2, SeqCst);
        let b = switch(&f, &f, &f, &vault, &a, &account_id(B), 4).await.unwrap();
        assert_eq!(b.active, account_id(B));
        assert_eq!(f.launches_observed.load(SeqCst), 4);
        assert_eq!(f.stops.load(SeqCst), 1);
    }

    #[tokio::test]
    async fn agy_native_rechecks_startup_without_another_restart_or_stale_session() {
        let f = Fixture::default();
        f.pid.store(101, SeqCst);
        f.loading.store(true, SeqCst);
        let current = read_session(&f).await.unwrap().unwrap();
        assert_eq!(current.live.email(), Some(A));
        assert_eq!(f.launches_observed.load(SeqCst), 2);
        assert_eq!(f.stops.load(SeqCst), 0);

        let changed = Fixture { alter_observation: Some((2, |s| s.live.hub_pid += 1)), ..Fixture::default() };
        changed.pid.store(101, SeqCst);
        changed.loading.store(true, SeqCst);
        assert!(read_session(&changed).await.is_err());
        assert_eq!(changed.stops.load(SeqCst), 0);

        f.loading.store(true, SeqCst);
        f.busy.store(true, SeqCst);
        assert_eq!(read_session(&f).await.unwrap().unwrap().state(), "busy");
        assert_eq!(f.launches_observed.load(SeqCst), 3);
    }

    #[tokio::test]
    async fn agy_native_transient_auth_conflict_requires_two_clean_reads_without_replaying_switch() {
        use super::super::host::LoginIssue;
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        let f = Fixture {
            alter_observation: Some((2, |s| s.live.personal_email = Err(LoginIssue::Conflict))),
            ..Fixture::default()
        };
        let expected = session(&f).await;
        let result = switch(&f, &f, &f, &vault, &expected, &account_id(B), 4).await.unwrap();
        assert_eq!(result.active, account_id(B));
        assert_eq!(f.launches_observed.load(SeqCst), 4);
        assert_eq!(f.stops.load(SeqCst), 1);

        let blocked = Fixture {
            alter_observation: Some((1, |s| s.live.personal_email = Err(LoginIssue::Unsupported))),
            ..Fixture::default()
        };
        let expected = session(&blocked).await;
        assert!(switch(&blocked, &blocked, &blocked, &vault, &expected, &account_id(B), 1).await.is_err());
        assert_eq!(blocked.stops.load(SeqCst), 1);
    }

    #[tokio::test]
    async fn agy_native_windows_roundtrip_without_prism() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        let f = Fixture::default();
        let a = session(&f).await;
        let b = switch(&f, &f, &f, &vault, &a, &account_id(B), 2).await.unwrap();
        assert_eq!(b.active, account_id(B));
        assert_eq!(b.models, ["Carbon"]);
        let raw = serde_json::to_string(&b).unwrap();
        assert!(!raw.contains(A) && !raw.contains(B) && !raw.contains("synthetic"));
        let back = switch(&f, &f, &f, &vault, &b.session, &account_id(A), 2).await.unwrap();
        assert_eq!(back.active, account_id(A));
        assert_eq!(back.models, ["Neon"]);
        assert_ne!(back.session, a);
        assert!(switch(&f, &f, &f, &vault, &a, &account_id(B), 1).await.is_err());
        assert_eq!(f.stops.load(SeqCst), 2);
    }

    fn unified(vault: &NativeAccountVault, email: &str) {
        let mut entry = vault.find_by_id(&account_id(email)).unwrap().unwrap();
        entry.credential.metadata.slot = Slot::Unified;
        vault.upsert(email, &entry.credential, entry.source, now_ms()).unwrap();
    }

    #[tokio::test]
    async fn agy_native_unified_selected_after_exit_and_preserves_classic_on_rollback() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        unified(&vault, B);
        let f = Fixture::default();
        std::fs::write(f.home.path().join("credential-user-scope"), "u1234abcd").unwrap();
        let storage_path = f.home.path().join("app_storage.json");
        std::fs::write(&storage_path, serde_json::json!({
            "agy.onboarding.lastLoginUsername": A,
            "keep": true
        }).to_string()).unwrap();
        let fallback_classic = f.home.path().join(".gemini/jetski-standalone-oauth-token");
        std::fs::write(&fallback_classic, ORIGINAL).unwrap();
        let writer = "Z".repeat(43);
        let old = serde_json::json!({"unified":true,"writer_id":writer,"auth_method":"consumer_2","id_token_email":B}).to_string();
        *f.unified.lock().unwrap() = Some(old.clone());
        f.scoped.lock().unwrap().insert(("Classic".into(), "u1234abcd".into()), "stale-scoped".into());
        f.fail_launch.store(true, SeqCst);
        let a = session(&f).await;
        assert!(switch(&f, &f, &f, &vault, &a, &account_id(B), 1).await.is_err());
        assert_eq!(f.read_system_raw(Slot::Classic).unwrap().as_deref(), Some(ORIGINAL));
        assert_eq!(f.read_system_raw(Slot::Unified).unwrap(), Some(old));
        assert_eq!(f.read_scoped_raw(Slot::Classic, "u1234abcd").unwrap().as_deref(), Some("stale-scoped"));
        assert_eq!(f.selection().unwrap().active(), Slot::Classic);
        assert_eq!(std::fs::read_to_string(&fallback_classic).unwrap(), ORIGINAL);
        let rolled_storage: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&storage_path).unwrap()).unwrap();
        assert_eq!(rolled_storage["agy.onboarding.lastLoginUsername"], A);

        let a = session(&f).await;
        let b = switch(&f, &f, &f, &vault, &a, &account_id(B), 2).await.unwrap();
        assert_eq!(b.active, account_id(B));
        assert_eq!(f.selection().unwrap().active(), Slot::Unified);
        assert_eq!(f.read_system_raw(Slot::Classic).unwrap(), None);
        assert_eq!(f.read_scoped_raw(Slot::Classic, "u1234abcd").unwrap(), None);
        assert!(!fallback_classic.exists());
        let after_b_storage: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&storage_path).unwrap()).unwrap();
        assert_eq!(after_b_storage["agy.onboarding.lastLoginUsername"], B);
        assert_eq!(after_b_storage["keep"], true);
        let written = f.read_system_raw(Slot::Unified).unwrap().unwrap();
        let v: serde_json::Value = serde_json::from_str(&written).unwrap();
        assert_eq!(v["writer_id"], writer);
        assert_eq!(v["auth_method"], "consumer_2");
        assert_eq!(v["unified"], true);
        // 模拟 AGY 在新账号登录后更新了 credential-user-scope，验证复核与回切不受影响。
        let before_scope_change = f.selection().unwrap();
        std::fs::write(f.home.path().join("credential-user-scope"), "u9999ffff").unwrap();
        let after_scope_change = f.selection().unwrap();
        assert_ne!(before_scope_change, after_scope_change);
        assert!(after_scope_change.matches_post_launch(&before_scope_change));
        let back = switch(&f, &f, &f, &vault, &b.session, &account_id(A), 2).await.unwrap();
        assert_eq!(back.active, account_id(A));
        assert_eq!(f.selection().unwrap().active(), Slot::Classic);
        assert_eq!(f.read_system_raw(Slot::Unified).unwrap(), None);
        let after_a_storage: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&storage_path).unwrap()).unwrap();
        assert_eq!(after_a_storage["agy.onboarding.lastLoginUsername"], A);
    }

    #[tokio::test]
    async fn agy_native_unified_roundtrip_retains_each_accounts_own_writer() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        for email in [A,B] { unified(&vault, email); }
        let f = Fixture::default();
        let writer = "Q".repeat(43);
        *f.unified.lock().unwrap() = Some(serde_json::json!({
            "unified":true, "id_token_email":A, "writer_id":writer, "auth_method":"sign-in.v2"
        }).to_string());
        let before = f.selection().unwrap();
        before.change_to(&before.target(Slot::Unified).unwrap()).unwrap();
        let a = session(&f).await;
        let b = switch(&f, &f, &f, &vault, &a, &account_id(B), 2).await.unwrap();
        let b_meta = vault.find_by_id(&account_id(B)).unwrap().unwrap().credential.metadata;
        assert_eq!(b_meta.writer_id.len(), 43);
        assert_ne!(b_meta.writer_id, writer);
        assert_eq!(b_meta.auth_method, "consumer");
        let back = switch(&f, &f, &f, &vault, &b.session, &account_id(A), 2).await.unwrap();
        assert_eq!(back.active, account_id(A));
        let v: serde_json::Value = serde_json::from_str(&f.read_system_raw(Slot::Unified).unwrap().unwrap()).unwrap();
        assert_eq!(v["writer_id"], writer);
        assert_eq!(v["auth_method"], "sign-in.v2");
        assert_eq!(f.read_system_raw(Slot::Classic).unwrap(), None);
    }

    #[tokio::test]
    async fn agy_unified_pro_enables_saved_classic_accounts_only_when_ready() {
        use super::super::host::personal_email;
        use serde_json::json;
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        let f = Fixture::default();
        let mut s = f.observe().await.unwrap().unwrap();
        let auth = json!({"authResult":{"unified":true, "hasValidAuth":true, "grantedScopes":[]}});
        let mut user = json!({"userStatus":{
            "email":"current@example.invalid", "userTier":{"id":"g1-pro-tier", "name":"Google AI Pro"},
            "planStatus":{"planInfo":{"teamsTier":"TEAMS_TIER_PRO","planName":"Pro"}}
        }});
        s.live.personal_email = personal_email(&auth, &user);
        let view = snapshot(&vault, Some(&s)).unwrap();
        assert_eq!(view.state, "ready");
        assert_eq!(view.accounts.iter().filter(|a| a.saved && a.available && a.slot == "Classic").count(), 2);
        assert!(!serde_json::to_string(&view).unwrap().contains("current@example.invalid"));
        s.live.activity = Activity::Running;
        assert_eq!(snapshot(&vault, Some(&s)).unwrap().state, "busy");
        s.live.activity = Activity::Unknown;
        assert_eq!(snapshot(&vault, Some(&s)).unwrap().state, "activityUnknown");
        s.live.activity = Activity::Unavailable;
        assert_eq!(snapshot(&vault, Some(&s)).unwrap().state, "activityUnavailable");
        s.live.activity = Activity::Idle;
        s.windows = 0;
        assert_eq!(snapshot(&vault, Some(&s)).unwrap().state, "noWindow");
        s.windows = 2;
        assert_eq!(snapshot(&vault, Some(&s)).unwrap().state, "multipleWindows");
        s.windows = 1;
        assert_eq!(snapshot(&vault, Some(&s)).unwrap().state, "ready");
        user["userStatus"]["userTier"] = json!({"name":"Google AI Pro"});
        s.live.personal_email = personal_email(&auth, &user);
        assert_ne!(s.state(), "ready");
        let blocked = snapshot(&vault, Some(&s)).unwrap();
        assert_eq!(blocked.state, "unconfirmedTier");
        assert!(blocked.active.is_empty() && blocked.models.is_empty());
        assert_eq!(f.stops.load(SeqCst), 0);
    }

    #[tokio::test]
    async fn agy_native_preflight_never_writes_on_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        let f = Fixture::default();
        let a = session(&f).await;
        for flag in [&f.busy, &f.draft, &f.multiple, &f.reject, &f.wrong_user] {
            flag.store(true, SeqCst);
            assert!(switch(&f, &f, &f, &vault, &a, &account_id(B), 1).await.is_err());
            flag.store(false, SeqCst);
        }
        let expired = seed(&tmp, 0);
        assert!(switch(&f, &f, &f, &expired, &a, &account_id(B), 1).await.is_err());
        assert!(!expired.find_by_id(&account_id(B)).unwrap().unwrap().available());
        assert_eq!(f.stops.load(SeqCst), 0);
        assert_eq!(f.read_system_raw(Slot::Classic).unwrap().as_deref(), Some(ORIGINAL));

        // 旧保险库 token 未过期但缺少 aicode 权限时：不关 AGY、不覆盖系统凭据，立即停用旧授权并支持重授权恢复。
        let legacy = seed(&tmp, now_ms() + 3600000);
        f.missing_scope.store(true, SeqCst);
        let err = switch(&f, &f, &f, &legacy, &a, &account_id(B), 1).await.err().unwrap();
        assert!(err.to_string().contains("aicode"));
        assert_eq!(f.stops.load(SeqCst), 0);
        assert_eq!(f.read_system_raw(Slot::Classic).unwrap().as_deref(), Some(ORIGINAL));
        let disabled = legacy.find_by_id(&account_id(B)).unwrap().unwrap();
        assert!(!disabled.available());
        assert_eq!(disabled.unavailable_reason(), "missingScope");
        let view = snapshot(&legacy, f.observe().await.unwrap().as_ref()).unwrap();
        let b_view = view.accounts.iter().find(|x| x.id == account_id(B)).unwrap();
        assert!(!b_view.available && b_view.reason == "missingScope");

        // 打开列表时的后台旧记录巡检同样只标记缺 aicode 的账号，保留完整权限账号。
        let scan_vault = seed(&tmp, now_ms() + 3600000);
        backfill_legacy_scopes(&scan_vault, &f).await;
        assert!(scan_vault.find_by_id(&account_id(A)).unwrap().unwrap().available());
        assert!(!scan_vault.find_by_id(&account_id(B)).unwrap().unwrap().available());

        // 重新授权完整 6 项权限后恢复可切换。
        f.missing_scope.store(false, SeqCst);
        let fixed_cred = NativeCredential {
            access_token: B.into(),
            refresh_token: "synthetic-fixed".into(),
            expires_at_ms: now_ms() + 3600000,
            id_token: None,
            granted_scopes: oauth::NATIVE_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
            metadata: Default::default(),
        };
        legacy.upsert(B, &fixed_cred, AccountSource::OauthLogin, now_ms()).unwrap();
        let switched = switch(&f, &f, &f, &legacy, &a, &account_id(B), 2).await.unwrap();
        assert_eq!(switched.active, account_id(B));
    }

    #[tokio::test]
    async fn agy_native_rollback_preserves_external_login_and_rejects_wrong_host() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        for case in ["launch", "external", "identity", "page", "manual", "unconfirmed"] {
            let f = Fixture::default();
            f.login_page.store(case == "page", SeqCst);
            f.unconfirmed_restart.store(case == "unconfirmed", SeqCst);
            f.rewritten.store(case == "manual", SeqCst);
            f.fail_launch.store(case == "launch", SeqCst);
            f.wrong_host.store(case == "identity", SeqCst);
            f.changed.store(case == "external", SeqCst);
            let a = session(&f).await;
            assert!(switch(&f, &f, &f, &vault, &a, &account_id(B), 1).await.is_err());
            if matches!(case, "launch" | "external") {
                let expected = if case == "launch" { ORIGINAL } else { "external" };
                assert_eq!(f.read_system_raw(Slot::Classic).unwrap().as_deref(), Some(expected));
                assert_eq!(f.stops.load(SeqCst), 1);
            } else if case == "manual" {
                // 启动后检测到外部手动切号时提前保护性退出，不关闭外部实例也不覆盖外部登录。
                assert_eq!(f.stops.load(SeqCst), 1);
            } else {
                // 启动后仍报原账号、卡在登录页或未核实状态超时：安全停掉新实例并回滚切号前凭据。
                assert_eq!(f.stops.load(SeqCst), 2);
            }
        }
    }
}
