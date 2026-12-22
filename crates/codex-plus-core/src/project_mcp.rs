use anyhow::Context;
use std::path::Path;

/// Invoked by Codex only when a project config explicitly uses the desktop MCP bridge.
pub fn run_legacy_bridge(args: &[std::ffi::OsString]) -> anyhow::Result<i32> {
    let [server, python, source, project, state] = args else {
        anyhow::bail!("需要提供 MCP 名称、Python、源码、项目和状态目录")
    };
    anyhow::ensure!(server == "virtuoso" || server == "ledit", "不支持该项目 MCP");
    for path in [python, source, project, state] {
        anyhow::ensure!(Path::new(path).is_absolute(), "项目 MCP 需要绝对路径");
    }
    anyhow::ensure!(Path::new(python).is_file(), "找不到项目 MCP 的 Python 运行时");
    anyhow::ensure!(cfg!(windows), "项目 MCP 进程桥目前支持 Windows");
    let mut command = std::process::Command::new(python);
    command
        .args(["-I", "-B", "-c", include_str!("../../../assets/project-mcp/stdio.py")])
        .arg(server)
        .arg("--source").arg(source)
        .arg("--project").arg(project)
        .arg("--state").arg(state);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::windows_create_no_window());
    }
    let status = command.status().context("无法启动项目 MCP 的 Python 桥")?;
    Ok(status.code().unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::run_legacy_bridge;
    #[test]
    fn rejects_incomplete_or_unknown_bridge_before_launching() {
        assert!(run_legacy_bridge(&[]).is_err());
        assert!(run_legacy_bridge(&["unknown", "python", "src", "project", "state"].map(Into::into)).is_err());
        assert!(run_legacy_bridge(&["ledit", "python", "src", "project", "state"].map(Into::into)).is_err());
    }
}
