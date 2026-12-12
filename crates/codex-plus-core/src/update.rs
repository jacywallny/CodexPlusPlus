use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[cfg(any(target_os = "macos", test))]
pub mod macos;

pub const DEFAULT_REPOSITORY: &str = "jacywallny/CodexPlusPlus";
pub const DEFAULT_LATEST_JSON_URL: &str =
    "https://github.com/jacywallny/CodexPlusPlus/releases/latest/download/latest.json";
const UPDATE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const UPDATE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseAsset {
    pub name: String,
    pub browser_download_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Release {
    pub version: String,
    pub url: String,
    pub body: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateCheck {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_summary: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub update_available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateInstall {
    pub release: Release,
    pub installer_path: PathBuf,
    pub launched: bool,
}

/// 更新过程中可被前端消费的真实阶段。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateStage {
    Downloading,
    Writing,
    Launching,
}

/// 传给 UI 的进度事件；percent 仅在下载阶段且响应带 Content-Length 时存在。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub stage: UpdateStage,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<f64>,
    pub elapsed_ms: u64,
}

pub fn parse_version_tag(value: &str) -> anyhow::Result<Vec<u64>> {
    let normalized = value.trim().trim_start_matches(['v', 'V']);
    let mut digits = String::new();
    for ch in normalized.chars() {
        if ch.is_ascii_digit() || ch == '.' {
            digits.push(ch);
        } else {
            break;
        }
    }
    if digits.is_empty() {
        anyhow::bail!("Invalid version tag: {value}");
    }
    digits
        .split('.')
        .map(|part| part.parse::<u64>().map_err(Into::into))
        .collect()
}

pub fn is_newer_version(candidate: &str, current: &str) -> anyhow::Result<bool> {
    let mut left = parse_version_tag(candidate)?;
    let mut right = parse_version_tag(current)?;
    let len = left.len().max(right.len());
    left.resize(len, 0);
    right.resize(len, 0);
    if left == right {
        return Ok(match (candidate.split_once('-'), current.split_once('-')) {
            (None, Some(_)) => true,
            (Some((_, a)), Some((_, b))) => {
                let key = |s: &str| s.split('.').map(|part| (part.parse::<u64>().ok(), part.to_owned())).collect::<Vec<_>>();
                key(a) > key(b)
            }
            _ => false,
        });
    }
    Ok(left > right)
}

pub fn release_from_github_payload(payload: &Value) -> anyhow::Result<Release> {
    let version = payload
        .get("tag_name")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("release payload missing tag_name"))?
        .to_string();
    let assets = payload
        .get("assets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|asset| {
            Some((
                asset.get("name")?.as_str()?.to_string(),
                asset.get("browser_download_url")?.as_str()?.to_string(),
            ))
        })
        .collect::<Vec<_>>();
    let selected = select_update_asset(&assets);
    Ok(Release {
        version,
        url: payload
            .get("html_url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        body: payload
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        asset_name: selected.as_ref().map(|asset| asset.name.clone()),
        asset_url: selected.map(|asset| asset.browser_download_url),
    })
}

