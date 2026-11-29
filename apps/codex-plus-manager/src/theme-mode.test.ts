import assert from "node:assert/strict";
import test from "node:test";
import { loadThemePreference, parseThemePreference, resolveTheme, restoreManagerTheme, storeThemePreference, toggledThemePreference } from "./theme-mode.ts";

test("老用户存的固定主题原样沿用，没存过或存坏了默认跟随系统", () => {
  assert.equal(parseThemePreference("dark"), "dark");
  assert.equal(parseThemePreference("light"), "light");
  assert.equal(parseThemePreference("system"), "system");
  assert.equal(parseThemePreference(null), "system");
  assert.equal(parseThemePreference("blue"), "system");
});

test("跟随系统时按系统外观解析，固定模式不受系统影响", () => {
  assert.equal(resolveTheme("system", true), "dark");
  assert.equal(resolveTheme("system", false), "light");
  assert.equal(resolveTheme("dark", false), "dark");
  assert.equal(resolveTheme("light", true), "light");
});

test("快捷切换按当前看到的颜色切到另一种固定模式", () => {
  assert.equal(toggledThemePreference("dark"), "light");
  assert.equal(toggledThemePreference("light"), "dark");
});

test("WebView 缓存失效且系统为浅色时，重开管理器或托盘仍恢复原生深色偏好", async (t) => {
  let persisted: string | null = null;
  let cached: string | null = "dark";
  const classes = new Set<string>();
  t.after(() => { Reflect.deleteProperty(globalThis, "window"); Reflect.deleteProperty(globalThis, "document"); });
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    localStorage: { getItem: () => cached, setItem: (_key: string, value: string) => { cached = value; } },
    matchMedia: () => ({ matches: false }),
    __TAURI_INTERNALS__: { invoke: async (command: string, args: { preference?: string; legacy?: string }) => {
      if (command === "save_manager_theme") persisted = args.preference!;
      else if (command === "load_manager_theme") persisted ??= args.legacy ?? null;
      else throw new Error(command);
      return persisted;
    } },
  } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    documentElement: { classList: { toggle: (name: string, active: boolean) => active ? classes.add(name) : classes.delete(name) } },
  } });
  await restoreManagerTheme(true);
  assert.equal(persisted, "dark");
  for (const preference of ["light", "system", "dark"] as const) {
    await storeThemePreference(preference);
    cached = null;
    await restoreManagerTheme(false);
    assert.equal(loadThemePreference(), preference);
    assert.equal(classes.has("dark"), preference === "dark");
  }
});
