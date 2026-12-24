(() => {
  "use strict";

  const ID = "sidebar-project-visibility";
  const STORAGE_KEY = "hidden-projects-v1";
  const NAV = "[data-sidebar-navigation-root]";
  const ROW = "[data-app-action-sidebar-project-row]";
  const PROJECT_CONTAINER = "[data-sidebar-project-container-id]";
  const MARK = "data-codexpp-project-visibility-hidden";
  const NAV_LINK = "data-codexpp-project-visibility-nav";
  const MODE = new Set(["codex", "chatgpt"]);
  const keyOf = (mode, id) => `${mode}:${id}`;

  function projectEntry(row) {
    if (!row?.matches(ROW) || !row.closest(NAV)) return null;
    const mode = row.getAttribute("data-sidebar-project-mode");
    const id = row.getAttribute("data-app-action-sidebar-project-id")?.trim();
    if (!MODE.has(mode) || !id) return null;

    const container = row.closest(PROJECT_CONTAINER);
    if (!container || !containsOnlyThisProject(container, row)) return null;
    // 在已识别的结构里隐藏列表项，连同展开的聊天一起隐藏，也不留下空白行。
    const archive = container.closest("[data-sidebar-archive-key]");
    const item = archive?.parentElement;
    const target = item?.matches('[role="listitem"]') && item.childElementCount === 1
      && item.firstElementChild === archive && containsOnlyThisProject(item, row) ? item : container;
    const label = row.getAttribute("data-app-action-sidebar-project-label")?.trim() || "未命名项目";
    return { key: keyOf(mode, id), mode, id, label, target };
  }

  function containsOnlyThisProject(container, row) {
    const rows = container.querySelectorAll(ROW);
    return rows.length === 1 && rows[0] === row;
  }

  function action(label, extraClass = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `cpp-project-visibility-action ${extraClass}`.trim();
    button.textContent = label;
    button.setAttribute("data-codex-plus-ext", ID);
    return button;
  }

  window.codexPlus.extension((ctx) => {
    function readState() {
      const value = ctx.storage.get(STORAGE_KEY);
      const entries = new Map();
      if (value?.version !== 1 || !Array.isArray(value.projects)) return entries;
      for (const entry of value.projects) {
        if (!MODE.has(entry?.mode) || typeof entry.id !== "string" || !entry.id.trim()
          || typeof entry.label !== "string") continue;
        entries.set(keyOf(entry.mode, entry.id), {
          mode: entry.mode, id: entry.id, label: entry.label,
        });
      }
      return entries;
    }

    let hidden = readState();
    const panels = new Set();
    const sidebarRows = () => document.querySelectorAll(`${NAV} ${ROW}`);
    let watchedNav = new WeakSet();
    let navObserver;

    function syncSettingsLinks() {
      const page = document.querySelector('.codex-plus-page-overlay[data-codex-plus-page="true"]');
      const content = page?.querySelector(".codex-plus-modal-content");
      const body = content?.querySelector("[data-codex-plus-page-nav-body]");
      const tab = content?.getAttribute("data-codex-plus-active-tab");
      const target = tab === "home" ? "extensions" : tab === "extensions" ? "home" : null;
      const fallback = target && body && !document.querySelector("[data-app-navigation-rail]")
        && content.querySelector(`[data-codex-plus-panel="${target}"]`);
      if (fallback && !watchedNav.has(body)) {
        navObserver?.disconnect();
        watchedNav = new WeakSet([body]);
        navObserver?.observe(content, { attributes: true, attributeFilter: ["data-codex-plus-active-tab"] });
        navObserver?.observe(body, { childList: true });
      } else if (!fallback) {
        navObserver?.disconnect();
        watchedNav = new WeakSet();
      }
      const selector = `[data-codex-plus-page-nav="${target}"]`;
      const nativeLink = fallback && [...body.querySelectorAll(`${selector}, [data-codex-plus-page-link="${target}"]`)]
        .some((button) => !button.hasAttribute(NAV_LINK));

      for (const link of document.querySelectorAll(`[${NAV_LINK}]`)) {
        if (!fallback || nativeLink || link.parentElement !== body || !link.matches(selector)) link.remove();
      }
      if (!fallback || nativeLink || body.querySelector(`[${NAV_LINK}]`)) return;

      // 复用宿主的 tab 事件和原有拓展面板；不另做一份拓展管理页。
      const button = document.createElement("button");
      button.type = "button";
      button.className = "codex-plus-page-nav-item";
      button.setAttribute("data-codex-plus-ext", ID);
      button.setAttribute(NAV_LINK, "");
      button.setAttribute("data-codex-plus-page-nav", target);
      const icon = document.createElement("span");
      icon.className = "codex-plus-page-nav-item-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = target === "extensions"
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m12 5-7 7 7 7m-7-7h14"/></svg>';
      const label = document.createElement("span");
      label.className = "codex-plus-page-nav-item-name";
      label.textContent = target === "extensions" ? "拓展" : "返回 Codex++";
      button.append(icon, label);
      const lastPage = target === "extensions" && [...body.querySelectorAll(":scope > [data-codex-plus-page-link]")].at(-1);
      if (lastPage) lastPage.after(button);
      else body.prepend(button);
    }

    function syncSidebar() {
      const targets = new Set();
      if (hidden.size) {
        for (const row of sidebarRows()) {
          const entry = projectEntry(row);
          if (entry && hidden.has(entry.key)) targets.add(entry.target);
        }
      }
      for (const marked of document.querySelectorAll(`[${MARK}]`)) {
        if (!targets.has(marked)) marked.removeAttribute(MARK);
      }
      for (const target of targets) {
        if (!target.hasAttribute(MARK)) target.setAttribute(MARK, "");
      }
    }

    function refresh() {
      syncSidebar();
      for (const render of panels) render();
    }

    function change(update) {
      // 从最新值开始，避免同一客户端开了多个窗口时覆盖其他窗口刚改的名单。
      const next = readState();
      update(next);
      try {
        ctx.storage.set(STORAGE_KEY, { version: 1, projects: [...next.values()] });
      } catch {
        ctx.toast("无法保存侧栏隐藏设置，请重试。");
        return false;
      }
      hidden = next;
      refresh();
      return true;
    }

    ctx.effect(() => {
      // 宿主切 tab 时会重画自己的导航，且不会触发全局扫描。
      navObserver = new MutationObserver(syncSettingsLinks);
      const style = document.createElement("style");
      style.setAttribute("data-codex-plus-ext", ID);
      style.textContent = `
        [${MARK}] { display: none !important; }
        .cpp-project-visibility-action {
          flex: none; cursor: pointer; padding: 3px 7px; border-radius: 6px;
          font: inherit; color: var(--color-text-secondary, inherit);
        }
        .cpp-project-visibility-action:hover, .cpp-project-visibility-action:focus-visible {
          background: var(--color-token-list-hover-background, color-mix(in srgb, currentColor 10%, transparent));
          color: var(--color-text-primary, inherit);
        }
        .cpp-project-visibility-action:focus-visible { outline: 1px solid currentColor; }
        .cpp-project-visibility-compact {
          padding: 2px 4px; font-size: 11px; line-height: 16px; opacity: 0;
        }
        [data-app-action-sidebar-project-row]:hover .cpp-project-visibility-compact,
        [data-app-action-sidebar-project-row]:focus-within .cpp-project-visibility-compact { opacity: 1; }
        .cpp-project-visibility-list { display: grid; gap: 6px; margin: 12px 0; }
        .cpp-project-visibility-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
        .cpp-project-visibility-item > span { overflow-wrap: anywhere; }
        /* Codex++ 2.9.9+27 在没有图标栏的外壳里也会把设置导航标为悬浮；
           没有图标可悬停时，让原生 Codex++ 设置导航回到页面布局里。 */
        html:not(:has([data-app-navigation-rail]))
          .codex-plus-page-overlay[data-codex-plus-page="true"][data-codex-plus-sidebar="floating"]
          .codex-plus-modal-content > .codex-plus-page-layout > .codex-plus-page-nav {
          position: static !important;
          flex: 0 0 clamp(176px, 20vw, 288px) !important;
          width: clamp(176px, 20vw, 288px) !important;
          opacity: 1 !important;
          visibility: visible !important;
          pointer-events: auto !important;
          transform: none !important;
          box-shadow: none !important;
          border-radius: 0 !important;
          transition: none !important;
        }
      `;
      document.head.append(style);
      return () => {
        navObserver.disconnect();
        for (const marked of document.querySelectorAll(`[${MARK}]`)) marked.removeAttribute(MARK);
        for (const link of document.querySelectorAll(`[${NAV_LINK}]`)) link.remove();
        style.remove();
      };
    });

    ctx.onScan(syncSidebar, { phase: "deferred" });
    ctx.onScan(syncSettingsLinks, { phase: "light" });
    ctx.listen(window, "storage", (event) => {
      if (event.key !== null && !event.key.endsWith(`:${STORAGE_KEY}`)) return;
      hidden = readState();
      refresh();
    });

    ctx.registerSlot({
      slot: "projectRow.suffix",
      render({ container }) {
        if (!projectEntry(container.closest(ROW))) return;
        const hide = action("隐藏", "cpp-project-visibility-compact");
        hide.title = "从侧栏隐藏项目，保留聊天";
        hide.setAttribute("aria-label", hide.title);
        hide.addEventListener("pointerdown", (event) => event.stopPropagation());
        hide.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        });
        hide.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const entry = projectEntry(container.closest(ROW));
          if (!entry) return;
          const { key, mode, id, label } = entry;
          if (change((next) => next.set(key, { mode, id, label }))) {
            ctx.toast(`已隐藏「${label}」。可在「Codex++ → 侧栏项目隐藏」恢复。`);
          }
        });
        container.append(hide);
        return () => hide.remove();
      },
    });

    const restorePanel = {
      render({ container }) {
        const wrapper = document.createElement("div");
        wrapper.setAttribute("data-codex-plus-ext", ID);
        function render() {
          wrapper.replaceChildren();
          const title = document.createElement("strong");
          title.textContent = `已隐藏项目（${hidden.size}）`;
          const note = document.createElement("p");
          note.textContent = hidden.size
            ? "恢复显示后，项目会回到原来的侧栏位置。"
            : "在侧栏项目名旁点「隐藏」，项目和聊天会保留在原处。";
          wrapper.append(title, note);
          if (!hidden.size) return;

          const labels = new Map();
          for (const row of sidebarRows()) {
            const entry = projectEntry(row);
            if (entry && hidden.has(entry.key)) labels.set(entry.key, entry.label);
          }
          const list = document.createElement("ul");
          list.className = "cpp-project-visibility-list";
          for (const [key, entry] of hidden) {
            const item = document.createElement("li");
            item.className = "cpp-project-visibility-item";
            const label = document.createElement("span");
            label.textContent = labels.get(key) || entry.label;
            const restore = action("恢复显示");
            restore.setAttribute("aria-label", `恢复显示「${label.textContent}」`);
            restore.addEventListener("click", () => {
              if (change((next) => next.delete(key))) ctx.toast(`已恢复「${label.textContent}」。`);
            });
            item.append(label, restore);
            list.append(item);
          }
          wrapper.append(list);
        }
        panels.add(render);
        container.append(wrapper);
        render();
        return () => {
          panels.delete(render);
          wrapper.remove();
        };
      },
    };
    ctx.registerSettingsPanel(restorePanel);
    ctx.registerSettingsSection({ title: "侧栏项目隐藏", ...restorePanel });

    syncSidebar();
    syncSettingsLinks();
  });
})();