pub fn release_from_latest_json_payload(payload: &Value) -> anyhow::Result<Release> {
    let version = payload
        .get("version")
        .or_else(|| payload.get("tag_name"))
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("latest.json missing version"))?
        .to_string();
    let assets = payload
        .get("assets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|asset| {
            let name = asset.get("name")?.as_str()?.to_string();
            let url = asset
                .get("url")
                .or_else(|| asset.get("browser_download_url"))?
                .as_str()?
                .to_string();
            Some((name, url))
        })
        .collect::<Vec<_>>();
    let selected = select_update_asset(&assets);
    Ok(Release {
        version,
        url: payload
            .get("url")
            .or_else(|| payload.get("html_url"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        body: payload
            .get("body")
            .or_else(|| payload.get("release_summary"))
            .or_else(|| payload.get("notes"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        asset_name: selected.as_ref().map(|asset| asset.name.clone()),
        asset_url: selected.map(|asset| asset.browser_download_url),
    })
}

pub fn select_update_asset(assets: &[(String, String)]) -> Option<ReleaseAsset> {
    select_update_asset_by(assets, platform_asset_rank)
}

/// 按给定的打分函数挑附件：分数越小越好，2 及以上视为不可用，同分时先出现者胜。
/// 打分函数单独传入，测试可以不依赖编译机的系统和架构。
fn select_update_asset_by(
    assets: &[(String, String)],
    rank_of: impl Fn(&str) -> u8,
) -> Option<ReleaseAsset> {
    let named = assets
        .iter()
        .filter(|(name, url)| !name.trim().is_empty() && !url.trim().is_empty());
    let mut best: Option<(u8, &str, &str)> = None;
    for (name, url) in named {
        let rank = rank_of(&name.to_ascii_lowercase());
        if rank >= 2 {
            continue;
        }
        if best.map_or(true, |(r, _, _)| rank < r) {
            best = Some((rank, name.as_str(), url.as_str()));
        }
    }
    best.map(|(_, name, url)| ReleaseAsset {
        name: name.to_string(),
        browser_download_url: url.to_string(),
    })
}

pub async fn fetch_latest_release(latest_json_url: &str) -> anyhow::Result<Release> {
    let client = update_http_client()?;
    let payload = client
        .get(latest_json_url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    release_from_latest_json_payload(&payload)
}

async fn fetch_personal_previews() -> anyhow::Result<Vec<Value>> {
    Ok(update_http_client()?
        .get(format!("https://api.github.com/repos/{DEFAULT_REPOSITORY}/releases?per_page=20"))
        .timeout(Duration::from_secs(15))
        .send().await?.error_for_status()?.json().await?)
}

pub async fn check_for_update(current_version: &str) -> anyhow::Result<UpdateCheck> {
    let mut release = fetch_latest_release(DEFAULT_LATEST_JSON_URL).await?;
    let beta = crate::settings::SettingsStore::default().load().is_ok_and(|s| s.update_channel == "beta");
    if beta && let Ok(releases) = fetch_personal_previews().await {
        for payload in releases {
            if payload["draft"] != false || payload["prerelease"] != true { continue; }
            if let Ok(candidate) = release_from_github_payload(&payload)
                && candidate.asset_url.is_some()
                && is_newer_version(&candidate.version, &release.version).unwrap_or(false)
            {
                release = candidate;
            }
        }
    }
    let update_available = is_newer_version(&release.version, current_version)?;
    Ok(UpdateCheck {
        current_version: current_version.to_string(),
        latest_version: Some(release.version),
        release_summary: release.body,
        asset_name: release.asset_name,
        asset_url: release.asset_url,
        update_available,
    })
}

pub async fn perform_update(
    release: &Release,
    download_dir: &Path,
) -> anyhow::Result<UpdateInstall> {
    perform_update_with_progress(release, download_dir, |_| {}).await
}

pub async fn perform_update_with_progress<F>(
    release: &Release,
    download_dir: &Path,
    mut on_progress: F,
) -> anyhow::Result<UpdateInstall>
where
    F: FnMut(UpdateProgress) + Send,
{
    // 后台已经下好（「有可用更新时自动下载」）就直接用，不再下载一遍。
    let (installer_path, downloaded_bytes, total_bytes) = match verified_cached_installer(release, download_dir).await? {
        Some((path, bytes)) => (path, bytes, Some(bytes)),
        None => download_release_asset_with_progress(release, download_dir, &mut on_progress).await?,
    };

    let launch_started = Instant::now();
    on_progress(UpdateProgress {
        stage: UpdateStage::Launching,
        downloaded_bytes,
        total_bytes,
        percent: None,
        elapsed_ms: 0,
    });
    #[cfg(target_os = "macos")]
    let launch_result = {
        let path = installer_path.clone();
        let version = release.version.clone();
        tokio::task::spawn_blocking(move || macos::launch_update(&path, &version))
            .await
            .map_err(|error| anyhow::anyhow!("准备 macOS 自动更新失败：{error}"))?
    };
    #[cfg(not(target_os = "macos"))]
    let launch_result = launch_installer(&installer_path);
    if let Err(error) = launch_result {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "update.launch.failed",
            json!({
                "version": release.version,
                "assetName": release.asset_name,
                "installerPath": installer_path.to_string_lossy(),
                "elapsedMs": launch_started.elapsed().as_millis() as u64,
                "error": error.to_string()
            }),
        );
        return Err(error);
    }
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "update.launch.completed",
        json!({
            "version": release.version,
            "assetName": release.asset_name,
            "installerPath": installer_path.to_string_lossy(),
            "elapsedMs": launch_started.elapsed().as_millis() as u64
        }),
    );
    Ok(UpdateInstall {
        release: release.clone(),
        installer_path,
        launched: true,
    })
}

/// 只下载、不安装：「有可用更新时自动下载」在后台调用，用户点「安装」时 [perform_update_with_progress]
/// 直接用下好的安装包。已经下好的不再下载。返回安装包路径。
pub async fn download_update_with_progress<F>(
    release: &Release,
    download_dir: &Path,
    mut on_progress: F,
) -> anyhow::Result<PathBuf>
where
    F: FnMut(UpdateProgress) + Send,
{
    if let Some((path, _)) = verified_cached_installer(release, download_dir).await? {
        return Ok(path);
    }
    let (path, _, _) = download_release_asset_with_progress(release, download_dir, &mut on_progress).await?;
    Ok(path)
}

/// 下载完成的标记文件：安装包旁边的 `<安装包>.complete`，内容是安装包字节数。
/// 只有标记在、且字节数和安装包一致，才算下好了（下到一半退出、或文件被改过都不算）。
fn completion_marker(path: &Path) -> PathBuf {
    let mut name = path.file_name().map(|name| name.to_os_string()).unwrap_or_default();
    name.push(".complete");
    path.with_file_name(name)
}

/// 这个版本的安装包是否已经完整下载：返回路径和字节数。
pub fn downloaded_installer(release: &Release, download_dir: &Path) -> Option<(PathBuf, u64)> {
    let name = release.asset_name.as_ref()?;
    let path = download_dir.join(safe_asset_name(name).ok()?);
    let expected: u64 = std::fs::read_to_string(completion_marker(&path)).ok()?.trim().parse().ok()?;
    let actual = std::fs::metadata(&path).ok()?.len();
    (expected > 0 && expected == actual).then_some((path, actual))
}

async fn verified_cached_installer(
    release: &Release,
    download_dir: &Path,
) -> anyhow::Result<Option<(PathBuf, u64)>> {
    let Some((path, size)) = downloaded_installer(release, download_dir) else {
        return Ok(None);
    };
    if let Some(expected) = expected_personal_asset_sha256(release).await? {
        let candidate = path.clone();
        let actual = tokio::task::spawn_blocking(move || -> std::io::Result<String> {
            let mut file = std::fs::File::open(candidate)?;
            let mut hash = Sha256::new();
            std::io::copy(&mut file, &mut hash)?;
            Ok(format!("{:x}", hash.finalize()))
        })
        .await??;
        anyhow::ensure!(actual == expected, "缓存安装包 SHA-256 校验失败");
    }
    Ok(Some((path, size)))
}

pub fn apply_download_mirror(official_url: &str, mirror: &str) -> anyhow::Result<String> {
    let mirror = mirror.trim();
    if mirror.is_empty() {
        return Ok(official_url.to_string());
    }
    let parsed = reqwest::Url::parse(mirror)
        .map_err(|error| anyhow::anyhow!("下载源地址格式无效：{error}"))?;
    anyhow::ensure!(parsed.username().is_empty() && parsed.password().is_none()
        && parsed.query().is_none() && parsed.fragment().is_none(), "下载源不支持凭据、查询参数或片段");
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]");
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && loopback) {
        anyhow::bail!("下载源必须使用 https:// 地址");
    }
    if mirror.contains("{url}") {
        Ok(mirror.replace("{url}", official_url))
    } else {
        Ok(format!("{}/{}", mirror.trim_end_matches('/'), official_url))
    }
}

