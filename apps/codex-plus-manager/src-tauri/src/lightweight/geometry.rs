//! 主窗口位置独立保存，托盘面板和管理器配置不参与。以显示器工作区为原点记录逻辑尺寸。
use std::sync::{Mutex, OnceLock, atomic::{AtomicU64, Ordering}};
use tauri::{PhysicalPosition, PhysicalSize, Runtime, WebviewWindow, window::Monitor};

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
struct Geometry {
    monitor: Option<String>,
    origin: (i32, i32),
    offset: (f64, f64),
    inner: (f64, f64),
    maximized: bool,
}

#[derive(Clone, Copy)]
struct Area {
    origin: (i32, i32),
    size: (u32, u32),
    scale: f64,
}

impl Area {
    fn from_monitor(m: &Monitor) -> Option<Self> {
        let w = m.work_area();
        let scale = m.scale_factor();
        (w.size.width > 0 && w.size.height > 0 && scale.is_finite() && scale > 0.0).then_some(Self {
            origin: (w.position.x, w.position.y),
            size: (w.size.width, w.size.height),
            scale,
        })
    }
}

fn place(area: Area, border: (u32, u32), saved: Option<&Geometry>)
    -> (PhysicalPosition<i32>, PhysicalSize<u32>, PhysicalSize<u32>)
{
    // 先扣掉标题栏和窗口边框。小屏时同步降低最小尺寸，避免系统放大后把底部操作挤到任务栏下。
    let axis = |origin: i32, extent: u32, trim: u32, min: f64, normal: f64, restore: Option<(f64, f64)>| {
        let available = extent.saturating_sub(trim).max(1);
        let minimum = ((min * area.scale).round() as u32).clamp(1, available);
        let length = restore.map_or(normal, |(_, n)| n);
        let size = ((length * area.scale).round() as u32).clamp(minimum, available);
        let spare = (available - size) as i32;
        let relative = restore.map_or(spare / 2, |(d, _)| (d * area.scale).round() as i32);
        (origin.saturating_add(relative.clamp(0, spare)), size, minimum)
    };
    let (x, w, mw) = axis(area.origin.0, area.size.0, border.0, 960., 1180., saved.map(|g| (g.offset.0, g.inner.0)));
    let (y, h, mh) = axis(area.origin.1, area.size.1, border.1, 720., 820., saved.map(|g| (g.offset.1, g.inner.1)));
    (PhysicalPosition::new(x,y), PhysicalSize::new(w,h), PhysicalSize::new(mw,mh))
}

fn path() -> std::path::PathBuf {
    codex_plus_core::paths::default_app_state_dir().join("manager-window-v1.json")
}

fn geometry() -> &'static Mutex<Option<Geometry>> {
    static LAST: OnceLock<Mutex<Option<Geometry>>> = OnceLock::new();
    LAST.get_or_init(|| Mutex::new(std::fs::read(path()).ok()
        .and_then(|bytes| serde_json::from_slice::<Geometry>(&bytes).ok())
        .filter(|g| g.inner.0 > 0.0 && g.inner.1 > 0.0)))
}

static GENERATION: AtomicU64 = AtomicU64::new(0);
static WRITE: Mutex<()> = Mutex::new(());

fn capture<R: Runtime>(window: &WebviewWindow<R>) -> Option<()> {
    if !window.is_visible().ok()? || window.is_minimized().ok()? || window.is_fullscreen().ok()? { return None; }
    let maximized = window.is_maximized().ok()?;
    let value = if maximized {
        let mut ordinary = geometry().lock().ok()?.clone()?;
        ordinary.maximized = true;
        ordinary
    } else {
        let monitor = window.current_monitor().ok()??;
        let area = Area::from_monitor(&monitor)?;
        let origin = window.outer_position().ok()?;
        let size = window.inner_size().ok()?;
        if size.width == 0 || size.height == 0 || (origin.x == -32000 && origin.y == -32000) { return None; }
        Geometry {
            monitor: monitor.name().cloned(), origin: area.origin,
            offset: ((f64::from(origin.x) - f64::from(area.origin.0)) / area.scale,
                     (f64::from(origin.y) - f64::from(area.origin.1)) / area.scale),
            inner: (f64::from(size.width) / area.scale, f64::from(size.height) / area.scale),
            maximized,
        }
    };
    let mut slot = geometry().lock().ok()?;
    if slot.as_ref() == Some(&value) { return None; }
    *slot = Some(value);
    Some(())
}

