//! 请求日志：按请求记录代理转发的状态、模型、重试、token 用量与缓存命中。
//!
//! 存储为 `<state dir>/request-log.jsonl`；证据采集开启时，提交后再按大小裁剪。
//! 管理器「请求日志」页通过 Tauri 命令读取。日志里不保存提示词/回复正文，
//! 只保存模型名、token 计数和错误摘要，避免把会话内容写进明文日志。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const REQUEST_LOG_FILE: &str = "request-log.jsonl";
pub const FINAL_RESPONSE_EVIDENCE_V1: &str = "final-response-v1";
pub const FINAL_RESPONSE_SUPPLIER_EVIDENCE_V1: &str = "final-response-supplier-v1";
/// 日志文件达到该大小后裁剪到约一半，避免无限增长。
const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
const KEEP_LOG_BYTES: u64 = 1024 * 1024;
// 采集库长时间不可写时的应急暂存，不是正常轮转或单次请求的限制。
const MAX_CAPTURE_LOG_BYTES: u64 = 128 * 1024 * 1024;

static ENTRY_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static LOG_PATH_OVERRIDE: std::sync::OnceLock<std::sync::Mutex<Option<PathBuf>>> =
    std::sync::OnceLock::new();
#[derive(Default, Deserialize, Serialize)]
struct CapturePositions {
    generation: u64,
    identity: Option<(u64, u64)>,
    committed: BTreeMap<u64, u64>,
}

impl CapturePositions {
    fn load(path: &Path) -> std::io::Result<Self> {
        let data = match std::fs::read(path.with_added_extension("captures")) {
            Ok(data) => data,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(error) => return Err(error),
        };
        let mut state: Self = serde_json::from_slice(&data)?;
        // 每个槽位由采集器持锁到退出。进程异常退出后可重新取得锁，旧进度即失效。
        for id in state.committed.keys().copied().collect::<Vec<_>>() {
            let lease = open_log_lock(path, &format!("capture-{id}"))?;
            match fs2::FileExt::try_lock_exclusive(&lease) {
                Ok(()) => { state.committed.remove(&id); }
                Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => {}
                Err(error) => return Err(error),
            }
        }
        Ok(state)
    }

    fn save(&self, path: &Path) -> std::io::Result<()> {
        crate::settings::atomic_write(&path.with_added_extension("captures"), &serde_json::to_vec(self)?)
            .map_err(std::io::Error::other)
    }

    fn invalidate(&mut self, path: &Path) -> std::io::Result<()> {
        self.generation += 1;
        for offset in self.committed.values_mut() {
            *offset = 0;
        }
        self.save(path)
    }
}

fn open_log_lock(path: &Path, suffix: &str) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new().create(true).truncate(false).read(true).write(true)
        .open(path.with_added_extension(suffix))
}

// 锁文件独立于会被原子替换的日志。固定先取进程内锁，再取路径锁。
#[doc(hidden)]
pub fn lock_request_log_file(path: &Path) -> std::io::Result<std::fs::File> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let lock = open_log_lock(path, "lock")?;
    fs2::FileExt::lock_exclusive(&lock)?;
    Ok(lock)
}

static REQUEST_LOG_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[doc(hidden)]
pub fn lock_request_log() -> std::io::Result<std::sync::MutexGuard<'static, ()>> {
    REQUEST_LOG_WRITE_LOCK
        .lock()
        .map_err(|_| std::io::Error::other("request log lock poisoned"))
}

/// 采集器负责在证据提交后裁剪日志；轮转不能抢在采集器之前。
#[doc(hidden)]
pub struct RequestLogCapture {
    path: PathBuf,
    id: u64,
    _lease: std::fs::File,
}

impl RequestLogCapture {
    pub fn new(path: PathBuf) -> std::io::Result<Self> {
        let _guard = lock_request_log()?;
        let _lock = lock_request_log_file(&path)?;
        let mut positions = CapturePositions::load(&path)?;
        let id = (0..).find(|id| !positions.committed.contains_key(id)).unwrap();
        let lease = open_log_lock(&path, &format!("capture-{id}"))?;
        fs2::FileExt::try_lock_exclusive(&lease)?;
        positions.committed.insert(id, 0);
        positions.save(&path)?;
        Ok(Self { path, id, _lease: lease })
    }

    /// SQLite 提交后才更新可回收位置，按所有采集器已保存的前缀裁剪。
    pub fn commit(&self, snapshot: &RequestLogSnapshot) -> std::io::Result<bool> {
        use crate::codex_sqlite::opened_file_identity;
        use std::io::{Read, Seek, SeekFrom};

        let _guard = lock_request_log()?;
        let _lock = lock_request_log_file(&self.path)?;
        let mut positions = CapturePositions::load(&self.path)?;
        if positions.generation != snapshot.generation {
            return Ok(true);
        }
        let mut file = match std::fs::File::open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(true),
            Err(error) => return Err(error),
        };
        let len = file.metadata()?.len();
        if len < snapshot.len || opened_file_identity(&file)? != snapshot.identity {
            return Ok(true);
        }
        file.seek(SeekFrom::Start(snapshot.len - snapshot.anchor.len() as u64))?;
        let mut anchor = vec![0; snapshot.anchor.len()];
        file.read_exact(&mut anchor)?;
        if anchor != snapshot.anchor {
            return Ok(true);
        }
        // 同一路径可能已被外部轮转；旧文件的提交位置不能用于新文件。
        if positions.identity != Some(snapshot.identity) {
            positions.identity = Some(snapshot.identity);
            for offset in positions.committed.values_mut() {
                *offset = 0;
            }
        }
        let offset = positions.committed.get_mut(&self.id)
            .ok_or_else(|| std::io::Error::other("missing request log capture lease"))?;
        *offset = (*offset).max(snapshot.len);
        let committed = *positions.committed.values().min().expect("registered request log capture");
        if committed > MAX_LOG_BYTES {
            let mut start = committed.min(len.saturating_sub(KEEP_LOG_BYTES));
            if len == snapshot.len {
                start = start.min(len - snapshot.anchor.len() as u64);
            }
            if start > 0 {
                positions.invalidate(&self.path)?;
                trim_request_log(&self.path, file, start, None)?;
            }
        } else if snapshot.len > MAX_LOG_BYTES {
            positions.save(&self.path)?;
        }
        // 若首批还在等其他采集器，不要每 250 ms 重放相同的 16 MiB。
        Ok(len > snapshot.read_len && (snapshot.len <= MAX_LOG_BYTES || committed > MAX_LOG_BYTES))
    }
}

/// 一次上游请求的 token 用量。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cached_tokens: u64,
    #[serde(default)]
    pub reasoning_tokens: u64,
}

impl RequestUsage {
    /// 缓存命中率（cached / input），没有输入 token 时为 None。
    pub fn cache_hit_ratio(&self) -> Option<f64> {
        (self.input_tokens > 0).then(|| self.cached_tokens as f64 / self.input_tokens as f64)
    }
}

/// 一次被代理自动重试的上游尝试摘要（请求日志详情用）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestAttemptDetail {
    /// 第几次上游尝试（从 1 开始）。
    pub attempt: u32,
    /// 触发重试的上游错误 code（若有）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// 上游错误 message（最多 200 字符）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// 本次重试前的退避等待（毫秒）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<u64>,
}

/// 代理内部的重试/路由痕迹，随 `UpstreamProxyResponse` 交给启动器写日志。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestTrace {
    pub relay_id: String,
    pub relay_name: String,
    /// 客户端请求的模型名（聚合前缀/后缀原样）。
    pub model: String,
    /// 真正发给上游的模型名。
    pub upstream_model: String,
    /// 仅由当前内置发送链绑定；反序列化的旧 trace 不能取得此资格。
    #[serde(skip)]
    pub upstream_model_bound: bool,
    pub wire_api: String,
    /// 上游请求总次数（含失败切换与自动重试）。
    pub attempts: u32,
    /// 代理自动重试次数（不含成员间失败切换）。
    pub auto_retries: u32,
    /// 首次进入上游发送路径的 Unix 毫秒时间。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_started_at_ms: Option<u64>,
    /// 上游第一段输出到达的 unix 毫秒时间（用于计算首字耗时）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_output_at_ms: Option<u64>,
    #[serde(default)]
    pub retry_reasons: Vec<String>,
    /// 每次自动重试前的失败尝试摘要。
    #[serde(default)]
    pub attempt_details: Vec<RequestAttemptDetail>,
}