async fn download_release_asset_with_progress<F>(
    release: &Release,
    download_dir: &Path,
    on_progress: &mut F,
) -> anyhow::Result<(PathBuf, u64, Option<u64>)>
where
    F: FnMut(UpdateProgress),
{
    let url = release
        .asset_url
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("没有可下载的 Release asset"))?;
    let mirror = crate::settings::SettingsStore::default().load().map(|s| s.update_download_mirror).unwrap_or_default();
    // 下载地址可经镜像代理，摘要的信任来源始终是个人仓库中的原始发布。
    if !mirror.trim().is_empty() && is_personal_asset(release)
        && let Ok(proxy) = apply_download_mirror(url, &mirror)
        && let Ok(installer) = download_from_source(release, download_dir, on_progress, &proxy).await
    {
        return Ok(installer);
    }
    download_from_source(release, download_dir, on_progress, url).await
}

async fn download_from_source<F>(
    release: &Release,
    download_dir: &Path,
    on_progress: &mut F,
    url: &str,
) -> anyhow::Result<(PathBuf, u64, Option<u64>)>
where
    F: FnMut(UpdateProgress),
{
    let download_started = Instant::now();
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "update.perform.start",
        json!({
            "version": release.version,
            "assetName": release.asset_name,
            "assetUrl": url,
            "downloadTimeoutSeconds": UPDATE_DOWNLOAD_TIMEOUT.as_secs()
        }),
    );
    let client = update_http_client()?;
    let response = match client
        .get(url)
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "update.download.failed",
                json!({
                    "version": release.version,
                    "assetName": release.asset_name,
                    "elapsedMs": download_started.elapsed().as_millis() as u64,
                    "error": error.to_string()
                }),
            );
            return Err(anyhow::anyhow!("下载安装包失败：{error}"));
        }
    };
    let response = match response.error_for_status() {
        Ok(response) => response,
        Err(error) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "update.download.bad_status",
                json!({
                    "version": release.version,
                    "assetName": release.asset_name,
                    "elapsedMs": download_started.elapsed().as_millis() as u64,
                    "error": error.to_string()
                }),
            );
            return Err(anyhow::anyhow!("下载安装包失败：{error}"));
        }
    };

    // 用流式读取替代 response.bytes()，让 UI 能拿到真实下载字节数；
    // 仍先把完整安装包收集到内存，写盘行为与旧实现保持一致。
    anyhow::ensure!(response.status() == reqwest::StatusCode::OK, "下载服务器未返回完整安装包");
    let mut total_bytes = response.content_length();
    on_progress(UpdateProgress {
        stage: UpdateStage::Downloading,
        downloaded_bytes: 0,
        total_bytes,
        percent: total_bytes.filter(|total| *total > 0).map(|_| 0.0),
        elapsed_ms: 0,
    });
    let mut response = response;
    let mut validator = update_asset_validator(&response);
    let mut bytes = Vec::new();
    let mut downloaded_bytes = 0_u64;
    let mut last_percent_bucket = -1_i32;
    let mut resumes = 0_u32;
    loop {
        let mut stream = response.bytes_stream();
        let mut failure = None;
        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(chunk) => chunk,
                Err(error) => {
                    failure = Some(error.to_string());
                    break;
                }
            };
            downloaded_bytes += chunk.len() as u64;
            anyhow::ensure!(
                total_bytes.is_none_or(|total| downloaded_bytes <= total),
                "安装包体积超出服务器声明",
            );
            bytes.extend_from_slice(&chunk);
            let percent = total_bytes
                .filter(|total| *total > 0)
                .map(|total| (downloaded_bytes as f64 / total as f64 * 100.0).clamp(0.0, 100.0));
            let percent_bucket = percent.map(|value| value.floor() as i32).unwrap_or(-1);
            let finished_known_total = total_bytes.is_some_and(|total| downloaded_bytes >= total);
            if percent.is_none() || percent_bucket > last_percent_bucket || finished_known_total {
                last_percent_bucket = percent_bucket;
                on_progress(UpdateProgress {
                    stage: UpdateStage::Downloading,
                    downloaded_bytes,
                    total_bytes,
                    percent,
                    elapsed_ms: download_started.elapsed().as_millis() as u64,
                });
            }
        }
        let failure = failure.or_else(|| {
            total_bytes
                .filter(|total| *total != downloaded_bytes)
                .map(|_| "安装包未下载完整".to_string())
        });
        let Some(error) = failure else {
            break;
        };
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "update.download.body_failed",
            json!({
                "version": release.version,
                "assetName": release.asset_name,
                "downloadedBytes": downloaded_bytes,
                "resumes": resumes,
                "elapsedMs": download_started.elapsed().as_millis() as u64,
                "error": error
            }),
        );
        // 网络慢或不稳时下载会在半途断开（或撞上单次请求的总超时），报
        // 「error decoding response body」（#3567）。从已下载的位置断点续传，不从头再来。
        let mut reopened = None;
        while reopened.is_none() && resumes < UPDATE_DOWNLOAD_RESUMES {
            resumes += 1;
            tokio::time::sleep(Duration::from_secs(u64::from(resumes).min(5))).await;
            reopened = resume_download(&client, url, downloaded_bytes, total_bytes, validator.as_ref()).await;
        }
        let Some((next, restarted, next_total)) = reopened else {
            return Err(anyhow::anyhow!(
                "读取安装包失败：{error}（已断点续传 {resumes} 次仍未完成，请检查网络或代理后重试）"
            ));
        };
        if restarted {
            // 服务器不支持续传、整包重新发：丢掉已下载的部分。
            bytes.clear();
            downloaded_bytes = 0;
            last_percent_bucket = -1;
            validator = update_asset_validator(&next);
        }
        total_bytes = next_total;
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "update.download.resumed",
            json!({
                "version": release.version,
                "assetName": release.asset_name,
                "fromBytes": downloaded_bytes,
                "restarted": restarted,
                "resumes": resumes
            }),
        );
        response = next;
    }
    if let Some(expected) = expected_personal_asset_sha256(release).await? {
        anyhow::ensure!(format!("{:x}", Sha256::digest(&bytes)) == expected, "安装包 SHA-256 校验失败");
    }
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "update.download.completed",
        json!({
            "version": release.version,
            "assetName": release.asset_name,
            "bytes": bytes.len(),
            "totalBytes": total_bytes,
            "elapsedMs": download_started.elapsed().as_millis() as u64
        }),
    );

    on_progress(UpdateProgress {
        stage: UpdateStage::Writing,
        downloaded_bytes,
        total_bytes,
        percent: None,
        elapsed_ms: 0,
    });
    let write_started = Instant::now();
    let installer_path = match download_asset_to(release, &bytes, download_dir) {
        Ok(path) => path,
        Err(error) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "update.write.failed",
                json!({
                    "version": release.version,
                    "assetName": release.asset_name,
                    "downloadDir": download_dir.to_string_lossy(),
                    "bytes": bytes.len(),
                    "elapsedMs": write_started.elapsed().as_millis() as u64,
                    "error": error.to_string()
                }),
            );
            return Err(error);
        }
    };
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "update.write.completed",
        json!({
            "version": release.version,
            "assetName": release.asset_name,
            "installerPath": installer_path.to_string_lossy(),
            "bytes": bytes.len(),
            "elapsedMs": write_started.elapsed().as_millis() as u64
        }),
    );
    Ok((installer_path, downloaded_bytes, total_bytes))
}