fn flush(generation: u64) {
    let Ok(_guard) = WRITE.lock() else { return };
    if generation != GENERATION.load(Ordering::SeqCst) { return; }
    let Some(value) = geometry().lock().ok().and_then(|g| g.clone()) else { return };
    if let Ok(bytes) = serde_json::to_vec(&value) {
        let _ = codex_plus_core::settings::atomic_write(&path(), &bytes);
    }
}

pub fn schedule_geometry<R: Runtime>(window: &WebviewWindow<R>) {
    // Windows 最大化会先收到 Moved（已经是最大化坐标），再收到 Resized
    // 更新最大化标志。等事件稳定后再读取，避免把过渡尺寸当作普通窗口保存。
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(180)).await;
        if GENERATION.load(Ordering::SeqCst) != generation { return; }
        let current = window.clone();
        let _ = window.run_on_main_thread(move || {
            if GENERATION.load(Ordering::SeqCst) != generation { return; }
            capture(&current);
            // 即使此次事件没有改变尺寸也可能有一笔被下一次事件打断的写入。
            tauri::async_runtime::spawn_blocking(move || flush(generation));
        });
    });
}

pub fn remember_geometry<R: Runtime>(window: &WebviewWindow<R>) {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    capture(window);
    flush(generation);
}

pub fn restore_geometry<R: Runtime>(window: &WebviewWindow<R>) {
    if window.is_maximized().unwrap_or(false) { return; }
    let saved = geometry().lock().ok().and_then(|value| value.clone());
    let monitors = window.available_monitors().unwrap_or_default();
    let matching = saved.as_ref().and_then(|g| monitors.iter()
        .find(|m| g.monitor.is_some() && m.name() == g.monitor.as_ref())
        .or_else(|| monitors.iter().find(|m| Area::from_monitor(m).is_some_and(|a| a.origin == g.origin))));
    let selected = matching.cloned().or_else(|| window.primary_monitor().ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten());
    let Some(monitor) = selected else { return };
    let Some(area) = Area::from_monitor(&monitor) else { return };
    let (Ok(outer), Ok(inner)) = (window.outer_size(), window.inner_size()) else { return };
    let ratio = area.scale / window.scale_factor().unwrap_or(area.scale).max(0.1);
    let trim = (((outer.width.saturating_sub(inner.width)) as f64 * ratio).round() as u32,
                ((outer.height.saturating_sub(inner.height)) as f64 * ratio).round() as u32);
    let (position, size, minimum) = place(area, trim, saved.as_ref());
    let _ = window.set_min_size(Some(minimum));
    let _ = window.set_position(position);
    let _ = window.set_size(size);
    if saved.is_none() {
        let first = Geometry {
            monitor: monitor.name().cloned(), origin: area.origin,
            offset: (f64::from(position.x.saturating_sub(area.origin.0)) / area.scale,
                     f64::from(position.y.saturating_sub(area.origin.1)) / area.scale),
            inner: (f64::from(size.width) / area.scale, f64::from(size.height) / area.scale),
            maximized: false,
        };
        if let Ok(mut slot) = geometry().lock() { *slot = Some(first); }
    }
}

pub fn was_maximized() -> bool {
    geometry().lock().ok().is_some_and(|g| g.as_ref().is_some_and(|v| v.maximized))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scaled_work_area_includes_frame_and_preserves_negative_origins() {
        let saved = Geometry { monitor: None, origin: (0,0), offset: (80.,40.), inner: (1050.,730.), maximized: true };
        let wide = Area { origin: (-2560,20), size: (2560,1400), scale: 1.5 };
        let (point, size, _) = place(wide, (24,60), Some(&saved));
        assert_eq!((point.x, point.y, size.width, size.height), (-2440,80,1575,1095));
        let small = Area { origin: (0,0), size: (1366,728), scale: 1.5 };
        let (point, size, min) = place(small, (18,50), Some(&saved));
        assert_eq!((point.x, point.y, size.width, size.height), (0,0,1348,678));
        assert_eq!(min, size);
    }
    #[test]
    fn first_open_and_disconnected_monitor_remain_within_work_area() {
        let screen = Area { origin: (10,50), size: (1920,1030), scale: 1.0 };
        let (point, size, _) = place(screen, (16,40), None);
        assert_eq!((point.x, point.y, size.width, size.height), (372,135,1180,820));
        let lost = Geometry { monitor: None, origin: (0,0), offset: (-32000.,99999.), inner: (1050.,730.), maximized: false };
        let (point, _, _) = place(screen, (16,40), Some(&lost));
        assert_eq!((point.x, point.y), (10,310));
    }
}