// 仅根据明确元数据归类。正文、工具参数、模型猜测均不参与。
pub(crate) fn request_purpose(request: &Value) -> Option<String> {
    let meta = request.get("client_metadata");
    let nested = meta.and_then(|v| v.get("x-codex-turn-metadata"));
    let parsed = nested.and_then(Value::as_str).filter(|s| s.len() <= 16384)
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let mut kind = match request["model"].as_str() {
        Some("cpx-memory/extract") => Some("memoryExtract"),
        Some("cpx-memory/consolidation") => Some("memoryConsolidation"),
        _ => None,
    };
    for source in [meta, parsed.as_ref().or(nested)].into_iter().flatten() {
        for key in ["turn_trigger", "task_type", "thread_source"] {
            let current = match source[key].as_str() {
                Some("memory_stage1" | "memory_extract") => "memoryExtract",
                Some("memory_stage2" | "memory_consolidation") => "memoryConsolidation",
                Some("thread_title") => "threadTitle",
                _ => continue,
            };
            if kind.is_some_and(|old| old != current) { return None; }
            kind = Some(current);
        }
    }
    kind.map(str::to_owned)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TransportMetrics {
    // 入站请求一次，JSON 与编码后按 HTTP 请求体累计。含 415 回退，不含 HTTP 头和 TLS。
    pub input_bytes: u64,
    pub json_bytes: u64,
    pub body_bytes: u64,
    pub sends: u32,
    pub zstd_sends: u32,
    pub fallback_415: bool,
    pub header_ms: Option<u64>,
    pub effort: Option<String>,
    pub tier: Option<String>,
}

#[derive(Default)]
struct Preview {
    expires: Option<std::time::Instant>,
    rows: VecDeque<(String, Value)>,
}
impl Preview {
    fn active(&mut self) -> bool {
        if self.expires.is_some_and(|end| end > std::time::Instant::now()) { return true }
        self.rows.clear();
        self.expires = None;
        false
    }
}

static PREVIEW: std::sync::Mutex<Preview> = std::sync::Mutex::new(Preview {
    expires: None, rows: VecDeque::new(),
});

// 仅管理器调用。每次显式启用均新开一个 5 分钟窗口，关闭清空，不写设置或日志。
pub fn transport_preview(enable: Option<bool>) -> (u64, BTreeMap<String, Value>) {
    let Ok(mut preview) = PREVIEW.lock() else { return Default::default() };
    if let Some(enabled) = enable {
        preview.rows.clear();
        preview.expires = enabled.then(|| std::time::Instant::now() + std::time::Duration::from_secs(300));
    }
    if !preview.active() { return Default::default() }
    let remaining = preview.expires.map(|end| end.saturating_duration_since(std::time::Instant::now()))
        .unwrap_or_default().as_millis() as u64;
    (remaining, preview.rows.iter().cloned().collect())
}

fn known_parameter(value: Option<&Value>, allowed: &[&str]) -> Option<String> {
    value.and_then(Value::as_str).filter(|v| allowed.contains(v)).map(str::to_owned)
}

impl TransportMetrics {
    fn record(&mut self, body: &Value, input: usize, raw: usize, encoded: usize, zstd: bool, fallback: bool) {
        if self.input_bytes == 0 { self.input_bytes = input as u64; }
        self.json_bytes += raw as u64;
        self.body_bytes += encoded as u64;
        self.sends += 1;
        self.zstd_sends += u32::from(zstd);
        self.fallback_415 |= fallback;
        self.header_ms = None;
        self.effort = known_parameter(body.pointer("/reasoning/effort").or_else(|| body.get("reasoning_effort")),
            &["none","minimal","low","medium","high","xhigh","max"]);
        self.tier = known_parameter(body.get("service_tier"), &["priority","default","auto","flex","scale","fast"]);
    }
}

// 只构造允许字段，不复制任何任意文本、头、参数、工具名、文件名或响应内容。
fn wire_shape(body: &Value, row: &TransportMetrics) -> Value {
    serde_json::json!({
        "stream": body["stream"].as_bool(), "store": body["store"].as_bool(),
        "parallel_tool_calls": body["parallel_tool_calls"].as_bool(),
        "reasoning_effort": row.effort, "service_tier": row.tier,
        "tools_count": body["tools"].as_array().map(Vec::len),
        "input_items": body["input"].as_array().map(Vec::len),
        "messages_count": body["messages"].as_array().map(Vec::len),
        "max_output_tokens": body["max_output_tokens"].as_u64(),
        "has_instructions": body.get("instructions").is_some(),
        "has_previous_response": body.get("previous_response_id").is_some(),
    })
}

pub(crate) fn record_input_bytes(id: &str, len: usize) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(entry) = live.get_mut(id) {
        entry.transport.get_or_insert_with(Default::default).input_bytes = len as u64;
    }
}

pub(crate) fn record_upload(id: &str, body: &Value, input: usize, raw: usize, encoded: usize, zstd: bool, fallback: bool) {
    let Ok(mut live) = live_requests().lock() else { return };
    let Some(entry) = live.get_mut(id) else { return };
    let row = entry.transport.get_or_insert_with(Default::default);
    row.record(body, input, raw, encoded, zstd, fallback);
    if let Ok(mut preview) = PREVIEW.lock() && preview.active() {
        preview.rows.retain(|(key, _)| key != id);
        if preview.rows.len() >= 40 { preview.rows.pop_front(); }
        preview.rows.push_back((id.to_owned(), wire_shape(body, row)));
    }
}

pub(crate) fn record_header_time(id: &str, elapsed: std::time::Duration) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(metrics) = live.get_mut(id).and_then(|entry| entry.transport.as_mut()) {
        metrics.header_ms = Some(elapsed.as_millis() as u64);
    }
}

/// 管理器「请求日志」页展示的一条记录。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestLogEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<TransportMetrics>,
    pub id: String,
    pub timestamp_ms: u64,
    pub started_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_started_at_ms: Option<u64>,
    pub duration_ms: u64,
    pub method: String,
    pub path: String,
    pub status_code: u16,
    pub success: bool,
    pub stream: bool,
    pub model: String,
    /// Codex 的会话/线程 id（来自请求头），用于把状态条限定在当前会话。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub upstream_model: String,
    pub relay_id: String,
    pub relay_name: String,
    pub wire_api: String,
    pub attempts: u32,
    pub auto_retries: u32,
    #[serde(default)]
    pub retry_reasons: Vec<String>,
    /// 每次自动重试前的失败尝试摘要（旧日志没有该字段）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attempt_details: Vec<RequestAttemptDetail>,
    /// `running` 表示请求还在进行中；旧日志没有该字段时按已完成处理。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    /// 首字耗时（从请求开始到第一段上游输出），毫秒。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_token_ms: Option<u64>,
    /// 请求进行中按流式 delta 粗估的输出 token，完成后清空并写入准确 usage。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_output_tokens: Option<u64>,
    /// 请求进行中的阶段：requesting / waiting / retrying / generating。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip)]
    pub retry_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<RequestUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_hit_ratio: Option<f64>,
    /// `final-response-v1`：内置原生 Responses 链路已写出完整成功响应，
    /// input/output/cached 均显式存在，路由与模型绑定最后一次 middleware 后发送。
    /// 未验证的响应改写、转换/压缩链路不发此标记；不证明失败尝试的计费。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_response_evidence: Option<String>,
    /// 已校验并送达客户端的最终响应 ID，不是本地请求日志的 id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_response_id: Option<String>,
    /// 网关模式下发起请求的 Agent（claude / grok）；Codex 直连代理的旧记录为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

impl RequestTrace {
    pub(crate) fn bind_upstream_model(&mut self, body: &Value) {
        self.upstream_model = body.get("model").and_then(Value::as_str).unwrap_or("").to_string();
        self.upstream_model_bound = !self.upstream_model.trim().is_empty();
    }
}

impl RequestLogEntry {
    pub fn new_id(started_at_ms: u64) -> String {
        let sequence = ENTRY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        format!("{started_at_ms}-{sequence}")
    }

    /// 发起请求的 Agent：没写的是 Codex 直连代理的旧记录。
    pub fn agent_id(&self) -> &str {
        self.agent
            .as_deref()
            .map(str::trim)
            .filter(|agent| !agent.is_empty())
            .unwrap_or("codex")
    }

    /// 用量统计按哪个模型名记：上游实际用的优先，没有时用客户端请求的。
    pub fn usage_model(&self) -> &str {
        if self.upstream_model.trim().is_empty() {
            self.model.trim()
        } else {
            self.upstream_model.trim()
        }
    }

    /// 生图请求（生成或编辑）。
    pub fn is_image(&self) -> bool {
        self.wire_api.starts_with("image")
    }

    pub fn finish(&mut self, finished_at_ms: u64) {
        self.timestamp_ms = finished_at_ms;
        self.duration_ms = finished_at_ms.saturating_sub(self.started_at_ms);
        self.cache_hit_ratio = self.usage.as_ref().and_then(RequestUsage::cache_hit_ratio);
        self.state = Some(if self.success { "success" } else { "failed" }.to_string());
        self.estimated_output_tokens = None;
    }
}

fn log_path_override() -> Option<PathBuf> {
    LOG_PATH_OVERRIDE
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

pub fn request_log_path() -> PathBuf {
    log_path_override().unwrap_or_else(|| crate::paths::default_app_state_dir().join(REQUEST_LOG_FILE))
}

fn live_requests() -> &'static std::sync::Mutex<std::collections::BTreeMap<String, RequestLogEntry>> {
    static LIVE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::BTreeMap<String, RequestLogEntry>>,
    > = std::sync::OnceLock::new();
    LIVE.get_or_init(|| std::sync::Mutex::new(std::collections::BTreeMap::new()))
}

type CancellationMap = std::sync::Mutex<std::collections::HashMap<String, tokio::sync::watch::Sender<bool>>>;

fn live_cancellations() -> &'static CancellationMap {
    static CANCELLATIONS: std::sync::OnceLock<CancellationMap> = std::sync::OnceLock::new();
    CANCELLATIONS.get_or_init(CancellationMap::default)
}

pub(crate) fn register_cancellation(id: &str) -> tokio::sync::watch::Receiver<bool> {
    let (sender, receiver) = tokio::sync::watch::channel(false);
    if let Ok(mut active) = live_cancellations().lock() {
        active.insert(id.to_owned(), sender);
    }
    receiver
}

pub fn live_cancellation_pending(id: &str) -> Option<bool> {
    let active = live_cancellations().lock().ok()?;
    let sender = active.get(id).filter(|sender| !sender.is_closed())?;
    Some(*sender.borrow())
}

