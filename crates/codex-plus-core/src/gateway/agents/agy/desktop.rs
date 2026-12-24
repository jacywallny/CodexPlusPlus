//! Windows 桌面端。只操作同一登录会话、同一数据目录的主进程，不结束 CLI 或子进程。
use crate::windows_integration::{self as win, VerifiedStopProcess};
use anyhow::{Context, ensure};
use std::os::windows::process::CommandExt;
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

pub(super) struct RunningDesktop {
    pub process_id: u32,
    pub birth_id: u64,
    pub window_count: usize,
    handle: VerifiedStopProcess,
}

impl RunningDesktop {
    pub fn identity(&self) -> String {
        format!("{}:{}", self.process_id, self.birth_id)
    }
}

fn installation() -> anyhow::Result<PathBuf> {
    registered_installation().map(|(path, _)| path)
}

/// 跟随实际选中的安装，不能拿另一份已卸载或未选中的 AGY 的版本。
pub(crate) fn installed_version() -> Option<String> {
    registered_installation().ok()?.1
}

fn registered_installation() -> anyhow::Result<(PathBuf, Option<String>)> {
    const KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\121a0be4-63bd-531e-acf8-fc3924c7e984";
    let mut paths = Vec::new();
    for entries in [
        win::read_current_user_string_values(KEY),
        win::read_local_machine_string_values(KEY),
    ]
    .into_iter()
    .flatten()
    {
        let version = entries.iter().find(|(name, _)| name.eq_ignore_ascii_case("DisplayVersion"))
            .and_then(|(_, value)| value.clone());
        for (name, value) in entries {
            if name.eq_ignore_ascii_case("DisplayIcon") && let Some(icon) = value {
                paths.push((PathBuf::from(icon.trim_end_matches(",0").trim_matches('"')), version.clone()));
            }
        }
    }
    for (var, suffix) in [
        ("LOCALAPPDATA", r"Programs\Antigravity\Antigravity.exe"),
        ("ProgramFiles", r"Antigravity\Antigravity.exe"),
    ] {
        if let Some(root) = std::env::var_os(var) {
            paths.push((PathBuf::from(root).join(suffix), None));
        }
    }
    paths
        .into_iter()
        .find(|(p, _)| {
            p.is_absolute()
                && p.is_file()
                && p.file_name()
                    .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("Antigravity.exe"))
                && p.with_file_name(r"resources\bin\agy-desktop-helper.exe")
                    .is_file()
        })
        .context("未找到 Antigravity 桌面版，请检查安装位置")
}

/// 只信任实际安装目录内、同一用户会话的本地服务。
pub(super) fn owns_language_server(pid: u32, port: u16) -> bool {
    let Ok(exe) = installation() else { return false };
    let server = exe.with_file_name(r"resources\bin\language_server.exe");
    let Ok(Some(listener)) = win::capture_debug_listener(port, &server) else { return false };
    if listener.process_id != pid { return false; }
    let owner = |id| VerifiedStopProcess::capture(id, false).ok().flatten()?.stop_owner().ok();
    owner(std::process::id()).is_some_and(|me| owner(pid) == Some(me))
}

fn paths_equal_win(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        let s = p.to_string_lossy();
        let trimmed = s.strip_prefix(r"\\?\").unwrap_or(&s);
        trimmed.trim_end_matches(['\\', '/']).replace('/', "\\")
    };
    norm(a).eq_ignore_ascii_case(&norm(b))
}

fn main_args(args: &[String], profile: Option<&Path>) -> bool {
    let mut found = None;
    for arg in args.iter().skip(1) {
        if arg.starts_with("--type") || arg.starts_with("--import") || arg == "main.mjs" {
            return false;
        }
        if let Some(value) = arg.strip_prefix("--user-data-dir=") {
            if found.is_some() || value.is_empty() {
                return false;
            }
            found = Some(Path::new(value));
        } else if arg.to_ascii_lowercase().starts_with("--user-data-dir") {
            return false;
        }
    }
    match (found, profile) {
        (Some(a), Some(b)) => paths_equal_win(a, b),
        (None, None) => true,
        _ => false,
    }
}

fn running(exe: &Path, profile: Option<&Path>) -> anyhow::Result<Option<VerifiedStopProcess>> {
    let owner = VerifiedStopProcess::capture(std::process::id(), false)?
        .context("无法核验管理器进程")?
        .stop_owner()?;
    let mut result = None;
    for process in win::enumerate_processes() {
        if !process.exe_file.eq_ignore_ascii_case("Antigravity.exe")
            || !process.executable_path.as_deref().is_some_and(|p| paths_equal_win(p, exe))
            || win::process_session_id(process.process_id)? != Some(owner.session_id)
        {
            continue;
        }
        let Some(handle) = VerifiedStopProcess::capture(process.process_id, false)? else {
            continue;
        };
        if handle.stop_owner()? != owner
            || !paths_equal_win(&handle.image()?, exe)
            || !main_args(&handle.arguments()?, profile)
        {
            continue;
        }
        ensure!(result.is_none(), "存在多个匹配的 AGY 主进程，请先手动关闭多余窗口");
        result = Some(handle);
    }
    Ok(result)
}

