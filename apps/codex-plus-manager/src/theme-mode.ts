// 界面主题（#2825）：除了固定深色 / 浅色，还能跟随系统外观。
// 桌面版将选择保存在管理器状态目录；WebView 缓存用于旧版迁移和网页预览。
import { invoke } from "@tauri-apps/api/core";

export type ThemePreference = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";

export const THEME_STORAGE_KEY = "codex-plus-theme";
const SYSTEM_DARK_QUERY = "(prefers-color-scheme: dark)";
let currentPreference: ThemePreference | null = null;
let preferenceRevision = 0;

export function parseThemePreference(raw: string | null | undefined): ThemePreference {
  return raw === "dark" || raw === "light" ? raw : "system";
}

export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  if (preference === "system") return systemPrefersDark ? "dark" : "light";
  return preference;
}

/** 侧栏 / 命令面板的「切换主题」：按当前看到的颜色切到另一种，并改为固定模式。 */
export function toggledThemePreference(current: ResolvedTheme): ThemePreference {
  return current === "dark" ? "light" : "dark";
}

function cachedPreference(): ThemePreference | null {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return raw === "light" || raw === "dark" || raw === "system" ? raw : null;
  } catch {
    return null;
  }
}

export function loadThemePreference(): ThemePreference {
  return currentPreference ?? cachedPreference() ?? "system";
}

function cachePreference(preference: ThemePreference) {
  currentPreference = preference;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // WebView 存储不可用时，仍可使用当前值和原生配置。
  }
}

export function observeThemeStorage(event: StorageEvent) {
  if (event.key !== THEME_STORAGE_KEY || event.newValue === null) return;
  preferenceRevision++;
  currentPreference = parseThemePreference(event.newValue);
  applyResolvedTheme(resolveTheme(currentPreference, systemPrefersDark()));
}

export async function restoreManagerTheme(migrateLegacy: boolean) {
  const cached = cachedPreference();
  const revision = preferenceRevision;
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const preference = await invoke<ThemePreference | null>("load_manager_theme", {
        legacy: migrateLegacy ? cached : null,
      });
      if (revision !== preferenceRevision) return;
      if (preference) cachePreference(preference);
    } catch (error) {
      console.warn("读取管理器主题失败", error);
    }
  } else {
    currentPreference = cached;
  }
  applyResolvedTheme(resolveTheme(loadThemePreference(), systemPrefersDark()));
}

export async function storeThemePreference(preference: ThemePreference) {
  preferenceRevision++;
  cachePreference(preference);
  if ("__TAURI_INTERNALS__" in window) await invoke("save_manager_theme", { preference });
}

export function systemPrefersDark(): boolean {
  try {
    return window.matchMedia?.(SYSTEM_DARK_QUERY).matches ?? true;
  } catch {
    return true;
  }
}

/** 订阅系统外观变化；返回取消订阅。 */
export function watchSystemTheme(onChange: (prefersDark: boolean) => void): () => void {
  let query: MediaQueryList | undefined;
  try {
    query = window.matchMedia?.(SYSTEM_DARK_QUERY);
  } catch {
    query = undefined;
  }
  if (!query) return () => undefined;
  const listener = (event: MediaQueryListEvent) => onChange(event.matches);
  query.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
}

export function applyResolvedTheme(theme: ResolvedTheme) {
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.documentElement.classList.toggle("light", theme === "light");
}