pub fn cancel_live_request(id: &str) -> bool {
    let Ok(active) = live_cancellations().lock() else { return false };
    let Some(sender) = active.get(id).filter(|sender| !sender.is_closed()) else { return false };
    sender.send_replace(true);
    true
}

pub(crate) async fn wait_for_cancellation(receiver: Option<&mut tokio::sync::watch::Receiver<bool>>) {
    if let Some(receiver) = receiver {
        if receiver.wait_for(|cancelled| *cancelled).await.is_ok() {
            return;
        }
    }
    std::future::pending().await
}

/// 请求开始：先登记到内存里的进行中列表，管理器即可显示「运行中」并计时。
pub fn start_request(entry: &RequestLogEntry) {
    let mut live = live_requests()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    live.insert(entry.id.clone(), entry.clone());
}

/// 请求结束：从进行中列表移除并写入 JSONL。
pub fn finish_request(entry: &RequestLogEntry) {
    if let Ok(mut active) = live_cancellations().lock() {
        active.remove(&entry.id);
    }
    let recorded = live_requests().lock().ok().and_then(|mut live| live.remove(&entry.id));
    let logged = recorded.map(|recorded| {
        let mut logged = entry.clone();
        logged.transport = recorded.transport.or(logged.transport).filter(|t| t.sends > 0);
        logged.first_token_ms = logged.first_token_ms.or(recorded.first_token_ms);
        if logged.relay_id.is_empty() {
            logged.relay_id = recorded.relay_id;
            logged.relay_name = recorded.relay_name;
            logged.upstream_model = recorded.upstream_model;
            logged.wire_api = recorded.wire_api;
        }
        logged
    });
    let entry = logged.as_ref().unwrap_or(entry);
    let _ = append_request_log(entry);
    // 单元测试里默认路径指向真实用户状态目录，同样不写。
    if !(cfg!(test) && log_path_override().is_none()) {
        crate::gateway::usage::record_entry(entry);
    }
}

/// 更新进行中请求的快照（例如上游地址/首字耗时在请求结束前就已知）。
pub fn update_running(entry: &RequestLogEntry) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(current) = live.get_mut(&entry.id)
    {
        let mut updated = entry.clone();
        // 预读/转发会直接发布进度，调用方持有的快照可能尚未同步，不能将其清掉。
        updated.transport = current.transport.clone().or(updated.transport);
        updated.first_token_ms = current.first_token_ms.or(updated.first_token_ms);
        updated.estimated_output_tokens = current
            .estimated_output_tokens
            .or(updated.estimated_output_tokens);
        if current.first_token_ms.is_some() || current.retry_at_ms.is_some() {
            updated.phase = current.phase.clone();
            updated.retry_at_ms = current.retry_at_ms;
        }
        *current = updated;
    }
}

/// 选定真实上游后只更新路由；不触碰预读/转发已发布的首字、阶段和输出估算。
pub(crate) fn update_running_route(id: &str, trace: &RequestTrace, stream: bool) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(entry) = live.get_mut(id)
    {
        entry.relay_id = trace.relay_id.clone();
        entry.relay_name = trace.relay_name.clone();
        entry.upstream_model = trace.upstream_model.clone();
        entry.wire_api = trace.wire_api.clone();
        entry.upstream_started_at_ms = entry.upstream_started_at_ms.or(trace.attempt_started_at_ms);
        entry.stream = stream;
    }
}

/// 更新进行中请求的阶段（供 Codex 应用内的状态条展示）。
pub fn update_running_phase(id: &str, phase: &str) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(entry) = live.get_mut(id)
    {
        if entry.first_token_ms.is_some() && phase == "waiting" {
            return;
        }
        entry.retry_at_ms = None;
        entry.phase = Some(phase.to_string());
    }
}

/// 状态条只在后端实际等待时显示倒计时；旧请求日志无需迁移。
pub(crate) fn update_running_backoff(id: &str, phase: &str, delay: std::time::Duration) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(entry) = live.get_mut(id)
    {
        entry.phase = Some(phase.to_owned());
        entry.retry_at_ms = Some(current_time_ms_since(0).saturating_add(delay.as_millis() as u64));
    }
}

/// 缓冲读取到第一段输出时，立刻更新首字耗时与阶段。
pub fn update_running_first_token(id: &str) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(entry) = live.get_mut(id)
    {
        if entry.first_token_ms.is_none() {
            entry.first_token_ms = Some(crate::request_log::current_time_ms_since(entry.started_at_ms));
        }
        entry.retry_at_ms = None;
        entry.phase = Some("generating".to_string());
    }
}

fn current_time_ms_since(started_at_ms: u64) -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| (duration.as_millis() as u64).saturating_sub(started_at_ms))
        .unwrap_or(0)
}

/// 请求重试时实时更新进行中记录，管理器无需等请求结束就能看到重试次数递增。
pub fn update_running_retry(
    id: &str,
    attempts: u32,
    auto_retries: u32,
    retry_reasons: Vec<String>,
) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(entry) = live.get_mut(id)
    {
        entry.attempts = crate::gateway::http_wait::HTTP_ATTEMPT
            .try_with(|scope| scope.routing_attempt(attempts))
            .unwrap_or(attempts);
        entry.auto_retries = auto_retries;
        entry.retry_reasons = retry_reasons;
    }
}

pub(crate) fn running_request(id: &str) -> Option<RequestLogEntry> {
    live_requests().lock().ok()?.get(id).cloned()
}

/// 运行中请求的输出 token 粗估（按已收到的流式 delta 字符数 / 4 计算）。
pub fn update_running_output_estimate(id: &str, tokens: u64) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(entry) = live.get_mut(id)
    {
        entry.estimated_output_tokens = Some(tokens);
    }
}

/// 记录一次失败尝试摘要；进行中的请求详情即可看到重试原因。
pub fn update_running_attempt_detail(id: &str, detail: RequestAttemptDetail) {
    if let Ok(mut live) = live_requests().lock()
        && let Some(entry) = live.get_mut(id)
    {
        entry.attempt_details.push(detail);
    }
}

pub fn running_requests() -> Vec<RequestLogEntry> {
    live_requests()
        .lock()
        .map(|live| live.values().cloned().collect())
        .unwrap_or_default()
}

/// 串行化会改全局日志路径/进行中列表的测试（Rust 测试默认并行）。
pub fn request_log_test_guard() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 测试用：覆盖请求日志路径（传 None 恢复默认）。
pub fn set_request_log_path_for_tests(path: Option<PathBuf>) {
    *LOG_PATH_OVERRIDE
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = path;
}

/// 追加一条请求日志；达到大小上限时保留最近的约一半。
pub fn append_request_log(entry: &RequestLogEntry) -> std::io::Result<()> {
    // 单元测试里默认路径指向真实用户状态目录，不让测试数据污染正式日志。
    if cfg!(test) && log_path_override().is_none() {
        return Ok(());
    }
    append_request_log_at(&request_log_path(), entry)
}

pub fn append_request_log_at(path: &Path, entry: &RequestLogEntry) -> std::io::Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct PhysicalEntry<'a> {
        #[serde(flatten)]
        entry: &'a RequestLogEntry,
        appended_at_ms: u64,
    }
    let guard = lock_request_log()?;
    let lock = lock_request_log_file(path)?;
    // 完成时间取在锁外；只有这里的时间才能界定被轮转的物理前缀。
    let mut line = serde_json::to_vec(&PhysicalEntry {
        entry,
        appended_at_ms: crate::launcher::current_time_ms(),
    })
    .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    line.push(b'\n');
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(path)?;
    // 上次写入若在换行前中断，不让残行吞掉这次完整的请求。
    if file.metadata()?.len() != 0 {
        file.seek(SeekFrom::End(-1))?;
        let mut last = [0];
        file.read_exact(&mut last)?;
        if last != [b'\n'] {
            file.write_all(b"\n")?;
        }
    }
    file.write_all(&line)?;
    let len = file.metadata()?.len();
    drop(file);
    let last_line_start = len.saturating_sub(line.len() as u64);
    if len > MAX_LOG_BYTES && last_line_start > 0 {
        let mut positions = CapturePositions::load(path)?;
        if positions.committed.is_empty() {
            let start = (len - KEEP_LOG_BYTES).min(last_line_start);
            trim_request_log(path, std::fs::File::open(path)?, start, None)?;
        } else if len > MAX_CAPTURE_LOG_BYTES {
            let start = (len - MAX_CAPTURE_LOG_BYTES / 2).min(last_line_start);
            let gap = crate::launcher::current_time_ms();
            let file = std::fs::File::open(path)?;
            // 文件头保留缺口标记，采集器下次不能按完整覆盖确认这段证据。
            positions.invalidate(path)?;
            let removed = trim_request_log(path, file, start, Some(gap))?;
            drop(lock);
            drop(guard);
            if let Err(error) = crate::diagnostic_log::append_diagnostic_log(
                "request_log.capture_overflow",
                serde_json::json!({ "gapBeforeMs": gap, "removedBytes": removed }),
            ) {
                eprintln!("request evidence buffer overflowed; diagnostic log failed: {error}");
            }
        }
    }
    Ok(())
}

/// 采集快照只保留文件身份、边界和末行，不在 SQLite 提交期间持有文件。
#[doc(hidden)]
pub struct RequestLogSnapshot {
    identity: (u64, u64),
    generation: u64,
    read_len: u64,
    len: u64,
    anchor: Vec<u8>,
}