fn desktop_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    &LOCK
}

fn resolve_target() -> anyhow::Result<(PathBuf, Option<PathBuf>)> {
    let exe = installation()?;
    let profile = std::env::var_os("CODEX_PLUS_AGY_USER_DATA_DIR").map(PathBuf::from);
    ensure!(
        profile.as_deref().is_none_or(Path::is_absolute),
        "AGY 数据目录需要绝对路径"
    );
    Ok((exe, profile))
}

const LOCAL_BRIDGE: &str = "--remote-debugging-port=0";

// 已安装 Prism 且用户的开始菜单入口已启用随机端口时，按同一方式打开宿主。
// 只取该开关，禁止将快捷方式的其他参数或目标程序传给子进程。
fn prism_bridge_enabled(exe: &Path, home: &Path, programs: &Path) -> bool {
    if !home.join(".gemini/config/plugins/obsidian-prism/plugin.json").is_file() {
        return false;
    }
    ["Antigravity.lnk", "Antigravity Prism.lnk"].iter().any(|name| {
        let link = programs.join(name);
        if !link.is_file() { return false; }
        let Some((target, args)) = win::shortcut_command(&link) else { return false };
        target.as_os_str().eq_ignore_ascii_case(exe.as_os_str())
            && args.iter().any(|arg| arg == LOCAL_BRIDGE)
            && !args.iter().any(|arg| arg.starts_with("--user-data-dir"))
    })
}

fn use_prism_bridge(exe: &Path) -> bool {
    let Some(appdata) = std::env::var_os("APPDATA") else { return false };
    let programs = PathBuf::from(appdata).join(r"Microsoft\Windows\Start Menu\Programs");
    prism_bridge_enabled(exe, &super::AgentEnv::current().home, &programs)
}

fn identity(process: &VerifiedStopProcess) -> String {
    format!("{}:{}", process.process_id, process.birth_id)
}

/// 查询当前匹配的 AGY 桌面主进程及其可见应用窗口数量。
pub(super) fn inspect_running() -> anyhow::Result<Option<RunningDesktop>> {
    let (exe, profile) = resolve_target()?;
    let Some(handle) = running(&exe, profile.as_deref())? else {
        return Ok(None);
    };
    let window_count = win::visible_app_window_count(handle.process_id);
    Ok(Some(RunningDesktop {
        process_id: handle.process_id,
        birth_id: handle.birth_id,
        window_count,
        handle,
    }))
}

