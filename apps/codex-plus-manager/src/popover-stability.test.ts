import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as registry from "./popover-layer.ts";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const hook = ts.transpileModule(read("./use-popover-layer.ts"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

// 真实模拟 React hook 槽位与同步 useLayoutEffect 重渲染链：
// 若 setLayout 导致无限同步重渲染，超过 50 层直接抛出与 React #185 相同的错误。
function mountSyncCommitHarness(
  id: string,
  measureMenu: (style: Record<string, unknown>) => { offsetHeight: number; clientHeight: number; scrollHeight: number },
) {
  const listeners = new Map<string, EventListener>();
  const host = {
    addEventListener(type: string, listener: EventListener) { listeners.set(type, listener); },
    removeEventListener(type: string) { listeners.delete(type); },
  };
  const frames = new Map<number, () => void>();
  const win = {
    ...host,
    innerWidth: 800,
    innerHeight: 600,
    requestAnimationFrame: (fn: () => void) => { frames.set(1, fn); return 1; },
    cancelAnimationFrame: (key: number) => frames.delete(key),
  };
  const slots: unknown[] = [];
  let cursor = 0;
  let dirty = false;
  let totalRenders = 0;
  let lastLayoutEffect: (() => void) | null = null;
  let lastEffectDeps: unknown[] | undefined;
  let effectCleanup: (() => void) | void;
  const pendingEffects: (() => void)[] = [];
  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((item, index) => !Object.is(item, prev[index]));
  };
  const react = {
    useId: () => id,
    useRef: (initial: unknown) => {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useCallback: (fn: Function) => {
      cursor++;
      return fn;
    },
    useState: (initial: unknown) => {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      const setState = (next: unknown) => {
        const value = typeof next === "function" ? (next as (prev: unknown) => unknown)(slots[index]) : next;
        if (!Object.is(slots[index], value)) {
          slots[index] = value;
          dirty = true;
        }
      };
      return [slots[index], setState];
    },
    useLayoutEffect: (fn: () => void) => {
      cursor++;
      lastLayoutEffect = fn;
    },
    useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
      cursor++;
      if (depsChanged(lastEffectDeps, deps)) {
        lastEffectDeps = deps;
        pendingEffects.push(() => {
          effectCleanup?.();
          effectCleanup = fn();
        });
      }
    },
  };
  const modules: Record<string, unknown> = {
    react,
    "./popover-layer": registry,
    "./use-escape-layer": { useEscapeLayer() {} },
  };
  const exports: Record<string, any> = {};
  new Function("exports", "require", "window", "document", hook)(
    exports,
    (name: string) => modules[name],
    win,
    { ...host, documentElement: { style: {} } },
  );

  const rect = { top: 200, bottom: 230, left: 40, right: 140, width: 100, height: 30 };
  let latestResult: { rootRef: { current: unknown }; menuRef: { current: unknown }; menuStyle: Record<string, unknown> } | null = null;
  const commit = (open: boolean) => {
    let nested = 0;
    dirty = true;
    while (dirty) {
      nested += 1;
      if (nested > 50) throw new Error("Maximum update depth exceeded");
      dirty = false;
      cursor = 0;
      lastLayoutEffect = null;
      totalRenders += 1;
      const result = exports.usePopoverLayer({ open, onOpenChange() {}, minWidth: 180, maxHeight: 300 }) as {
        rootRef: { current: unknown };
        menuRef: { current: unknown };
        menuStyle: Record<string, unknown>;
      };
      latestResult = result;
      result.rootRef.current = {
        contains: () => false,
        getBoundingClientRect: () => rect,
        querySelector: () => null,
      };
      const styleSnapshot = result.menuStyle;
      result.menuRef.current = {
        contains: () => false,
        get offsetHeight() { return measureMenu(styleSnapshot).offsetHeight; },
        get clientHeight() { return measureMenu(styleSnapshot).clientHeight; },
        get scrollHeight() { return measureMenu(styleSnapshot).scrollHeight; },
      };
      const layoutEffect = lastLayoutEffect as (() => void) | null;
      layoutEffect?.();
    }
    while (pendingEffects.length) pendingEffects.shift()?.();
  };

  return {
    commit,
    rect,
    style: () => latestResult?.menuStyle ?? {},
    renders: () => totalRenders,
    send(type: string) { listeners.get(type)?.({} as Event); },
    paint(open: boolean) {
      const callback = frames.get(1);
      assert.ok(callback);
      frames.clear();
      callback();
      if (dirty) commit(open);
    },
    unmount() { effectCleanup?.(); },
  };
}

test("滚动条出现与消失导致高度乒乓振荡时不会触发无限重渲染 (#3716)", () => {
  // 模拟 Windows 下带长说明文字的下拉框：
  // - 首次未限宽时内容自然撑宽，scrollHeight 较小（140）；
  // - 限宽到 180 且 maxHeight <= 195 时出现垂直滚动条挤窄内容、文本多折一行，scrollHeight 涨到 216；
  // - maxHeight 放宽到 >= 216 后滚动条消失、文本缩回少一行，scrollHeight 落回 190；
  // 若无振荡守卫，192 ↔ 218 会在同步 useLayoutEffect 中无限乒乓触发 React #185。
  const harness = mountSyncCommitHarness("oscillate-scrollbar", (style) => {
    if (style.width === undefined) {
      return { offsetHeight: 142, clientHeight: 140, scrollHeight: 140 };
    }
    const maxHeight = typeof style.maxHeight === "number" ? style.maxHeight : 0;
    if (maxHeight <= 195) {
      return { offsetHeight: maxHeight, clientHeight: Math.max(0, maxHeight - 2), scrollHeight: 216 };
    }
    return { offsetHeight: 192, clientHeight: 190, scrollHeight: 190 };
  });
  harness.commit(true);
  assert.ok(harness.renders() <= 6, `渲染次数应快速收敛，实际 ${harness.renders()}`);
  assert.equal(harness.style().maxHeight, 218);
  harness.unmount();
  assert.equal(registry.openPopoverCount(), 0);
});

test("DPI 缩放或亚像素持续微幅抖动时达到同步测量上限即收敛 (#3716)", () => {
  let height = 160;
  const harness = mountSyncCommitHarness("drift-subpixel", () => {
    height += 1;
    return { offsetHeight: height + 2, clientHeight: height, scrollHeight: height };
  });
  harness.commit(true);
  assert.ok(harness.renders() <= 6, `持续漂移时应在上限内收敛，实际 ${harness.renders()}`);
  assert.equal(harness.style().position, "fixed");
  harness.unmount();
});

test("收敛后外部筛选渲染与窗口 resize 仍能正常重测高度与坐标 (#3716)", () => {
  let filtered = false;
  const harness = mountSyncCommitHarness("reopen-after-oscillate", (style) => {
    if (filtered) {
      return { offsetHeight: 90, clientHeight: 88, scrollHeight: 88 };
    }
    const maxHeight = typeof style.maxHeight === "number" ? style.maxHeight : 0;
    if (style.width === undefined || maxHeight <= 195) {
      return { offsetHeight: 182, clientHeight: 180, scrollHeight: 216 };
    }
    return { offsetHeight: 192, clientHeight: 190, scrollHeight: 190 };
  });
  harness.commit(true);
  assert.equal(harness.style().maxHeight, 218);
  const topBefore = harness.style().top as number;

  // 外部渲染（如筛选后选项变少）必须允许重新测量并收缩高度。
  filtered = true;
  harness.commit(true);
  assert.equal(harness.style().maxHeight, 90);

  // 窗口 resize 触发异步跟随也必须正常更新坐标。
  Object.assign(harness.rect, { top: 240, bottom: 270 });
  harness.send("resize");
  harness.paint(true);
  assert.equal(harness.style().top, topBefore + 40);
  harness.unmount();
});