impl RequestLogSnapshot {
    pub fn new(
        path: &Path,
        _lock: &std::fs::File,
        file: &std::fs::File,
        contents: &[u8],
    ) -> std::io::Result<Option<Self>> {
        let Some(end) = contents.iter().rposition(|byte| *byte == b'\n') else {
            return Ok(None);
        };
        let start = contents[..end]
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |position| position + 1);
        Ok(Some(Self {
            identity: crate::codex_sqlite::opened_file_identity(file)?,
            generation: CapturePositions::load(path)?.generation,
            read_len: contents.len() as u64,
            len: end as u64 + 1,
            anchor: contents[start..=end].to_vec(),
        }))
    }
}

fn trim_request_log(
    path: &Path,
    mut file: std::fs::File,
    start: u64,
    gap: Option<u64>,
) -> std::io::Result<u64> {
    use std::io::{BufRead, BufReader, Seek, SeekFrom, Write};

    file.seek(SeekFrom::Start(start - 1))?;
    let mut reader = BufReader::new(file);
    let removed = start - 1 + reader.skip_until(b'\n')? as u64;
    crate::settings::atomic_write_stream(
        path,
        move |output| {
            if let Some(gap) = gap {
                writeln!(output, "{}", serde_json::json!({ "captureGapBeforeMs": gap }))?;
            }
            std::io::copy(&mut reader, output)?;
            #[cfg(test)]
            if std::env::var_os("CPP_LOG_ROTATION_CHILD").as_deref() == Some(path.as_os_str()) {
                std::fs::write(path.with_added_extension("copied"), [])?;
                tests::wait_for(&path.with_added_extension("contended"));
            }
            Ok(())
        },
        true,
    )
    .map_err(std::io::Error::other)?;
    Ok(removed)
}

/// 读取最近 `limit` 条请求日志（含正在进行的请求），按开始时间倒序返回。
pub fn read_request_logs(limit: usize) -> std::io::Result<Vec<RequestLogEntry>> {
    let mut entries = read_request_logs_at(&request_log_path(), limit)?;
    entries.extend(running_requests());
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.started_at_ms));
    entries.truncate(limit);
    Ok(entries)
}

/// 请求日志的筛选条件（从用量统计点进来时用）：空的不筛。
#[derive(Clone, Debug, Default)]
pub struct RequestLogFilter {
    /// 已结束请求与用量页按完成时间归日，进行中请求按开始时间。
    pub since_ms: Option<u64>,
    pub until_ms: Option<u64>,
    pub agent: Option<String>,
    pub relay_id: Option<String>,
    /// 只要没有供应商归属（`relay_id` 为空）的请求：对应用量统计「按供应商」里的「未知」行，和不筛供应商是两回事。
    pub relay_unknown: bool,
    /// 按用量统计的模型名（[`RequestLogEntry::usage_model`]）筛，忽略大小写。
    pub model: Option<String>,
}

impl RequestLogFilter {
    pub fn matches(&self, entry: &RequestLogEntry) -> bool {
        let at = if entry.state.as_deref() == Some("running") && entry.started_at_ms > 0 {
            entry.started_at_ms
        } else if entry.timestamp_ms > 0 {
            entry.timestamp_ms
        } else {
            entry.started_at_ms
        };
        self.since_ms.is_none_or(|since| at >= since)
            && self.until_ms.is_none_or(|end| at < end)
            && self.agent.as_deref().is_none_or(|agent| entry.agent_id() == agent)
            && self.relay_id.as_deref().is_none_or(|relay| entry.relay_id == relay)
            && (!self.relay_unknown || entry.relay_id.trim().is_empty())
            && self
                .model
                .as_deref()
                .is_none_or(|model| entry.usage_model().eq_ignore_ascii_case(model.trim()))
    }
}

/// 按条件读出的一页请求日志。
#[derive(Clone, Debug, Default)]
pub struct RequestLogPage {
    /// 按开始时间倒序，最多 `limit` 条。
    pub entries: Vec<RequestLogEntry>,
    /// 符合条件的不止这些（更早的没返回）。
    pub more: bool,
    /// 日志文件里最早一条的开始时间：日志按大小滚动，更早的请求只留在用量统计里。
    pub oldest_ms: Option<u64>,
}

/// 读取符合条件的最近 `limit` 条请求日志（含正在进行的请求）。
pub fn read_request_log_page(limit: usize, filter: &RequestLogFilter) -> std::io::Result<RequestLogPage> {
    let mut page = read_request_log_page_at(&request_log_path(), limit, filter)?;
    page.entries
        .extend(running_requests().into_iter().filter(|entry| filter.matches(entry)));
    page.entries.sort_by_key(|entry| std::cmp::Reverse(entry.started_at_ms));
    if page.entries.len() > limit {
        page.entries.truncate(limit);
        page.more = true;
    }
    Ok(page)
}

pub fn read_request_log_page_at(
    path: &Path,
    limit: usize,
    filter: &RequestLogFilter,
) -> std::io::Result<RequestLogPage> {
    let contents = match {
        let _guard = lock_request_log()?;
        std::fs::read(path)
    } {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(RequestLogPage::default()),
        Err(error) => return Err(error),
    };
    let mut page = RequestLogPage::default();
    let mut entries = VecDeque::with_capacity(limit.min(1024));
    for raw in contents.split(|byte| *byte == b'\n') {
        let line = raw.trim_ascii();
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_slice::<RequestLogEntry>(line) else {
            continue;
        };
        if page.oldest_ms.is_none() {
            page.oldest_ms = Some(entry.started_at_ms.max(1));
        }
        if !filter.matches(&entry) {
            continue;
        }
        entries.push_back(entry);
        if entries.len() > limit {
            entries.pop_front();
            page.more = true;
        }
    }
    page.entries = entries.into_iter().rev().collect();
    Ok(page)
}

pub fn read_request_logs_at(path: &Path, limit: usize) -> std::io::Result<Vec<RequestLogEntry>> {
    let contents = match {
        let _guard = lock_request_log()?;
        std::fs::read(path)
    } {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut entries = VecDeque::with_capacity(limit.min(1024));
    for line in contents.split(|byte| *byte == b'\n') {
        if let Ok(entry) = serde_json::from_slice::<RequestLogEntry>(line.trim_ascii()) {
            entries.push_back(entry);
            if entries.len() > limit {
                entries.pop_front();
            }
        }
    }
    Ok(entries.into_iter().rev().collect())
}

/// 实时请求流只读日志末尾这么多字节，够放几百条记录。
const RECENT_TAIL_BYTES: u64 = 256 * 1024;

/// 读取最近 `limit` 条请求日志（含正在进行的请求），按开始时间倒序返回。
/// 给托盘、总览这种每秒轮询的实时请求流用：只读文件末尾，不每次解析整个日志。
pub fn read_recent_request_logs(limit: usize) -> std::io::Result<Vec<RequestLogEntry>> {
    let mut entries = read_recent_request_logs_at(&request_log_path(), limit)?;
    entries.extend(running_requests());
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.started_at_ms));
    entries.truncate(limit);
    Ok(entries)
}

/// 只读日志文件末尾一段；末尾凑不够 `limit` 条时退回整文件读取。
pub fn read_recent_request_logs_at(path: &Path, limit: usize) -> std::io::Result<Vec<RequestLogEntry>> {
    use std::io::{Read, Seek, SeekFrom};
    let guard = lock_request_log()?;
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let start = file.metadata()?.len().saturating_sub(RECENT_TAIL_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    drop(file);
    drop(guard);
    let mut lines = bytes.split(|byte| *byte == b'\n');
    // 从文件中间开始读时，第一行多半被截断，丢掉。
    if start > 0 {
        lines.next();
    }
    let mut entries = VecDeque::with_capacity(limit.min(1024));
    for line in lines {
        if let Ok(entry) = serde_json::from_slice::<RequestLogEntry>(line.trim_ascii()) {
            entries.push_back(entry);
            if entries.len() > limit {
                entries.pop_front();
            }
        }
    }
    if start > 0 && entries.len() < limit {
        return read_request_logs_at(path, limit);
    }
    Ok(entries.into_iter().rev().collect())
}

pub fn clear_request_logs() -> std::io::Result<()> {
    clear_request_logs_at(&request_log_path())
}

pub fn clear_request_logs_at(path: &Path) -> std::io::Result<()> {
    let _guard = lock_request_log()?;
    let _lock = lock_request_log_file(path)?;
    let mut positions = CapturePositions::load(path)?;
    if !positions.committed.is_empty() {
        positions.invalidate(path)?;
    }
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    Ok(())
}

/// 强证据不使用旧解析器的 cached=0 回退，也不把 HTTP 200 当作完成。
#[derive(Clone, Debug)]
pub(crate) struct FinalResponseUsage {
    pub usage: RequestUsage,
    pub response_id: Option<String>,
}

pub(crate) fn final_response_usage(value: &Value) -> Option<FinalResponseUsage> {
    let response = value.get("response").unwrap_or(value);
    if response.get("status").and_then(Value::as_str) != Some("completed")
        || response.get("error").is_some_and(|error| !error.is_null())
        || response.get("incomplete_details").is_some_and(|details| !details.is_null())
    {
        return None;
    }
    let usage = response.get("usage")?;
    let cached = usage.pointer("/input_tokens_details/cached_tokens")?.as_u64()?;
    let parsed = usage_from_responses_usage(usage)?;
    (cached <= parsed.input_tokens && parsed.reasoning_tokens <= parsed.output_tokens)
        .then(|| FinalResponseUsage {
            usage: parsed,
            response_id: response.get("id").and_then(Value::as_str)
                .filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_graphic()))
                .map(str::to_owned),
        })
}