/// 安装包下载半途断开时最多断点续传几次。
const UPDATE_DOWNLOAD_RESUMES: u32 = 5;

/// 从 `offset` 字节处续传。返回新的响应，以及服务器是否忽略了 Range、整包重新发送。
async fn resume_download(
    client: &reqwest::Client,
    url: &str,
    offset: u64,
    expected_total: Option<u64>,
    validator: Option<&reqwest::header::HeaderValue>,
) -> Option<(reqwest::Response, bool, Option<u64>)> {
    let mut request = client.get(url).header(reqwest::header::ACCEPT_ENCODING, "identity");
    if offset > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
        if let Some(validator) = validator {
            request = request.header(reqwest::header::IF_RANGE, validator.clone());
        }
    }
    let response = request.send().await.ok()?.error_for_status().ok()?;
    match response.status() {
        reqwest::StatusCode::PARTIAL_CONTENT if offset > 0 => {
            let range = response.headers().get(reqwest::header::CONTENT_RANGE)?.to_str().ok()?;
            let total = resumed_download_total(range, offset, expected_total, response.content_length())?;
            if let (Some(expected), Some(actual)) = (validator, update_asset_validator(&response))
                && expected != &actual
            {
                return None;
            }
            Some((response, false, Some(total)))
        }
        reqwest::StatusCode::OK => {
            let total = response.content_length();
            Some((response, true, total))
        }
        _ => None,
    }
}

fn update_asset_validator(response: &reqwest::Response) -> Option<reqwest::header::HeaderValue> {
    response
        .headers()
        .get(reqwest::header::ETAG)
        .filter(|value| value.as_bytes().starts_with(b"\""))
        .cloned()
}

fn resumed_download_total(
    range: &str,
    offset: u64,
    expected_total: Option<u64>,
    content_length: Option<u64>,
) -> Option<u64> {
    let (span, total) = range.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = span.split_once('-')?;
    let (start, end, total): (u64, u64, u64) =
        (start.parse().ok()?, end.parse().ok()?, total.parse().ok()?);
    (start == offset
        && start <= end
        && end.checked_add(1) == Some(total)
        && expected_total.is_none_or(|expected| expected == total)
        && content_length.is_none_or(|length| length == total - start))
    .then_some(total)
}

