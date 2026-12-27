fn extract_tauri_conf_version(contents: &str) -> Option<String> {
    for line in contents.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("\"version\"") {
            let rest = rest.trim_start().strip_prefix(':')?.trim_start();
            let rest = rest.strip_prefix('"')?;
            let end = rest.find('"')?;
            let ver = rest[..end].trim();
            if !ver.is_empty() {
                return Some(ver.to_owned());
            }
        }
    }
    None
}

fn to_public_version(version: &str) -> String {
    match version.split_once('+') {
        Some((base, revision)) if !base.contains('-') && revision.parse::<u16>().is_ok() => {
            format!("{base}.{revision}")
        }
        _ => version.to_owned(),
    }
}

fn main() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let raw_version = std::fs::read_to_string("tauri.conf.json")
        .ok()
        .and_then(|text| extract_tauri_conf_version(&text))
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned());
    let public_ver = to_public_version(&raw_version);
    let out_dir = std::env::var_os("OUT_DIR").expect("OUT_DIR must be set");
    let ver_file = std::path::Path::new(&out_dir).join("app_public_version.txt");
    if std::fs::read_to_string(&ver_file).ok().as_deref() != Some(public_ver.as_str()) {
        std::fs::write(&ver_file, &public_ver).expect("failed to write app_public_version.txt");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        // Windows MSVC 默认主线程栈仅 1 MiB，深层异步/协议代理链路容易栈溢出；提升到 8 MiB。
        println!("cargo:rustc-link-arg=/STACK:8388608");
        // 正式发布包不分发 62 MB PDB，跳过 MSVC link.exe 生成调试符号以加速链接并减少磁盘写入。
        if std::env::var("PROFILE").as_deref() == Ok("release") {
            println!("cargo:rustc-link-arg=/DEBUG:NONE");
        }
    }
    let windows = tauri_build::WindowsAttributes::new()
        .app_manifest(include_str!("windows-app-manifest.xml"));
    let attrs = tauri_build::Attributes::new().windows_attributes(windows);
    tauri_build::try_build(attrs).expect("failed to run Tauri build script");
}