/// 从非流式 Responses JSON（或 `response.completed` 的 data）里提取 usage。
pub fn usage_from_response_json(value: &Value) -> Option<RequestUsage> {
    let usage = value
        .get("response")
        .and_then(|response| response.get("usage"))
        .or_else(|| value.get("usage"))?;
    usage_from_responses_usage(usage)
}

/// Responses / Anthropic 形状的 usage 对象（input_tokens / output_tokens）。
fn usage_from_responses_usage(usage: &Value) -> Option<RequestUsage> {
    let input_tokens = usage.get("input_tokens").and_then(Value::as_u64)?;
    let output_tokens = usage.get("output_tokens").and_then(Value::as_u64)?;
    let cache_read = usage.get("cache_read_input_tokens").and_then(Value::as_u64);
    let cache_write = usage.get("cache_creation_input_tokens").and_then(Value::as_u64);
    // Responses 的输入已包含缓存，Anthropic Messages 另报缓存读写。
    let input_tokens = if usage.get("input_tokens_details").is_some_and(Value::is_object) {
        input_tokens
    } else {
        input_tokens
            .saturating_add(cache_read.unwrap_or_default())
            .saturating_add(cache_write.unwrap_or_default())
    };
    let cached_tokens = usage
        .pointer("/input_tokens_details/cached_tokens")
        .and_then(Value::as_u64)
        .or(cache_read)
        .unwrap_or(0);
    let reasoning_tokens = usage
        .pointer("/output_tokens_details/reasoning_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    Some(RequestUsage {
        input_tokens,
        output_tokens,
        cached_tokens,
        reasoning_tokens,
    })
}

/// 从任意响应 JSON 里尽力提取 usage（含 chat completions 的 prompt/completion 字段）。
pub fn usage_from_body_bytes(body: &[u8]) -> Option<RequestUsage> {
    let value: Value = serde_json::from_slice(body).ok()?;
    if let Some(usage) = usage_from_response_json(&value) {
        return Some(usage);
    }
    usage_from_usage_value(value.get("usage")?)
}