fn is_personal_asset(release: &Release) -> bool {
    let Some(name) = release.asset_name.as_deref() else { return false; };
    let version = &release.version;
    !version.is_empty() && version.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
        && !version.contains("..")
        && safe_asset_name(name).is_ok()
        && release.asset_url.as_deref() == Some(format!("https://github.com/{DEFAULT_REPOSITORY}/releases/download/{version}/{name}").as_str())
}

async fn expected_personal_asset_sha256(release: &Release) -> anyhow::Result<Option<String>> {
    let (Some(asset_url), Some(asset_name)) = (&release.asset_url, &release.asset_name) else {
        return Ok(None);
    };
    let prefix = format!("https://github.com/{DEFAULT_REPOSITORY}/releases/download/{}/", release.version);
    if !is_personal_asset(release) || asset_url.strip_prefix(&prefix) != Some(asset_name.as_str()) {
        #[cfg(test)]
        if asset_url.starts_with("http://127.0.0.1:") { return Ok(None); }
        anyhow::bail!("安装包未指向当前个人仓库的发布附件");
    }
    safe_asset_name(asset_name)?;
    let checksums = update_http_client()?
        .get(format!("{prefix}SHA256SUMS.txt"))
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let expected = checksum_for_asset(&checksums, asset_name)
        .ok_or_else(|| anyhow::anyhow!("发布校验文件缺少 {asset_name} 的 SHA-256"))?;
    Ok(Some(expected))
}

fn checksum_for_asset(checksums: &str, asset_name: &str) -> Option<String> {
    checksums.lines().find_map(|line| {
        let (hash, name) = line.split_once(char::is_whitespace)?;
        let name = name.trim_start().trim_start_matches('*');
        (name == asset_name && hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .then(|| hash.to_ascii_lowercase())
    })
}

fn update_http_client() -> anyhow::Result<reqwest::Client> {
    // 更新与安装包下载同样要走系统代理：在需要代理才能访问 GitHub 的网络里，
    // 直连会一直超时，用户看到的是「检查更新成功但下载/安装失败」（#1329）。
    // 复用统一构造器，保留原有连接/总超时语义。
    crate::http_client::proxied_client_with_timeouts(
        &format!("Codex++/{}", crate::version::VERSION),
        UPDATE_CONNECT_TIMEOUT,
        UPDATE_DOWNLOAD_TIMEOUT,
    )
}

pub fn download_asset_to(
    release: &Release,
    bytes: &[u8],
    download_dir: &Path,
) -> anyhow::Result<PathBuf> {
    let name = release
        .asset_name
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("没有可下载的 Release asset"))?;
    let safe = safe_asset_name(name)?;
    std::fs::create_dir_all(download_dir)?;
    let path = download_dir.join(safe);
    // 先写临时文件再改名，最后写完成标记：中途退出不会留下一个看着完整的半截安装包。
    let marker = completion_marker(&path);
    let _ = std::fs::remove_file(&marker);
    let mut partial_name = path.file_name().map(|name| name.to_os_string()).unwrap_or_default();
    partial_name.push(".part");
    let partial = path.with_file_name(partial_name);
    std::fs::write(&partial, bytes)?;
    std::fs::rename(&partial, &path)?;
    std::fs::write(&marker, bytes.len().to_string())?;
    // 历史安装包会一直留在 updates/ 里占磁盘（#2544）：每次下载成功后只保留
    // 最近 `UPDATE_KEEP_INSTALLERS` 个安装包（含本次），其余删除。清理失败
    // 不影响本次更新。
    prune_old_installers(download_dir, &path);
    Ok(path)
}

const UPDATE_KEEP_INSTALLERS: usize = 2;

fn prune_old_installers(download_dir: &Path, current: &Path) {
    let Ok(entries) = std::fs::read_dir(download_dir) else {
        return;
    };
    let mut installers: Vec<(std::time::SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path != current && is_installer_asset_path(path))
        .filter_map(|path| {
            let modified = std::fs::metadata(&path).ok()?.modified().ok()?;
            Some((modified, path))
        })
        .collect();
    if installers.is_empty() {
        return;
    }
    installers.sort_by(|left, right| right.0.cmp(&left.0));
    for (_, stale) in installers
        .into_iter()
        .skip(UPDATE_KEEP_INSTALLERS.saturating_sub(1))
    {
        let _ = std::fs::remove_file(completion_marker(&stale));
        let _ = std::fs::remove_file(stale);
    }
}

/// 已经装上的版本不再需要安装包（#3094）：启动时删掉 `updates/` 里版本号不高于当前运行版本的
/// 安装包及其完成标记，比当前新的（后台已下好、还没装）保留。文件名里认不出版本号的不动。
/// 安装器可能还在收尾、文件被占用时删不掉，留到下次启动再删。返回删掉的安装包。
pub fn prune_installed_installers(download_dir: &Path, current_version: &str) -> Vec<PathBuf> {
    let Ok(current) = parse_version_tag(current_version) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(download_dir) else {
        return Vec::new();
    };
    let mut removed = Vec::new();
    for path in entries.filter_map(Result::ok).map(|entry| entry.path()) {
        if !is_installer_asset_path(&path) {
            continue;
        }
        let Some(mut version) = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(installer_file_version)
        else {
            continue;
        };
        let mut current = current.clone();
        let len = version.len().max(current.len());
        version.resize(len, 0);
        current.resize(len, 0);
        if version > current {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            let _ = std::fs::remove_file(completion_marker(&path));
            removed.push(path);
        }
    }
    removed
}

