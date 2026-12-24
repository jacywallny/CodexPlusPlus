codexPlus.extension((ctx) => {
  function codexPlusCollectAppScopes(fiber, scopes) {
    for (let hook = fiber.memoizedState, index = 0; hook && index < 96; hook = hook.next, index += 1) {
      const state = hook.memoizedState;
      // Codex 26.1201 把 Maitai scope 从 useRef 改成 useMemo 的 [value, deps]。
      const scope = Array.isArray(state) && Array.isArray(state[1]) ? state[0] : state?.current;
      if (scope?.node && typeof scope.get === "function") scopes.add(scope);
    }
  }

  function codexPlusFindAppScopes(scopes, seen, roots) {
    const candidates = document.querySelectorAll("[data-app-action-sidebar-thread-id], [data-codex-composer-root], main, aside");
    for (const node of candidates) {
      const key = Object.getOwnPropertyNames(node).find((name) => name.startsWith("__reactFiber$"));
      let fiber = key ? node[key] : null;
      for (let depth = 0; fiber && depth < 128 && !seen.has(fiber); depth += 1, fiber = fiber.return) {
        seen.add(fiber);
        codexPlusCollectAppScopes(fiber, scopes);
        if (!fiber.return) roots.add(fiber.stateNode?.current || fiber);
      }
    }
  }

  function codexPlusFindRootAppScopes(scopes, seen, roots) {
    const activeRoot = window.__codexRoot?._internalRoot?.current;
    if (activeRoot) roots.add(activeRoot);
    for (const node of [document.getElementById("root"), document.body, document.documentElement]) {
      if (!node) continue;
      const key = Object.getOwnPropertyNames(node).find((name) => /^__react(Container|Fiber)\$/.test(name));
      const fiber = key && node[key];
      if (fiber) roots.add(fiber.stateNode?.current || fiber);
    }
    const stack = Array.from(roots);
    const visited = new Set();
    while (stack.length && visited.size < 4096) {
      const fiber = stack.pop();
      if (visited.has(fiber)) continue;
      visited.add(fiber);
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.tag === 22 && fiber.memoizedState !== null) continue;
      if (fiber.child) stack.push(fiber.child);
      if (!seen.has(fiber)) codexPlusCollectAppScopes(fiber, scopes);
    }
  }


  // 仅复用当前桌面已加载的本地模块，适配新版通知分发。
  async function compactTitleLocalClient() {
    const scopes = new Set(), seen = new Set(), roots = new Set();
    codexPlusFindAppScopes(scopes,seen,roots);
    codexPlusFindRootAppScopes(scopes,seen,roots);
    for (const script of document.scripts) {
      if (!script.src.startsWith("app://-/assets/") || !script.src.endsWith(".js")) continue;
      const src=await (await fetch(script.src)).text();
      if (!/export\s*\{[^}]*__webpack_require__/.test(src)) continue;
      const runtime=(await import(script.src)).__webpack_require__;
      for (const [key, factory] of Object.entries(runtime?.m||{})) {
        if (!runtime.c[key] || !String(factory).includes("AppServerManager RPC is unavailable for hostId:")) continue;
        for (const atom of Object.values(runtime.c[key].exports||{})) {
          if (!atom || !["object","function"].includes(typeof atom)) continue;
          for(const scope of scopes) {
            if (atom.scope != null && scope.scope != null && atom.scope !== scope.scope) continue;
            try {
              const client=scope.get(atom)?.forHost?.("local");
              if (client?.subscribe && client?.sendRequest) return client;
            } catch {}
          }
        }
      }
    }
    throw Error("当前桌面没有可用的本地会话连接");
  }



  const loadedAt = Math.floor(Date.now() / 1000);
  const processing = new Set();
  const finished = new Set();
  ctx.intercept("session/title", async (value, next) => {
    const result = await next(value);
    const title = compactCodexPlusSessionTitle(result?.title, ctx.config.maxLength, result?.firstMessage);
    if (!title || title === result?.title) return result;
    return { ...result, title };
  }, { order: 100 });

  const markFinished = (id) => {
    finished.add(id);
    if (finished.size > 256) finished.delete(finished.values().next().value);
  };

  // 桌面端的 readSession.title 可能仍是首条消息，显式标题以原生列表为准。
  // 历史桥接失联时，只从本机已加载的客户端核对首轮状态。
  let nativeClient;
  let historyUnavailableUntil = 0;
  let nativeClientBackoffUntil = 0;
  const readFirstTurn = async (query, thread) => {
    const now = Date.now();
    if (now >= historyUnavailableUntil && query) {
      let timer;
      try {
        const result = await Promise.race([
          query.readSession(thread.id),
          new Promise((resolve) => { timer = setTimeout(resolve, 3500); }),
        ]);
        if (result?.session && Array.isArray(result.events)) return result;
      } catch {
        // 下面通过原生接口核对。
      } finally {
        clearTimeout(timer);
      }
      historyUnavailableUntil = Date.now() + 60_000;
    }
    if (!nativeClient && Date.now() < nativeClientBackoffUntil) {
      throw new Error("本地会话连接退避中");
    }
    try {
      nativeClient ||= await compactTitleLocalClient();
      const page = await nativeClient.sendRequest("thread/turns/list", {
        threadId: thread.id, limit: 2, sortDirection: "desc", itemsView: "summary",
      }, { timeoutMs: 4500, priority: "background", source: "thread_hydration" });
      const events = page.data.map((turn) => ({ type: "turn/start", data: { turn: turn.id } }));
      const first = page.data[0];
      if (page.nextCursor || page.data.length > 1) events.push({ type: "turn/start" });
      else if (first?.status === "completed") events.push({ type: "turn/complete", data: { turn: first.id } });
      else if (["interrupted", "failed"].includes(first?.status)) events.push({ type: "turn/aborted", data: { turn: first.id } });
      return { session: thread, events };
    } catch (error) {
      nativeClient = null;
      nativeClientBackoffUntil = Date.now() + 60_000;
      throw error;
    }
  };
  const findRecent = async (sessions, id) =>
    (await sessions.list({ limit: 12 }))?.data?.find((row) => row.id === id);
  const shorten = async (threadId, turnId, candidate) => {
    if (ctx.disposed || processing.has(threadId) || finished.has(threadId)) return;
    const query = ctx.get("sessionQuery");
    const sessions = ctx.get("sessions");
    if (!sessions) return;
    processing.add(threadId);
    try {
      const thread = candidate || await findRecent(sessions, threadId);
      if (!thread || thread.createdAt < loadedAt || thread.agentRole || thread.parentThreadId || thread.ephemeral) return;
      const { session, events } = await readFirstTurn(query, thread);
      if (!session) return;
      if (!Number.isFinite(session.createdAt) || session.createdAt < loadedAt || session.archived) {
        markFinished(threadId);
        return;
      }
      const starts = events.filter((event) => event.type === "turn/start");
      const firstId = starts[0]?.data?.turn;
      if (starts.length > 1 || (firstId && turnId && firstId !== turnId)) {
        markFinished(threadId);
        return;
      }
      const end = events.find((event) => event.data?.turn === firstId && (event.type === "turn/complete" || event.type === "turn/aborted"));
      if (!firstId || !end) return;
      if (end.type === "turn/complete") {
        const title = thread.name || session.title || thread.preview || "";
        const firstMessage = events.find((event) => event.type === "user/message")?.data?.text || thread.preview || "";
        const result = await ctx.waterfall("session/title", { sessionId: threadId, title, firstMessage, lastMessage: end.data?.lastMessage || "" });
        if (!ctx.disposed && result?.title && result.title !== title) {
          const latest = await findRecent(sessions, threadId);
          if (!latest) return;
          if (!ctx.disposed && latest.name === thread.name && latest.preview === thread.preview) {
            await sessions.rename(threadId, result.title);
          }
        }
      }
      markFinished(threadId);
    } finally {
      processing.delete(threadId);
    }
  };

  ctx.on("codex/turn/completed", async ({ threadId, turn } = {}) => {
    if (typeof threadId === "string" && threadId && turn?.status === "completed" && turn.id) await shorten(threadId, turn.id);
  });

  // Some background threads never publish to the page's dispatcher. The native
  // list sees those threads even when the history service's recent list omits them.
  let polling = false;
  ctx.setInterval(async () => {
    const sessions = ctx.get("sessions");
    if (!sessions || polling) return;
    polling = true;
    try {
      const result = await sessions.list({ limit: 12 });
      for (const thread of result?.data || []) {
        if (ctx.disposed) break;
        if (thread?.id && thread.createdAt >= loadedAt && thread.preview) {
          await shorten(thread.id, undefined, thread).catch(() => {});
        }
      }
    } catch {
      // A transient app-server disconnect should not stop future checks.
    } finally {
      polling = false;
    }
  }, 6000);
});