/// 从单个 usage 对象里提取用量：Responses / Anthropic 的 input/output 字段与
/// chat completions 的 prompt/completion 字段都认。流式转换器收尾时用它记账（#2803）。
pub fn usage_from_usage_value(usage: &Value) -> Option<RequestUsage> {
    if let Some(parsed) = usage_from_responses_usage(usage) {
        return Some(parsed);
    }
    let input_tokens = usage
        .get("prompt_tokens")
        .or_else(|| usage.get("input_tokens"))
        .and_then(Value::as_u64)?;
    let output_tokens = usage
        .get("completion_tokens")
        .or_else(|| usage.get("output_tokens"))
        .and_then(Value::as_u64)?;
    let cached_tokens = usage
        .pointer("/prompt_tokens_details/cached_tokens")
        .and_then(Value::as_u64)
        .or_else(|| usage.pointer("/input_tokens_details/cached_tokens").and_then(Value::as_u64))
        .unwrap_or(0);
    let reasoning_tokens = usage
        .pointer("/completion_tokens_details/reasoning_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    Some(RequestUsage {
        input_tokens,
        output_tokens,
        cached_tokens,
        reasoning_tokens,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(id: &str) -> RequestLogEntry {
        RequestLogEntry {
            id: id.to_string(),
            timestamp_ms: 0,
            started_at_ms: 0,
            duration_ms: 0,
            method: "POST".to_string(),
            path: "/v1/responses".to_string(),
            status_code: 200,
            success: true,
            stream: true,
            model: "gpt-6.1-sol".to_string(),
            thread_id: Some("thread-1".to_string()),
            upstream_model: "gpt-6.1-sol".to_string(),
            relay_id: "relay-a".to_string(),
            relay_name: "供应商 4".to_string(),
            wire_api: "Responses".to_string(),
            attempts: 2,
            auto_retries: 1,
            retry_reasons: vec!["upstream_stream_failed:server_is_overloaded".to_string()],
            attempt_details: Vec::new(),
            state: None,
            upstream_started_at_ms: None,
            first_token_ms: Some(120),
            estimated_output_tokens: None,
            phase: None,
            retry_at_ms: None,
            error: None,
            stream_outcome: None,
            usage: Some(RequestUsage {
                input_tokens: 1000,
                output_tokens: 200,
                cached_tokens: 900,
                reasoning_tokens: 50,
            }),
            cache_hit_ratio: None,
            final_response_evidence: None,
            final_response_id: None,
            transport: None,
            purpose: None,
            agent: None,
        }
    }

    #[test]
    fn transport_metadata_minimizes_content_and_includes_fallback() {
        let body = json!({"input":"SECRET","instructions":"SECRET","tools":[{"name":"SECRET"}],
            "reasoning":{"effort":"high"}, "service_tier":"priority", "api_key":"SECRET",
            "client_metadata":{"x-codex-turn-metadata":"{\"task_type\":\"memory_stage1\"}"}});
        let mut metrics = TransportMetrics::default();
        metrics.record(&body, 120, 100, 30, true, false);
        metrics.record(&body, 120, 100, 100, false, true);
        assert_eq!((metrics.input_bytes,metrics.json_bytes,metrics.body_bytes), (120,200,130));
        assert_eq!((metrics.sends,metrics.zstd_sends,metrics.fallback_415), (2,1,true));
        assert_eq!(metrics.effort.as_deref(), Some("high"));
        assert_eq!(metrics.tier.as_deref(), Some("priority"));
        assert_eq!(request_purpose(&body).as_deref(), Some("memoryExtract"));
        assert_eq!(request_purpose(&json!({"input":"memory_stage1"})), None);
        assert_eq!(request_purpose(&json!({"client_metadata":{"task_type":"thread_title","turn_trigger":"memory_stage1"}})), None);
        assert!(!wire_shape(&body, &metrics).to_string().contains("SECRET"));
        metrics.record(&json!({"service_tier":"SECRET","reasoning_effort":"SECRET"}),120,100,100,false,false);
        assert!(!serde_json::to_string(&metrics).unwrap().contains("SECRET"));
        let mut preview = Preview::default();
        preview.rows.push_back(("x".into(),Value::Null));
        preview.expires = Some(std::time::Instant::now());
        assert!(!preview.active() && preview.rows.is_empty());
    }

    #[test]
    fn request_time_range_is_half_open() {
        let filter = RequestLogFilter { since_ms: Some(10), until_ms: Some(20), ..Default::default() };
        let mut row = entry("range");
        for (ms, expected) in [(9,false),(10,true),(19,true),(20,false)] {
            row.started_at_ms = ms;
            assert_eq!(filter.matches(&row), expected);
        }
        row.started_at_ms = 9;
        row.timestamp_ms = 10;
        assert!(filter.matches(&row));
    }

    #[test]
    fn final_response_evidence_round_trip_and_legacy_absence() {
        let legacy = serde_json::to_value(entry("legacy")).unwrap();
        assert!(legacy.get("finalResponseEvidence").is_none());
        assert!(legacy.get("finalResponseId").is_none());
        let mut row: RequestLogEntry = serde_json::from_value(legacy).unwrap();
        assert!(row.final_response_evidence.is_none());
        assert!(row.final_response_id.is_none());
        row.final_response_evidence = Some(FINAL_RESPONSE_EVIDENCE_V1.to_string());
        row.final_response_id = Some("resp_delivered".to_string());
        let raw = serde_json::to_value(row).unwrap();
        assert_eq!(raw["finalResponseEvidence"], "final-response-v1");
        assert_eq!(raw["finalResponseId"], "resp_delivered");
        let parsed: RequestLogEntry = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.final_response_id.as_deref(), Some("resp_delivered"));
        assert_eq!(parsed.final_response_evidence.as_deref(), Some("final-response-v1"));
    }

    #[test]
    fn anthropic_usage_includes_read_and_written_cache_in_input() {
        let usage = usage_from_usage_value(&json!({
            "input_tokens": 2, "output_tokens": 109,
            "cache_read_input_tokens": 579209, "cache_creation_input_tokens": 1234,
        })).unwrap();
        assert_eq!(usage.input_tokens, 580445);
        assert_eq!(usage.cached_tokens, 579209);
        let usage = usage_from_usage_value(&json!({
            "input_tokens": 100, "output_tokens": 10,
            "input_tokens_details": {"cached_tokens": 88},
        })).unwrap();
        assert_eq!(usage.input_tokens, 100);
        assert_eq!(usage.cached_tokens, 88);
    }

    #[test]
    fn final_response_usage_requires_explicit_complete_counts_and_success() {
        let complete = json!({"status":"completed","usage":{
            "input_tokens":12,"output_tokens":3,"input_tokens_details":{"cached_tokens":0}
        }});
        assert_eq!(final_response_usage(&complete).unwrap().usage.cached_tokens, 0);
        let long = "x".repeat(1024);
        for (id, expected) in [("resp_ok", Some("resp_ok")), ("", None), ("two words", None), (long.as_str(), Some(long.as_str()))] {
            let mut response = complete.clone();
            response["id"] = json!(id);
            assert_eq!(final_response_usage(&response).unwrap().response_id.as_deref(), expected);
        }
        for pointer in [
            "/status", "/usage/input_tokens", "/usage/output_tokens",
            "/usage/input_tokens_details/cached_tokens",
        ] {
            let mut missing = complete.clone();
            *missing.pointer_mut(pointer).unwrap() = Value::Null;
            assert!(final_response_usage(&missing).is_none(), "{pointer}");
        }
        for status in ["in_progress", "incomplete", "failed"] {
            let mut failed = complete.clone();
            failed["status"] = json!(status);
            assert!(final_response_usage(&failed).is_none());
        }
        for (pointer, invalid) in [
            ("/usage/input_tokens_details/cached_tokens", json!(13)),
            ("/usage/input_tokens", json!(-1)),
            ("/usage/output_tokens", json!("3")),
        ] {
            let mut failed = complete.clone();
            *failed.pointer_mut(pointer).unwrap() = invalid;
            assert!(final_response_usage(&failed).is_none());
        }
        let mut failed = complete;
        failed["error"] = json!({"code":"server_error"});
        assert!(final_response_usage(&failed).is_none());
    }

    #[test]
    fn upstream_model_binding_uses_mutated_body_and_is_not_deserialized() {
        let mut trace = RequestTrace::default();
        let mut body = json!({"model":"before-middleware"});
        body["model"] = json!("after-middleware");
        trace.bind_upstream_model(&body);
        assert_eq!(trace.upstream_model, "after-middleware");
        assert!(trace.upstream_model_bound);
        let mut raw = serde_json::to_value(&trace).unwrap();
        assert!(raw.get("upstreamModelBound").is_none());
        raw["upstreamModelBound"] = json!(true);
        let restored: RequestTrace = serde_json::from_value(raw).unwrap();
        assert!(!restored.upstream_model_bound);
        trace.bind_upstream_model(&json!({}));
        assert!(!trace.upstream_model_bound);
        assert!(trace.upstream_model.is_empty());
    }

    #[test]
    fn page_filters_by_time_agent_provider_and_model() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("request-log.jsonl");
        let mut rows = Vec::new();
        for (index, (agent, relay, model)) in [
            (None, "relay-a", "gpt-6.1-sol"),
            (Some("claude"), "relay-a", "kimi-k2"),
            (Some("claude"), "relay-b", "Kimi-K2"),
            (Some("grok"), "relay-b", "glm-4.6"),
        ]
        .into_iter()
        .enumerate()
        {
            let mut row = entry(&format!("e{index}"));
            row.started_at_ms = 1_000 * (index as u64 + 1);
            row.agent = agent.map(str::to_string);
            row.relay_id = relay.to_string();
            row.upstream_model = model.to_string();
            rows.push(row);
        }
        for row in &rows {
            append_request_log_at(&path, row).unwrap();
        }
        let ids = |page: &RequestLogPage| page.entries.iter().map(|entry| entry.id.clone()).collect::<Vec<_>>();

        let all = read_request_log_page_at(&path, 10, &RequestLogFilter::default()).unwrap();
        assert_eq!(ids(&all), vec!["e3", "e2", "e1", "e0"]);
        assert!(!all.more);
        assert_eq!(all.oldest_ms, Some(1_000));

        let codex = RequestLogFilter { agent: Some("codex".to_string()), ..Default::default() };
        assert_eq!(ids(&read_request_log_page_at(&path, 10, &codex).unwrap()), vec!["e0"], "没写 Agent 的算 Codex");

        let kimi = RequestLogFilter { model: Some("kimi-k2".to_string()), ..Default::default() };
        assert_eq!(ids(&read_request_log_page_at(&path, 10, &kimi).unwrap()), vec!["e2", "e1"], "模型名忽略大小写");

        let relay = RequestLogFilter { relay_id: Some("relay-b".to_string()), since_ms: Some(3_500), ..Default::default() };
        assert_eq!(ids(&read_request_log_page_at(&path, 10, &relay).unwrap()), vec!["e3"]);

        let limited = read_request_log_page_at(&path, 2, &RequestLogFilter::default()).unwrap();
        assert_eq!(ids(&limited), vec!["e3", "e2"]);
        assert!(limited.more, "符合条件的不止这些");
        assert_eq!(limited.oldest_ms, Some(1_000), "最早一条按整个文件算");
    }

    #[test]
    fn page_unknown_provider_filter_only_keeps_requests_without_relay() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("request-log.jsonl");
        for (index, relay) in ["relay-a", "", "relay-b", "  ", ""].into_iter().enumerate() {
            let mut row = entry(&format!("e{index}"));
            row.started_at_ms = 1_000 * (index as u64 + 1);
            row.relay_id = relay.to_string();
            row.relay_name = if relay.is_empty() { String::new() } else { format!("name-{relay}") };
            append_request_log_at(&path, &row).unwrap();
        }
        let ids = |filter: &RequestLogFilter| {
            read_request_log_page_at(&path, 10, filter)
                .unwrap()
                .entries
                .into_iter()
                .map(|entry| entry.id)
                .collect::<Vec<_>>()
        };

        let unknown = RequestLogFilter { relay_unknown: true, ..Default::default() };
        assert_eq!(ids(&unknown), vec!["e4", "e3", "e1"], "「未知」只留没有供应商的请求");
        let ranged = RequestLogFilter { relay_unknown: true, since_ms: Some(3_500), ..Default::default() };
        assert_eq!(ids(&ranged), vec!["e4", "e3"], "时间段照常生效");
        assert_eq!(ids(&RequestLogFilter::default()).len(), 5, "不筛供应商仍是全部");
        let named = RequestLogFilter { relay_id: Some("relay-b".to_string()), ..Default::default() };
        assert_eq!(ids(&named), vec!["e2"], "普通供应商 id 筛选不变");
    }

    #[test]
    fn attempt_details_round_trip_and_legacy_entries_default_empty() {
        let mut retried = entry("retried");
        retried.attempt_details.push(RequestAttemptDetail {
            attempt: 1,
            code: Some("server_is_overloaded".to_string()),
            message: Some("Our servers are currently overloaded.".to_string()),
            delay_ms: Some(250),
        });
        let raw = serde_json::to_value(&retried).unwrap();
        assert_eq!(raw["attemptDetails"][0]["attempt"], json!(1));
        assert_eq!(
            raw["attemptDetails"][0]["code"],
            json!("server_is_overloaded")
        );
        assert_eq!(raw["attemptDetails"][0]["delayMs"], json!(250));
        let parsed: RequestLogEntry = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.attempt_details, retried.attempt_details);

        // 旧日志没有 attemptDetails：读入后为空，且空明细不写盘。
        let mut legacy = serde_json::to_value(entry("legacy")).unwrap();
        legacy.as_object_mut().unwrap().remove("attemptDetails");
        let parsed: RequestLogEntry = serde_json::from_value(legacy).unwrap();
        assert!(parsed.attempt_details.is_empty());
        let empty = serde_json::to_value(entry("empty")).unwrap();
        assert!(empty.get("attemptDetails").is_none());
    }

    #[test]
    fn physical_append_time_leaves_completion_order_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("request-log.jsonl");
        for completed in [200, 100] {
            let mut row = entry(&completed.to_string());
            row.timestamp_ms = completed;
            append_request_log_at(&path, &row).unwrap();
        }
        let text = std::fs::read_to_string(&path).unwrap();
        let rows: Vec<Value> = text.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(rows[0]["timestampMs"], 200);
        assert_eq!(rows[1]["timestampMs"], 100);
        let first = rows[0]["appendedAtMs"].as_u64().unwrap();
        let last = rows[1]["appendedAtMs"].as_u64().unwrap();
        assert!(first > 0 && first <= last);
    }

    #[test]
    fn appends_reads_and_clears_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REQUEST_LOG_FILE);
        let mut first = entry("first");
        first.finish(120);
        assert_eq!(first.duration_ms, 120);
        assert_eq!(first.cache_hit_ratio, Some(0.9));
        append_request_log_at(&path, &first).unwrap();
        append_request_log_at(&path, &entry("second")).unwrap();

        let logs = read_request_logs_at(&path, 10).unwrap();
        assert_eq!(logs.len(), 2);
        assert_eq!(logs[0].id, "second", "按时间倒序");
        assert_eq!(logs[1].id, "first");
        assert_eq!(logs[1].duration_ms, 120);
        assert_eq!(read_request_logs_at(&path, 1).unwrap().len(), 1);

        clear_request_logs_at(&path).unwrap();
        assert!(read_request_logs_at(&path, 10).unwrap().is_empty());
        assert!(clear_request_logs_at(&path).is_ok());
    }

    #[tokio::test]
    async fn manual_cancellation_targets_one_live_id_and_survives_early_signal() {
        let mut selected = register_cancellation("manual-cancel-selected");
        let other = register_cancellation("manual-cancel-other");
        assert_eq!(live_cancellation_pending("manual-cancel-selected"), Some(false));
        assert!(cancel_live_request("manual-cancel-selected"));
        tokio::time::timeout(
            std::time::Duration::from_secs(1), wait_for_cancellation(Some(&mut selected)),
        ).await.unwrap();
        assert_eq!(live_cancellation_pending("manual-cancel-selected"), Some(true));
        assert!(!*other.borrow());
        drop(selected);
        assert!(!cancel_live_request("manual-cancel-selected"));
        assert!(!cancel_live_request("manual-cancel-missing"));
        live_cancellations().lock().unwrap().retain(|id, _| !id.starts_with("manual-cancel-"));
    }

    #[test]
    fn live_requests_are_visible_until_finished() {
        let _guard = request_log_test_guard();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(REQUEST_LOG_FILE);
        set_request_log_path_for_tests(Some(path.clone()));

        let mut running = entry("live-1");
        running.state = Some("running".to_string());
        running.success = false;
        start_request(&running);
        record_input_bytes("live-1", 207);
        record_upload("live-1", &json!({"service_tier":"priority"}), 190, 180, 105, true, false);
        record_header_time("live-1", std::time::Duration::from_millis(17));
        update_running(&running);
        update_running_output_estimate("live-1", 42);
        update_running_retry("live-1", 2, 1, vec!["upstream_buffered_overload".to_string()]);
        update_running_backoff("live-1", "retrying", std::time::Duration::from_secs(2));
        let backoff = running_request("live-1").unwrap();
        assert_eq!(backoff.phase.as_deref(), Some("retrying"));
        assert!(backoff.retry_at_ms.is_some());
        update_running_phase("live-1", "requesting");
        assert!(running_request("live-1").unwrap().retry_at_ms.is_none());
        let visible = read_request_logs(10).unwrap();
        assert!(visible.iter().any(|item| item.id == "live-1" && item.state.as_deref() == Some("running")));
        assert!(visible.iter().any(|item| item.estimated_output_tokens == Some(42)));
        assert!(visible.iter().any(|item| item.attempts == 2 && item.auto_retries == 1));

        let mut finished = running.clone();
        finished.success = true;
        finished.finish(200);
        finish_request(&finished);
        assert!(running_requests().is_empty());
        let entries = read_request_logs(10).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].state.as_deref(), Some("success"));
        let metrics = entries[0].transport.as_ref().unwrap();
        assert_eq!((metrics.input_bytes, metrics.json_bytes, metrics.body_bytes), (207,180,105));
        assert_eq!(metrics.header_ms, Some(17));
        assert_eq!(metrics.tier.as_deref(), Some("priority"));

        set_request_log_path_for_tests(None);
    }

    #[test]
    fn many_active_requests_keep_actual_supplier_and_first_token() {
        let _guard = request_log_test_guard();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(REQUEST_LOG_FILE);
        set_request_log_path_for_tests(Some(path.clone()));
        for index in 0..96 {
            start_request(&entry(&format!("active-{index:03}")));
        }
        let trace = RequestTrace {
            relay_id: "actual-relay".into(),
            relay_name: "Actual relay".into(),
            upstream_model: "actual-model".into(),
            wire_api: "responses".into(),
            ..Default::default()
        };
        update_running_route("active-000", &trace, true);
        assert_eq!(running_requests().len(), 96);
        let mut finished = entry("active-000");
        finished.relay_id.clear();
        finished.first_token_ms = None;
        finish_request(&finished);
        let saved = read_request_logs_at(&path, 1).unwrap().pop().unwrap();
        assert_eq!(saved.relay_id, "actual-relay");
        assert_eq!(saved.upstream_model, "actual-model");
        assert_eq!(saved.first_token_ms, Some(120));
        let mut final_route = entry("active-001");
        final_route.relay_id = "final-relay".into();
        finish_request(&final_route);
        assert_eq!(
            read_request_logs_at(&path, 1).unwrap()[0].relay_id,
            "final-relay"
        );
        for index in 2..96 {
            finish_request(&entry(&format!("active-{index:03}")));
        }
        assert!(running_requests().is_empty());
        set_request_log_path_for_tests(None);
    }

    #[test]
    fn live_route_and_snapshot_updates_preserve_stream_progress() {
        let _guard = request_log_test_guard();
        let mut running = entry("live-route-progress");
        running.first_token_ms = None;
        running.phase = Some("requesting".to_string());
        start_request(&running);
        let mut trace = RequestTrace {
            relay_id: "selected-relay".to_string(),
            relay_name: "Selected relay".to_string(),
            upstream_model: "real-model".to_string(),
            wire_api: "responses".to_string(),
            ..Default::default()
        };
        update_running_route(&running.id, &trace, true);
        let selected = running_requests().into_iter().find(|row| row.id == running.id).unwrap();
        assert_eq!(selected.relay_id, trace.relay_id);
        assert_eq!(selected.relay_name, trace.relay_name);
        assert_eq!(selected.upstream_model, trace.upstream_model);
        assert_eq!(selected.wire_api, trace.wire_api);
        assert!(selected.stream);
        assert!(selected.first_token_ms.is_none());
        assert_eq!(selected.phase.as_deref(), Some("requesting"));

        update_running_first_token(&running.id);
        update_running_output_estimate(&running.id, 42);
        update_running_retry(&running.id, 2, 1, vec!["overload".to_string()]);
        trace.relay_id = "fallback-relay".to_string();
        update_running_route(&running.id, &trace, true);
        let generating = running_requests().into_iter().find(|row| row.id == running.id).unwrap();
        assert_eq!(generating.relay_id, "fallback-relay");
        assert_eq!(generating.phase.as_deref(), Some("generating"));
        assert_eq!(generating.estimated_output_tokens, Some(42));
        assert_eq!(generating.attempts, 2);
        assert_eq!(generating.auto_retries, 1);
        assert_eq!(generating.retry_reasons, vec!["overload"]);

        // record_upstream 的本地快照仍没有预读期间的生成进度。
        running.relay_id = trace.relay_id;
        update_running(&running);
        let updated = running_requests().into_iter().find(|row| row.id == running.id).unwrap();
        assert_eq!(updated.first_token_ms, generating.first_token_ms);
        assert!(updated.first_token_ms.is_some());
        assert_eq!(updated.phase.as_deref(), Some("generating"));
        assert_eq!(updated.estimated_output_tokens, Some(42));
        live_requests().lock().unwrap().remove(&running.id);
        update_running_route(&running.id, &RequestTrace::default(), false);
        assert!(!running_requests().iter().any(|row| row.id == running.id));
    }

    #[test]
    fn interrupted_utf8_row_does_not_hide_or_consume_completed_requests() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("requests.jsonl");
        append_request_log_at(&path, &entry("before")).unwrap();
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"{\"relayName\":\"\xe6\xb5").unwrap();
        drop(file);

        let first = read_request_log_page_at(&path, 10, &Default::default()).unwrap();
        assert_eq!(first.entries.len(), 1);
        assert_eq!(first.entries[0].id, "before");
        append_request_log_at(&path, &entry("after")).unwrap();
        for rows in [
            read_request_logs_at(&path, 10).unwrap(),
            read_recent_request_logs_at(&path, 10).unwrap(),
            read_request_log_page_at(&path, 10, &Default::default()).unwrap().entries,
        ] {
            assert_eq!(
                rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
                ["after", "before"]
            );
        }
    }

    #[test]
    fn recent_logs_read_only_the_tail_and_match_full_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REQUEST_LOG_FILE);
        assert!(read_recent_request_logs_at(&path, 5).unwrap().is_empty());

        // 每条约 8KB，60 条超过末尾窗口（256KB），走「从中间开始读」的分支。
        let padding = "x".repeat(8 * 1024);
        for index in 0..60 {
            let mut item = entry(&format!("tail-{index}"));
            item.relay_name = format!("{padding}-{index}");
            append_request_log_at(&path, &item).unwrap();
        }
        let recent = read_recent_request_logs_at(&path, 5).unwrap();
        let ids: Vec<&str> = recent.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["tail-59", "tail-58", "tail-57", "tail-56", "tail-55"]);

        // 末尾窗口凑不够时退回整文件读取，结果和完整读取一致。
        let many = read_recent_request_logs_at(&path, 50).unwrap();
        let full = read_request_logs_at(&path, 50).unwrap();
        assert_eq!(
            many.iter().map(|item| &item.id).collect::<Vec<_>>(),
            full.iter().map(|item| &item.id).collect::<Vec<_>>()
        );
        assert_eq!(many.len(), 50);
    }

    #[test]
    fn recent_logs_include_running_requests() {
        let _guard = request_log_test_guard();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(REQUEST_LOG_FILE);
        set_request_log_path_for_tests(Some(path.clone()));

        let mut done = entry("flow-done");
        done.started_at_ms = 100;
        append_request_log_at(&path, &done).unwrap();
        let mut running = entry("flow-live");
        running.started_at_ms = 200;
        running.state = Some("running".to_string());
        start_request(&running);

        let recent = read_recent_request_logs(10).unwrap();
        assert_eq!(recent[0].id, "flow-live");
        assert_eq!(recent[1].id, "flow-done");

        finish_request(&running);
        set_request_log_path_for_tests(None);
    }

    #[test]
    fn shared_log_honors_foreign_capture_and_serializes_append_with_replace() {
        const TEST: &str = "request_log::tests::shared_log_honors_foreign_capture_and_serializes_append_with_replace";
        if let Some(path) = std::env::var_os("CPP_LOG_ROTATION_CHILD").map(PathBuf::from) {
            let capture = RequestLogCapture::new(path.clone()).unwrap();
            std::fs::write(&path, b"old\n".repeat(600_000)).unwrap();
            std::fs::write(path.with_added_extension("ready"), []).unwrap();
            wait_for(&path.with_added_extension("appended"));
            let contents = std::fs::read(&path).unwrap();
            assert!(contents.len() as u64 > MAX_LOG_BYTES);
            capture.commit(&capture_snapshot(&path, &contents).unwrap()).unwrap();
            return;
        }
        if let Some(path) = std::env::var_os("CPP_LOG_APPEND_CHILD").map(PathBuf::from) {
            wait_for(&path.with_added_extension("ready"));
            append_request_log_at(&path, &entry("before")).unwrap();
            let contents = std::fs::read(&path).unwrap();
            assert!(contents.len() as u64 > MAX_LOG_BYTES);
            let capture = RequestLogCapture::new(path.clone()).unwrap();
            capture.commit(&capture_snapshot(&path, &contents).unwrap()).unwrap();
            assert_eq!(std::fs::metadata(&path).unwrap().len(), contents.len() as u64);
            std::fs::write(path.with_added_extension("appended"), []).unwrap();
            wait_for(&path.with_added_extension("copied"));
            let probe = open_log_lock(&path, "lock").unwrap();
            let error = fs2::FileExt::try_lock_exclusive(&probe).unwrap_err();
            assert_eq!(error.raw_os_error(), fs2::lock_contended_error().raw_os_error());
            std::fs::write(path.with_added_extension("contended"), []).unwrap();
            append_request_log_at(&path, &entry("after")).unwrap();
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REQUEST_LOG_FILE);
        let spawn = |role: &str| std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"]).env(role, &path).spawn().unwrap();
        let mut rotate = spawn("CPP_LOG_ROTATION_CHILD");
        let mut append = spawn("CPP_LOG_APPEND_CHILD");
        let results = [rotate.wait().unwrap(), append.wait().unwrap()];
        assert!(results.iter().all(|status| status.success()));
        assert!(std::fs::metadata(&path).unwrap().len() < MAX_LOG_BYTES);
        let entries = read_request_logs_at(&path, 10).unwrap();
        assert_eq!(entries.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(), ["after", "before"]);
        // 子进程退出后，即使槽位记录还在，也不再阻止普通轮转。
        std::fs::write(&path, b"old\n".repeat(600_000)).unwrap();
        append_request_log_at(&path, &entry("ordinary")).unwrap();
        assert!(std::fs::metadata(path).unwrap().len() <= KEEP_LOG_BYTES);
    }

    pub(super) fn wait_for(path: &Path) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !path.exists() {
            assert!(std::time::Instant::now() < deadline, "timeout: {path:?}");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    #[test]
    fn captured_rotation_keeps_every_concurrent_append() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REQUEST_LOG_FILE);
        let retention = RequestLogCapture::new(path.clone()).unwrap();
        let other_capture = RequestLogCapture::new(path.clone()).unwrap();
        let padding = "p".repeat(64 * 1024);
        let ids: Vec<_> = (0..40).map(|index| format!("before-{index}")).collect();
        for id in &ids {
            let mut item = entry(id);
            item.relay_name = padding.clone();
            append_request_log_at(&path, &item).unwrap();
        }
        let contents = std::fs::read(&path).unwrap();
        assert!(contents.len() as u64 > MAX_LOG_BYTES);
        let snapshot = capture_snapshot(&path, &contents).unwrap();
        for index in 0..40 {
            let mut item = entry(&format!("after-{index}"));
            item.relay_name = padding.clone();
            append_request_log_at(&path, &item).unwrap();
        }
        assert_eq!(read_request_logs_at(&path, 100).unwrap().len(), 80);
        assert!(!retention.commit(&snapshot).unwrap(), "等待另一采集器时不忙轮询");
        assert_eq!(read_request_logs_at(&path, 100).unwrap().len(), 80);
        assert!(other_capture.commit(&snapshot).unwrap());
        let retained = read_request_logs_at(&path, 100).unwrap();
        assert_eq!(retained.len(), 40);
        assert_eq!(
            retained.iter().filter(|row| row.id.starts_with("after-")).count(),
            40
        );
        let contents = std::fs::read(&path).unwrap();
        let snapshot = capture_snapshot(&path, &contents).unwrap();
        assert!(!retention.commit(&snapshot).unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), contents.len() as u64);
        assert!(!other_capture.commit(&snapshot).unwrap());
        assert!(std::fs::metadata(&path).unwrap().len() <= KEEP_LOG_BYTES);
        drop(other_capture);
        drop(retention);
        for index in 0..32 {
            let mut item = entry(&format!("ordinary-{index}"));
            item.relay_name = padding.clone();
            append_request_log_at(&path, &item).unwrap();
        }
        assert!(std::fs::metadata(&path).unwrap().len() <= MAX_LOG_BYTES);
        assert_eq!(read_request_logs_at(&path, 1).unwrap()[0].id, "ordinary-31");
        let _reopened = RequestLogCapture::new(path.clone()).unwrap();
        for index in 0..40 {
            let mut item = entry(&format!("reopened-{index}"));
            item.relay_name = padding.clone();
            append_request_log_at(&path, &item).unwrap();
        }
        assert!(std::fs::metadata(&path).unwrap().len() > MAX_LOG_BYTES);
        assert_eq!(
            read_request_logs_at(&path, 100).unwrap().iter()
                .filter(|row| row.id.starts_with("reopened-")).count(),
            40
        );
    }

    fn capture_snapshot(path: &Path, contents: &[u8]) -> Option<RequestLogSnapshot> {
        let _guard = lock_request_log().unwrap();
        let lock = lock_request_log_file(path).unwrap();
        RequestLogSnapshot::new(path, &lock, &std::fs::File::open(path).unwrap(), contents).unwrap()
    }

    #[test]
    fn replacement_log_requires_each_collector_to_commit_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REQUEST_LOG_FILE);
        let first = RequestLogCapture::new(path.clone()).unwrap();
        let second = RequestLogCapture::new(path.clone()).unwrap();
        let old = b"old\n".repeat(800_000);
        let new = b"new\n".repeat(800_000);
        std::fs::write(&path, &old).unwrap();
        first.commit(&capture_snapshot(&path, &old).unwrap()).unwrap();
        crate::settings::atomic_write(&path, &new).unwrap();
        let snapshot = capture_snapshot(&path, &new).unwrap();
        second.commit(&snapshot).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), new.len() as u64);
        first.commit(&snapshot).unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() <= KEEP_LOG_BYTES);
    }

    #[test]
    fn captured_rotation_refuses_rewritten_or_cleared_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REQUEST_LOG_FILE);
        let retention = RequestLogCapture::new(path.clone()).unwrap();
        let padding = "p".repeat(64 * 1024);
        let ids: Vec<_> = (0..40).map(|index| format!("entry-{index}")).collect();
        for id in &ids {
            let mut item = entry(id);
            item.relay_name = padding.clone();
            append_request_log_at(&path, &item).unwrap();
        }
        let contents = std::fs::read(&path).unwrap();
        let snapshot = capture_snapshot(&path, &contents).unwrap();
        let mut rewritten = contents;
        let start = snapshot.len as usize - snapshot.anchor.len();
        let position = start + snapshot.anchor.iter().position(|byte| *byte == b'p').unwrap();
        rewritten[position] = b'q';
        std::fs::write(&path, &rewritten).unwrap();
        assert!(retention.commit(&snapshot).unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), rewritten.len() as u64);
        clear_request_logs_at(&path).unwrap();
        rewritten[position] = b'p';
        std::fs::write(&path, &rewritten).unwrap();
        assert!(retention.commit(&snapshot).unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), rewritten.len() as u64);
        assert!(capture_snapshot(&path, b"{").is_none());
    }

    #[test]
    fn prolonged_capture_failure_bounds_log_and_marks_missing_prefix() {
        use std::io::{Seek, SeekFrom, Write};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REQUEST_LOG_FILE);
        let _retention = RequestLogCapture::new(path.clone()).unwrap();
        let mut file = std::fs::File::create(&path).unwrap();
        file.seek(SeekFrom::Start(MAX_CAPTURE_LOG_BYTES - 1)).unwrap();
        file.write_all(b"\n").unwrap();
        drop(file);
        append_request_log_at(&path, &entry("still-recorded")).unwrap();
        let contents = std::fs::read(&path).unwrap();
        let header = contents.split(|byte| *byte == b'\n').next().unwrap();
        let gap: Value = serde_json::from_slice(header).unwrap();
        assert!(gap["captureGapBeforeMs"].as_u64().unwrap() > 0);
        assert!(contents.len() < KEEP_LOG_BYTES as usize);
        assert_eq!(read_request_logs_at(&path, 1).unwrap()[0].id, "still-recorded");
    }

    #[test]
    fn oversized_log_keeps_only_recent_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REQUEST_LOG_FILE);
        let padding = "x".repeat(64 * 1024);
        for index in 0..40 {
            let mut item = entry(&format!("entry-{index}"));
            item.relay_name = format!("{padding}-{index}");
            append_request_log_at(&path, &item).unwrap();
        }
        assert!(std::fs::metadata(&path).unwrap().len() <= MAX_LOG_BYTES);
        let logs = read_request_logs_at(&path, 1000).unwrap();
        assert!(!logs.is_empty());
        assert_eq!(logs[0].id, "entry-39");
        assert!(logs.len() < 40, "裁剪后不应保留全部记录: {}", logs.len());
    }

    #[test]
    fn usage_is_extracted_from_completed_response() {
        let completed = json!({
            "type": "response.completed",
            "response": {
                "usage": {
                    "input_tokens": 111,
                    "output_tokens": 22,
                    "input_tokens_details": {"cached_tokens": 100},
                    "output_tokens_details": {"reasoning_tokens": 7}
                }
            }
        });
        let usage = usage_from_response_json(&completed).unwrap();
        assert_eq!(usage.input_tokens, 111);
        assert_eq!(usage.output_tokens, 22);
        assert_eq!(usage.cached_tokens, 100);
        assert_eq!(usage.reasoning_tokens, 7);
        assert_eq!(usage.cache_hit_ratio(), Some(100.0 / 111.0));

        let chat = br#"{"usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":4}}}"#;
        let usage = usage_from_body_bytes(chat).unwrap();
        assert_eq!(usage.input_tokens, 10);
        assert_eq!(usage.output_tokens, 5);
        assert_eq!(usage.cached_tokens, 4);
        assert!(usage_from_body_bytes(b"not-json").is_none());
    }
}