/// 从 `CodexPlusPlus-2.6.7-windows-x64-setup.exe` 这类文件名里取第一个 `数字.数字.数字` 版本号。
fn installer_file_version(name: &str) -> Option<Vec<u64>> {
    name.split(['-', '_', ' '])
        .map(|part| part.trim_start_matches(['v', 'V']))
        .find(|part| {
            let segments: Vec<&str> = part.split('.').collect();
            segments.len() >= 3
                && segments[..3]
                    .iter()
                    .all(|segment| !segment.is_empty() && segment.bytes().all(|byte| byte.is_ascii_digit()))
        })
        .and_then(|part| {
            part.split('.')
                .take(3)
                .map(|segment| segment.parse::<u64>().ok())
                .collect()
        })
}

fn is_installer_asset_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "exe" | "msi" | "dmg" | "pkg" | "appimage" | "deb" | "rpm"
            )
        })
}

pub fn safe_asset_name(name: &str) -> anyhow::Result<String> {
    if name.trim().is_empty() {
        anyhow::bail!("非法 Release asset 文件名: {name}");
    }
    let path = Path::new(name);
    if path.components().count() != 1 {
        anyhow::bail!("非法 Release asset 文件名: {name}");
    }
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| anyhow::anyhow!("非法 Release asset 文件名: {name}"))?;
    if file_name == "." || file_name == ".." {
        anyhow::bail!("非法 Release asset 文件名: {name}");
    }
    Ok(file_name.to_string())
}

fn platform_asset_rank(name: &str) -> u8 {
    // 0 = exact match (current OS + native arch)
    // 1 = same OS, other arch (acceptable fallback, e.g. x86_64 on arm64 or vice versa)
    // 2 = wrong platform
    if cfg!(target_os = "macos") {
        if !is_macos_installer_asset(name) {
            return 2;
        }
        if is_macos_native_arch_asset(name) {
            return 0;
        }
        return 1;
    }
    if cfg!(windows) {
        return windows_asset_rank(name, std::env::consts::ARCH);
    }
    if cfg!(target_os = "linux") {
        if !is_linux_installer_asset(name) {
            return 2;
        }
        if is_linux_native_arch_asset(name) {
            return 0;
        }
        return 1;
    }
    2
}

fn is_macos_native_arch_asset(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let native_arch_token = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return true, // unknown arch — accept anything
    };
    // Modern filename shape: `...-macos-x64.dmg` or `...-macos-arm64.dmg`
    if lower.contains(&format!("-{native_arch_token}.")) {
        return true;
    }
    // Old filename shape: `CodexPlusPlus_1.0.9_x64.dmg`
    if lower.contains(&format!("_{native_arch_token}.")) {
        return true;
    }
    // Newer but alternative shape: `..._x64.dmg` (no `macos-` token)
    let other_token = if native_arch_token == "x64" {
        "arm64"
    } else {
        "x64"
    };
    if lower.contains(&format!("_{other_token}.")) || lower.contains(&format!("-{other_token}.")) {
        return false;
    }
    // No arch token at all — assume it matches the current arch.
    true
}

fn is_linux_installer_asset(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("codex")
        && lower.contains("plus")
        && (lower.ends_with(".deb")
            || lower.ends_with(".appimage")
            || lower.ends_with(".tar.gz"))
}

fn is_linux_native_arch_asset(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let native_tokens: &[&str] = match std::env::consts::ARCH {
        "x86_64" => &["amd64", "x86_64", "x64"],
        "aarch64" => &["arm64", "aarch64"],
        _ => return true,
    };
    native_tokens.iter().any(|token| lower.contains(token))
}

/// Windows 安装包打分，架构作为参数传入以便测试覆盖 x64 / arm64 两种机器。
/// - x86_64：只要 x64 包或不带架构标记的旧包，arm64 包装不上，直接排除。
/// - aarch64：优先 arm64 包；没有时退回 x64 / 无标记包（Win11 ARM 可模拟运行 x64）。
/// - 其他架构：不认识，都接受，但不优先 arm64。
fn windows_asset_rank(name: &str, arch: &str) -> u8 {
    if !is_windows_installer_asset(name) {
        return 2;
    }
    match (arch, is_windows_arm64_asset(name)) {
        ("x86_64", true) => 2,
        ("aarch64", true) => 0,
        ("aarch64", false) => 1,
        (_, true) => 1,
        (_, false) => 0,
    }
}

fn is_windows_arm64_asset(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("arm64") || lower.contains("aarch64")
}

fn is_windows_installer_asset(name: &str) -> bool {
    name.contains("codex")
        && name.contains("plus")
        && (name.ends_with(".msi")
            || name.ends_with("-setup.exe")
            || name.ends_with("_setup.exe")
            || name.ends_with("setup.exe")
            || name.ends_with("installer.exe"))
}

fn is_macos_installer_asset(name: &str) -> bool {
    // Loose shape check; arch preference is handled by platform_asset_rank
    // via is_macos_native_arch_asset.
    name.contains("codex") && name.contains("plus") && name.ends_with(".dmg")
}

