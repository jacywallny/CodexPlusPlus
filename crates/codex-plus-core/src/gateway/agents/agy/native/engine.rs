//! 原生账号只接受用户主动 OAuth 授权。浏览列表不读取 Windows 的 AGY 凭据。
//! 先核验目标，再重新核验桌面会话。只在正常退出后提交，只在新会话核对后报告成功。
use super::super::{desktop, direct_state};
use super::cred::{DefaultSystemCredentialStore, SystemCredentialStore, encode_desktop_payload, replace_checked};
use super::host::{DaemonLiveHostProbe, LiveHostProbe, LiveHostSnapshot};
use super::oauth::{self, HttpNativeOAuthClient, NativeOAuthClient, RefreshError};
use super::store::{NativeAccountVault, account_id, mask_email};
use super::{NativeAccount, NativeStatus};
use crate::gateway::apply::ApplyContext;
use crate::gateway::subscriptions::oauth::now_ms;
use anyhow::{Context, bail, ensure};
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
            self.live.email.as_deref().unwrap_or_default()))
    }
    fn ready(&self) -> bool {
        self.windows == 1 && !self.live.busy && !self.live.not_consumer && self.live.email.is_some()
    }
}

// 不在 await 期间保存进程句柄。关闭前用进程创建时间和 PID 再次核对。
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
        let Some(live) = self.probe.probe().await? else { return Ok(None) };
        let current = desktop::inspect_running()?.context("AGY 已退出，请重新检测")?;
        ensure!(before.identity() == current.identity(), "AGY 已重启，请重新检测");
        Ok(Some(Session { desktop: current.identity(), windows: current.window_count, live }))
    }
    async fn close(&self, current: &Session) -> anyhow::Result<()> {
        check_mode(self.ctx)?;
        live_allowed()?;
        let expected = current.desktop.clone();
        let hub = current.live.hub_pid;
        tokio::task::spawn_blocking(move || {
            let now = desktop::inspect_running()?.context("AGY 已退出")?;
            ensure!(now.identity() == expected, "AGY 进程已改变，请重新检测");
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
    let mut accounts = vault.list()?.into_iter().map(|a| NativeAccount {
        available: a.available(), id: a.id, label: a.label, saved: true,
    }).collect::<Vec<_>>();
    let mut active = String::new();
    let mut models = vec![];
    let mut state = "offline";
    if let Some(s) = session {
        state = "unsupported";
        if !s.live.not_consumer && let Some(email) = &s.live.email {
            active = account_id(email);
            models = s.live.models.clone();
            if !accounts.iter().any(|a| a.id == active) {
                accounts.push(NativeAccount {
                    id: active.clone(), label: mask_email(email), saved: false, available: false,
                });
            }
            accounts.sort_by_key(|a| a.id != active);
            state = if s.ready() { "ready" } else { "busy" };
        }
    }
    Ok(NativeStatus {
        state, active, accounts, models, session: session.map(Session::fingerprint).unwrap_or_default(),
    })
}

async fn prepare_target(
    vault: &NativeAccountVault, google: &dyn NativeOAuthClient, target: &str,
) -> anyhow::Result<String> {
    let account = vault.find_by_id(target)?.context("账号已移除，请重新检测")?;
    ensure!(account.available(), "请先重新授权此账号");
    let mut cred = account.credential;
    if oauth::needs_refresh(&cred, now_ms()) {
        cred = match google.refresh(&cred.refresh_token).await {
            Ok(new) => new,
            Err(RefreshError::InvalidGrant(_)) => {
                vault.mark_auth_invalid(&account.email, "invalid_grant")?;
                bail!("目标账号授权已失效，请重新授权");
            }
            Err(_) => bail!("暂时无法刷新目标账号，请检查网络后重试"),
        };
    }
    let verified = google.userinfo_email(&cred.access_token).await.context("无法核验目标账号，未重启 AGY")?;
    ensure!(verified == account.email, "Google 返回的账号与目标不符，未切换");
    let payload = encode_desktop_payload(&cred, &verified, now_ms())?;
    vault.upsert(&verified, &cred, account.source, now_ms())?;
    Ok(payload)
}

async fn checked_session(desktop: &dyn Desktop, expected: &str, target: &str) -> anyhow::Result<Session> {
    let s = desktop.observe().await?.context("请先启动 AGY 并登录个人账号")?;
    ensure!(s.fingerprint() == expected, "AGY 会话已变化，请重新检测");
    ensure!(s.ready(), "请先结束生成、保存草稿并关闭多余窗口");
    ensure!(s.live.email.as_deref().map(account_id).as_deref() != Some(target), "目标已是当前账号");
    Ok(s)
}

// 回滚仅限未启动新实例且登录项仍是本次写入的情况。不能为了回滚强行关闭已启动的窗口。
async fn switch(
    desktop: &dyn Desktop, store: &dyn SystemCredentialStore, google: &dyn NativeOAuthClient,
    vault: &NativeAccountVault, expected: &str, target: &str, attempts: usize,
) -> anyhow::Result<NativeStatus> {
    checked_session(desktop, expected, target).await?;
    let payload = prepare_target(vault, google, target).await?;
    let current = checked_session(desktop, expected, target).await?;
    // 快照仅存在于本次确认操作内。若退出时另一个客户端改写了共享登录则停止。
    let previous = store.read_system_raw().context("无法保留现有登录，未重启 AGY")?;
    desktop.close(&current).await?;
    desktop.closed()?;
    let started = match replace_checked(store, previous.as_deref(), Some(&payload)) {
        Ok(()) => desktop.launch().await,
        Err(e) => Err(e),
    };
    let identity = match started {
        Ok(id) => id,
        Err(_) => {
            desktop.closed().context("AGY 启动状态不确定，请检查当前登录")?;
            if store.read_system_raw()? != previous {
                replace_checked(store, Some(&payload), previous.as_deref())
                    .context("未能安全恢复原登录，请在 AGY 中核对账号")?;
            }
            desktop.launch().await.context("已保留原登录，请手动启动 AGY")?;
            bail!("未能切换，已恢复原登录配置，请核对 AGY");
        }
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(45);
    for i in 0..attempts {
        if tokio::time::Instant::now() >= deadline { break; }
        if i != 0 { tokio::time::sleep(Duration::from_millis(900)).await; }
        let Ok(Ok(Some(next))) = tokio::time::timeout_at(deadline, desktop.observe()).await else { continue };
        if next.desktop != identity || next.desktop == current.desktop || next.live.not_consumer
            || next.live.hub_pid == current.live.hub_pid { continue; }
        if next.live.email.as_deref().map(account_id).as_deref() == Some(target) {
            let _ = vault.mark_used(next.live.email.as_deref().unwrap_or_default(), now_ms());
            return snapshot(vault, Some(&next));
        }
    }
    bail!("重启后未核实目标账号。请在 AGY 检查登录并重新检测，未强制关闭新会话")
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
        (None, None) => match desktop.observe().await {
            Ok(s) => snapshot(&vault, s.as_ref()),
            Err(_) => {
                let mut view = snapshot(&vault, None)?;
                view.state = "unknown";
                Ok(view)
            }
        },
        (Some(expected), Some(id)) if super::valid(expected) && super::valid(id) => {
            switch(&desktop, &DefaultSystemCredentialStore,
                &HttpNativeOAuthClient::new(client()?), &vault, expected, id, 36).await
        }
        _ => bail!("切换请求无效，请刷新账号列表"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::cred::NativeCredential;
    use super::super::store::{DefaultSecretProtector, AccountSource};
    use std::sync::{Mutex, atomic::{AtomicBool, AtomicU32, Ordering::SeqCst}};

    const A: &str = "alpha@example.invalid";
    const B: &str = "bravo@example.invalid";

    struct Fixture {
        login: Mutex<Option<String>>,
        pid: AtomicU32,
        stops: AtomicU32,
        busy: AtomicBool,
        draft: AtomicBool,
        multiple: AtomicBool,
        reject: AtomicBool,
        wrong_user: AtomicBool,
        wrong_host: AtomicBool,
        fail_launch: AtomicBool,
        changed: AtomicBool,
    }
    impl Default for Fixture {
        fn default() -> Self {
            Self {
                login: Mutex::new(Some("original".into())), pid: AtomicU32::new(100),
                stops: AtomicU32::new(0), busy: false.into(), draft: false.into(),
                multiple: false.into(), reject: false.into(), wrong_user: false.into(),
                wrong_host: false.into(), fail_launch: false.into(), changed: false.into(),
            }
        }
    }
    impl SystemCredentialStore for Fixture {
        fn read_system_raw(&self) -> anyhow::Result<Option<String>> {
            Ok(self.login.lock().unwrap().clone())
        }
        fn write_system_raw(&self, value: &str) -> anyhow::Result<()> {
            *self.login.lock().unwrap() = Some(value.into());
            Ok(())
        }
        fn delete_system(&self) -> anyhow::Result<()> {
            *self.login.lock().unwrap() = None;
            Ok(())
        }
    }

    #[async_trait::async_trait]
    impl NativeOAuthClient for Fixture {
        async fn refresh(&self, _: &str) -> Result<NativeCredential, RefreshError> {
            Err(RefreshError::InvalidGrant("expired".into()))
        }
        async fn userinfo_email(&self, access: &str) -> anyhow::Result<String> {
            if self.reject.load(SeqCst) { bail!("offline"); }
            Ok(if self.wrong_user.load(SeqCst) { A } else { access }.to_string())
        }
    }
    #[async_trait::async_trait]
    impl Desktop for Fixture {
        async fn observe(&self) -> anyhow::Result<Option<Session>> {
            let pid = self.pid.load(SeqCst);
            if pid == 0 { return Ok(None); }
            let is_b = self.login.lock().unwrap().as_deref().unwrap_or_default().contains(B)
                && !self.wrong_host.load(SeqCst);
            Ok(Some(Session {
                desktop: pid.to_string(), windows: if self.multiple.load(SeqCst) { 2 } else { 1 },
                live: LiveHostSnapshot {
                    hub_pid: pid + 100, http_port: 2222, not_consumer: false,
                    email: Some(if is_b { B } else { A }.to_string()),
                    models: vec![if is_b { "Carbon" } else { "Neon" }.to_string()],
                    busy: self.busy.load(SeqCst),
                },
            }))
        }
        async fn close(&self, _: &Session) -> anyhow::Result<()> {
            ensure!(!self.draft.load(SeqCst), "veto");
            self.stops.fetch_add(1, SeqCst);
            self.pid.store(0, SeqCst);
            if self.changed.load(SeqCst) { self.write_system_raw("external")?; }
            Ok(())
        }
        fn closed(&self) -> anyhow::Result<()> {
            ensure!(self.pid.load(SeqCst) == 0, "running");
            Ok(())
        }
        async fn launch(&self) -> anyhow::Result<String> {
            if self.fail_launch.swap(false, SeqCst) { bail!("launch failed"); }
            let id = 100 + self.stops.load(SeqCst);
            self.pid.store(id, SeqCst);
            Ok(id.to_string())
        }
    }
    fn seed(tmp: &tempfile::TempDir, expires: u64) -> NativeAccountVault {
        let vault = NativeAccountVault::new(tmp.path().join("accounts.json"), Box::new(DefaultSecretProtector));
        for email in [A, B] {
            let c = NativeCredential { access_token: email.into(), refresh_token: "synthetic".into(),
                id_token: None, expires_at_ms: expires };
            vault.upsert(email, &c, AccountSource::OauthLogin, now_ms()).unwrap();
        }
        vault
    }
    async fn session(f: &Fixture) -> String {
        f.observe().await.unwrap().unwrap().fingerprint()
    }
    #[tokio::test]
    async fn agy_native_windows_roundtrip_without_prism() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        let f = Fixture::default();
        let a = session(&f).await;
        let b = switch(&f, &f, &f, &vault, &a, &account_id(B), 1).await.unwrap();
        assert_eq!(b.active, account_id(B));
        assert_eq!(b.models, ["Carbon"]);
        let raw = serde_json::to_string(&b).unwrap();
        assert!(!raw.contains(A) && !raw.contains(B) && !raw.contains("synthetic"));
        let back = switch(&f, &f, &f, &vault, &b.session, &account_id(A), 1).await.unwrap();
        assert_eq!(back.active, account_id(A));
        assert_eq!(back.models, ["Neon"]);
        assert_ne!(back.session, a);
        assert!(switch(&f, &f, &f, &vault, &a, &account_id(B), 1).await.is_err());
        assert_eq!(f.stops.load(SeqCst), 2);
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
        assert_eq!(f.read_system_raw().unwrap().as_deref(), Some("original"));
    }

    #[tokio::test]
    async fn agy_native_rollback_preserves_external_login_and_rejects_wrong_host() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = seed(&tmp, now_ms() + 3600000);
        for case in ["launch", "external", "identity"] {
            let f = Fixture::default();
            f.fail_launch.store(case == "launch", SeqCst);
            f.wrong_host.store(case == "identity", SeqCst);
            f.changed.store(case == "external", SeqCst);
            let a = session(&f).await;
            assert!(switch(&f, &f, &f, &vault, &a, &account_id(B), 1).await.is_err());
            if case != "identity" {
                let expected = if case == "launch" { "original" } else { "external" };
                assert_eq!(f.read_system_raw().unwrap().as_deref(), Some(expected));
            }
            assert_eq!(f.stops.load(SeqCst), 1);
        }
    }
}