/// 优雅关闭已核验的 AGY 主窗口（仅投递 `WM_CLOSE`，绝不强杀），并可选等待旧的 `language_server` PID 退出。
pub(super) fn close_gracefully(
    current: &RunningDesktop,
    extra_wait_pid: Option<u32>,
) -> anyhow::Result<()> {
    let _guard = desktop_lock()
        .lock()
        .map_err(|_| anyhow::anyhow!("AGY 操作异常"))?;
    let (exe, profile) = resolve_target()?;
    let scope = profile.as_deref();
    let count = win::visible_app_window_count(current.process_id);
    ensure!(count != 0, "未检测到 AGY 主窗口，请先从托盘打开窗口");
    ensure!(count == 1, "检测到多个 AGY 窗口，请先关闭多余窗口后再切号");
    let extra_handle = extra_wait_pid
        .filter(|&p| p != 0 && p != current.process_id)
        .and_then(|pid| VerifiedStopProcess::capture(pid, false).ok().flatten());
    ensure!(
        current.handle.request_main_close()?,
        "请先显示 AGY 主窗口，或从托盘完全退出"
    );
    for _ in 0..100 {
        if !current.handle.is_alive()? {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    ensure!(
        !current.handle.is_alive()?,
        "AGY 仍在运行，请确认保存提示或从托盘完全退出。未强制结束进程"
    );
    if let Some(extra) = extra_handle {
        for _ in 0..60 {
            if !extra.is_alive()? {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        ensure!(
            !extra.is_alive()?,
            "旧的 AGY 后台语言服务仍在退出中，请稍后重试。未写入新凭据"
        );
    }
    ensure!(running(&exe, scope)?.is_none(), "AGY 已自行启动");
    Ok(())
}

/// 启动已核验安装位置的 AGY 桌面版（继承隔离的 `CODEX_PLUS_AGY_USER_DATA_DIR`）。
pub(super) fn launch_desktop() -> anyhow::Result<String> {
    let _guard = desktop_lock()
        .lock()
        .map_err(|_| anyhow::anyhow!("AGY 操作异常"))?;
    let (exe, profile) = resolve_target()?;
    let scope = profile.as_deref();
    ensure!(running(&exe, scope)?.is_none(), "AGY 已自行启动");
    spawn_and_wait(&exe, scope)
}

fn spawn_and_wait(exe: &Path, scope: Option<&Path>) -> anyhow::Result<String> {
    let mut cmd = Command::new(exe);
    cmd.creation_flags(crate::windows_create_no_window());
    if let Some(dir) = scope {
        cmd.arg(format!("--user-data-dir={}", dir.display()));
    } else if use_prism_bridge(exe) {
        cmd.arg(LOCAL_BRIDGE);
    }
    cmd.current_dir(exe.parent().context("安装目录无效")?)
        .env_remove("WEBVIEW2_USER_DATA_FOLDER")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .context("启动 AGY 失败")?;
    for _ in 0..60 {
        std::thread::sleep(Duration::from_millis(250));
        // Electron 启动期间子进程可能刚好退出。只复查进程，绝不重复启动。
        if let Ok(Some(handle)) = running(exe, scope) {
            std::thread::sleep(Duration::from_millis(450));
            if handle.is_alive()? {
                return Ok(identity(&handle));
            }
        }
    }
    anyhow::bail!("尚未确认 AGY 主进程启动，请检查桌面窗口")
}

/// 无 expected 只查询。启动和重启都校验页面最近一次观察到的进程身份。
pub fn desktop(expected: Option<&str>) -> anyhow::Result<String> {
    // 切号从关闭到核验之间也必须排斥普通重启，否则可能提前加载原登录。
    let _action = expected.map(|_| super::native::ACTION.try_lock()
        .map_err(|_| anyhow::anyhow!("AGY 账号操作正在进行中，请稍后再重启"))).transpose()?;
    let _guard = desktop_lock()
        .lock()
        .map_err(|_| anyhow::anyhow!("AGY 操作异常"))?;
    let (exe, profile) = resolve_target()?;
    let scope = profile.as_deref();
    let old = running(&exe, scope)?;
    let state = old.as_ref().map(identity).unwrap_or_default();
    let Some(expected) = expected else {
        return Ok(state);
    };
    ensure!(state == expected, "AGY 状态已改变，请刷新后重试");
    if let Some(handle) = old {
        ensure!(
            handle.request_main_close()?,
            "请先显示 AGY 主窗口，或从托盘完全退出"
        );
        for _ in 0..100 {
            if !handle.is_alive()? {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        ensure!(
            !handle.is_alive()?,
            "AGY 仍在运行，请确认保存提示或从托盘完全退出。未强制结束进程"
        );
    }
    ensure!(running(&exe, scope)?.is_none(), "AGY 已自行启动");
    spawn_and_wait(&exe, scope)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn agy_native_prism_requires_installed_plugin_and_matching_start_menu_entry() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let exe = std::env::current_exe().unwrap();
        let mut shortcut = win::ShortcutSpec {
            path: root.join("Antigravity.lnk"),
            target: exe.clone(),
            arguments: format!("--ignore-certificate-errors {LOCAL_BRIDGE}"),
            working_directory: None, description: String::new(), icon: None, show_minimized: false,
        };
        win::create_shortcut(&shortcut).unwrap();
        assert!(!prism_bridge_enabled(&exe, root, root));
        let plugin = root.join(".gemini/config/plugins/obsidian-prism");
        std::fs::create_dir_all(&plugin).unwrap();
        std::fs::write(plugin.join("plugin.json"), "{}").unwrap();
        assert!(prism_bridge_enabled(&exe, root, root));
        assert!(!prism_bridge_enabled(&root.join("different.exe"), root, root));
        for args in ["--remote-debugging-port=9229", "--remote-debugging-port=0 --user-data-dir=other", ""] {
            shortcut.arguments = args.to_string();
            win::create_shortcut(&shortcut).unwrap();
            assert!(!prism_bridge_enabled(&exe, root, root));
        }
    }
    #[test]
    fn agy_desktop_scope_is_exact() {
        let profile = Some(Path::new(r"D:\test"));
        let args = |s: &str| vec!["Antigravity.exe".into(), s.to_string()];
        assert!(main_args(&args("--no-first-run"), None));
        assert!(!main_args(&args("--type=renderer"), None));
        assert!(!main_args(&args("--import=x"), None));
        assert!(!main_args(&args("--no-first-run"), profile));
        assert!(!main_args(&args(r"--user-data-dir=D:\test"), None));
        assert!(main_args(&args(r"--user-data-dir=D:\test"), profile));
        assert!(!main_args(&args(r"--user-data-dir=D:\test2"), profile));
    }
}