pub fn launch_installer(path: &Path) -> anyhow::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new(path)
            .creation_flags(crate::windows_integration::CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|error| anyhow::anyhow!("启动安装包失败：{error}"))
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|error| anyhow::anyhow!("打开 DMG 失败：{error}"))
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|error| anyhow::anyhow!("打开安装包失败：{error}"))
    }

    #[cfg(all(not(windows), not(target_os = "macos"), not(target_os = "linux")))]
    {
        let _ = path;
        anyhow::bail!("当前平台不支持启动安装包")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn personal_mirror_is_transport_only_and_stable_wins_over_same_beta() {
        assert!(is_newer_version("v2.9.9.28", "v2.9.9.28-beta.3").unwrap());
        assert!(!is_newer_version("v2.9.9.28-beta.3", "v2.9.9.28").unwrap());
        assert!(is_newer_version("v2.9.9.28-beta.12", "v2.9.9.28-beta.2").unwrap());
        let url = "https://github.com/jacywallny/CodexPlusPlus/releases/download/v2.9.9.28/setup.exe";
        assert_eq!(apply_download_mirror(url, "https://example.org/{url}").unwrap(), format!("https://example.org/{url}"));
        assert!(apply_download_mirror(url, "http://example.org").is_err());
        assert!(apply_download_mirror(url, "https://user:pass@example.org").is_err());
        let mut release = Release { version: "v2.9.9.28".into(), url: String::new(), body: String::new(), asset_url: Some(url.into()), asset_name: Some("setup.exe".into()) };
        assert!(is_personal_asset(&release));
        release.asset_url = Some(format!("https://example.org/{url}"));
        assert!(!is_personal_asset(&release));
    }

    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    #[test]
    fn prune_old_installers_keeps_only_recent_installers() {
        let directory = tempfile::tempdir().unwrap();
        let current = directory.path().join("CodexPlusPlus-9.9.9.exe");
        std::fs::write(&current, b"current").unwrap();
        for (index, name) in [
            "old-1.exe",
            "old-2.dmg",
            "old-3.exe",
            "notes.txt",
        ]
        .iter()
        .enumerate()
        {
            let path = directory.path().join(name);
            std::fs::write(&path, b"x").unwrap();
            let stamp = std::time::SystemTime::now()
                - std::time::Duration::from_secs(100 - index as u64);
            let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
            file.set_modified(stamp).unwrap();
        }
        prune_old_installers(directory.path(), &current);
        assert!(current.exists(), "本次下载的安装包必须保留");
        let remaining: Vec<String> = std::fs::read_dir(directory.path())
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        // 时间戳：old-3 最新，old-2 次之，old-1 最旧。只保留当前 + 最新的 1 个。
        assert!(
            remaining.iter().any(|name| name == "old-3.exe"),
            "最新的历史安装包应保留：{remaining:?}"
        );
        assert!(
            !remaining.iter().any(|name| name == "old-1.exe" || name == "old-2.dmg"),
            "更旧的安装包应被清理：{remaining:?}"
        );
        assert!(
            remaining.iter().any(|name| name == "notes.txt"),
            "非安装包文件不得删除：{remaining:?}"
        );
    }

    #[tokio::test]
    async fn download_stage_progress_reports_bytes_then_writing() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let body = b"fake-installer-payload-for-test".to_vec();
        let body_for_server = body.clone();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 2048];
            let _ = stream.read(&mut request);
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body_for_server.len()
            );
            stream.write_all(header.as_bytes()).unwrap();
            let split = body_for_server.len() / 2;
            stream.write_all(&body_for_server[..split]).unwrap();
            stream.flush().unwrap();
            std::thread::sleep(Duration::from_millis(5));
            stream.write_all(&body_for_server[split..]).unwrap();
        });

        let release = Release {
            version: "v9.9.9".to_string(),
            url: String::new(),
            body: String::new(),
            asset_name: Some("CodexPlusPlus-9.9.9-windows-x64-setup.exe".to_string()),
            asset_url: Some(format!("http://{address}/installer.exe")),
        };
        let directory = tempfile::tempdir().unwrap();
        let observed = Arc::new(Mutex::new(Vec::<UpdateProgress>::new()));
        let observed_for_callback = observed.clone();
        let (written_path, downloaded, total) = download_release_asset_with_progress(
            &release,
            directory.path(),
            &mut |progress| observed_for_callback.lock().unwrap().push(progress),
        )
        .await
        .unwrap();
        server.join().unwrap();

        assert_eq!(downloaded, body.len() as u64);
        assert_eq!(total, Some(body.len() as u64));
        assert_eq!(std::fs::read(&written_path).unwrap(), body);
        let observed = observed.lock().unwrap();
        assert_eq!(observed.first().map(|progress| progress.stage), Some(UpdateStage::Downloading));
        assert!(observed
            .iter()
            .any(|progress| progress.stage == UpdateStage::Downloading && progress.downloaded_bytes > 0));
        assert_eq!(observed.last().map(|progress| progress.stage), Some(UpdateStage::Writing));
    }

    #[test]
    fn resumed_range_requires_the_expected_offset_and_full_tail() {
        assert_eq!(resumed_download_total("bytes 20-39/40", 20, Some(40), Some(20)), Some(40));
        assert_eq!(resumed_download_total("bytes 19-39/40", 20, Some(40), Some(21)), None);
        assert_eq!(resumed_download_total("bytes 20-38/39", 20, Some(40), Some(19)), None);
        assert_eq!(resumed_download_total("bytes 20-29/40", 20, Some(40), Some(10)), None);
        assert_eq!(resumed_download_total("bytes 20-39/40", 20, None, Some(18)), None);
    }

    #[test]
    fn checksum_lookup_accepts_only_the_exact_asset_and_a_full_digest() {
        let expected = "A9".repeat(32);
        let manifest = format!("short  setup.exe\n{expected} *setup.exe\n{expected}  other.zip\n");
        assert_eq!(checksum_for_asset(&manifest, "setup.exe"), Some(expected.to_ascii_lowercase()));
        assert_eq!(checksum_for_asset(&manifest, "setup"), None);
        assert_eq!(checksum_for_asset("bad  setup.exe", "setup.exe"), None);
    }

    /// #3567：下载半途断开时按 Range 从断点续传，拼出完整安装包。
    #[tokio::test]
    async fn interrupted_download_resumes_from_the_received_bytes() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let body = b"fake-installer-payload-that-gets-cut-in-half".to_vec();
        let body_for_server = body.clone();
        let split = body.len() / 2;
        let server = std::thread::spawn(move || {
            // 第一次：声明完整长度，只发一半就断开。
            let (mut first, _) = listener.accept().unwrap();
            let mut request = [0_u8; 2048];
            let _ = first.read(&mut request);
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body_for_server.len()
            );
            first.write_all(header.as_bytes()).unwrap();
            first.write_all(&body_for_server[..split]).unwrap();
            first.flush().unwrap();
            drop(first);
            // 第二次：必须带 Range，从断点发剩下的部分。
            let (mut second, _) = listener.accept().unwrap();
            let read = second.read(&mut request).unwrap();
            let text = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
            assert!(text.contains(&format!("range: bytes={split}-")), "{text}");
            let rest = &body_for_server[split..];
            let header = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {split}-{}/{}\r\nConnection: close\r\n\r\n",
                rest.len(),
                body_for_server.len() - 1,
                body_for_server.len()
            );
            second.write_all(header.as_bytes()).unwrap();
            second.write_all(rest).unwrap();
        });

        let release = Release {
            version: "v9.9.9".to_string(),
            url: String::new(),
            body: String::new(),
            asset_name: Some("CodexPlusPlus-9.9.9-windows-x64-setup.exe".to_string()),
            asset_url: Some(format!("http://{address}/installer.exe")),
        };
        let directory = tempfile::tempdir().unwrap();
        let (written_path, downloaded, total) =
            download_release_asset_with_progress(&release, directory.path(), &mut |_| {})
                .await
                .unwrap();
        server.join().unwrap();
        assert_eq!(downloaded, body.len() as u64);
        assert_eq!(total, Some(body.len() as u64));
        assert_eq!(std::fs::read(&written_path).unwrap(), body);
    }

    fn assets_from_names(names: &[&str]) -> Vec<(String, String)> {
        names
            .iter()
            .map(|name| (name.to_string(), format!("https://example.test/{name}")))
            .collect()
    }

    fn select_windows_asset(names: &[&str], arch: &str) -> Option<String> {
        select_update_asset_by(&assets_from_names(names), |name| windows_asset_rank(name, arch))
            .map(|asset| asset.name)
    }

    // latest.json 按文件名字母序列出附件，arm64 排在 x64 前面。
    const WINDOWS_X64_AND_ARM64_ASSETS: &[&str] = &[
        "CodexPlusPlus-3.0.0-macos-arm64.dmg",
        "CodexPlusPlus-3.0.0-windows-arm64-setup.exe",
        "CodexPlusPlus-3.0.0-windows-arm64.zip",
        "CodexPlusPlus-3.0.0-windows-x64-setup.exe",
        "CodexPlusPlus-3.0.0-windows-x64.zip",
    ];

    #[test]
    fn windows_x64_selects_x64_installer_when_arm64_is_listed_first() {
        assert_eq!(
            select_windows_asset(WINDOWS_X64_AND_ARM64_ASSETS, "x86_64").as_deref(),
            Some("CodexPlusPlus-3.0.0-windows-x64-setup.exe")
        );
    }

    #[test]
    fn windows_arm64_selects_arm64_installer_when_both_exist() {
        assert_eq!(
            select_windows_asset(WINDOWS_X64_AND_ARM64_ASSETS, "aarch64").as_deref(),
            Some("CodexPlusPlus-3.0.0-windows-arm64-setup.exe")
        );
        // 顺序反过来也一样，不靠先出现者胜。
        let mut reversed = WINDOWS_X64_AND_ARM64_ASSETS.to_vec();
        reversed.reverse();
        assert_eq!(
            select_windows_asset(&reversed, "aarch64").as_deref(),
            Some("CodexPlusPlus-3.0.0-windows-arm64-setup.exe")
        );
    }

    #[test]
    fn windows_arm64_falls_back_to_x64_installer() {
        let assets = [
            "CodexPlusPlus-2.9.0-macos-arm64.dmg",
            "CodexPlusPlus-2.9.0-windows-x64-setup.exe",
            "CodexPlusPlus-2.9.0-windows-x64.zip",
        ];
        assert_eq!(
            select_windows_asset(&assets, "aarch64").as_deref(),
            Some("CodexPlusPlus-2.9.0-windows-x64-setup.exe")
        );
    }

    #[test]
    fn windows_x64_never_selects_arm64_only_release() {
        let assets = [
            "CodexPlusPlus-3.0.0-windows-arm64-setup.exe",
            "CodexPlusPlus-3.0.0-windows-arm64.zip",
        ];
        assert_eq!(select_windows_asset(&assets, "x86_64"), None);
    }

    #[test]
    fn windows_accepts_installers_without_arch_token_on_both_arches() {
        // 旧版本的安装包名不带架构标记，保持向后兼容。
        let assets = ["codex-plus-plus-manager.exe", "CodexPlusPlus_1.0.9-setup.exe"];
        for arch in ["x86_64", "aarch64"] {
            assert_eq!(
                select_windows_asset(&assets, arch).as_deref(),
                Some("CodexPlusPlus_1.0.9-setup.exe"),
                "arch {arch}"
            );
        }
    }
}
