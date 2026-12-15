  let codexThreadGoalInstallPending = false;
  let codexThreadGoalInstallAt = 0;
  // 26.1212 的原生设置经共享 AppServerManager RPC 发出。窗口已不持有独立的 stream role。
  // 只检查已初始化的导出，避免把 RPC 代理或大型类定义当成旧版会话 getter。
  let codexThreadGoalRpcModule = null;
  function codexThreadGoalUsesSharedRpc(module) {
    if (!module || typeof module !== "object") return false;
    if (codexThreadGoalRpcModule === module) return true;
    let service = false, setter = false, subscription = false;
    for (const candidate of Object.values(module)) {
      if (typeof candidate !== "function") continue;
      try {
        const own = (name) => Object.getOwnPropertyDescriptor(candidate.prototype || {}, name)?.value;
        if (!subscription && candidate.prototype && typeof own("setThreadGoal") === "function" && typeof own("hasLocalHistorySubscription") === "function"
            && typeof own("assertHistoryAttached") === "function" && !own("getStreamRole")) {
          const set = Function.prototype.toString.call(own("setThreadGoal"));
          const guard = Function.prototype.toString.call(own("assertHistoryAttached"));
          if (set.includes(".assertHistoryAttached(") && set.includes('"thread/goal/set"')
              && guard.includes(".hasLocalHistorySubscription(")) subscription = true;
        }
        if (!service || !setter) {
          const text = Function.prototype.toString.call(candidate);
          if (text.length < 2400 && text.includes(".forHost(")
              && text.includes("AppServerManager RPC is unavailable for hostId:")) service = true;
          if (text.length < 1500 && text.includes("composer.threadGoal.setError")
              && text.includes(".setThreadGoal(") && text.includes("threadSettings:")) setter = true;
        }
      } catch { /* 活绑定可能尚未完成 */ }
      if (service && setter && subscription) {
        codexThreadGoalRpcModule = module;
        return true;
      }
    }
    return false;
  }
  let codexThreadGoalNativeReady = false;
  function installCodexThreadGoalForwarding() {
    const runtime = window.__codexPlusNativeThreadGoal;
    if (codexThreadGoalNativeReady || !runtime || codexThreadGoalInstallPending || Date.now() < codexThreadGoalInstallAt) return;
    const ref = currentSessionRef();
    if (!ref.session_id) return;
    codexThreadGoalInstallPending = true;
    codexThreadGoalInstallAt = Date.now() + 2000;
    void (async () => {
      if (typeof codexRspackRuntime === "function" && await codexRspackRuntime()) {
        const module = await loadOptionalCodexAppModule("app-shared-");
        if (codexThreadGoalUsesSharedRpc(module)) {
          codexThreadGoalNativeReady = true;
          sendCodexPlusDiagnostic("thread_goal_native_rpc_ready", {});
          return;
        }
      }
      await runtime.install(ref.session_id, {
        hostId: ref.host_id || "local",
        loadModule: () => loadOptionalCodexAppModule("app-shared-"),
        enabled: () => codexPlusBackendSettings.enhancementsEnabled !== false,
        forward: request => postJson("/thread-goal/set-in-owner", request),
        report: code => sendCodexPlusDiagnostic("thread_goal_forward_failed", { code }),
      });
    })().catch(() => {}).finally(() => { codexThreadGoalInstallPending = false; });
  }
