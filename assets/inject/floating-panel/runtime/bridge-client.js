
  function bridgeCall(path, payload) {
    if (typeof codexPlusCompanionBridge !== "function" || bridgeGeneration !== window.__codexPlusRuntimeGeneration) {
      return Promise.resolve({ error: "page bridge is not installed", items: [] });
    }
    let timer = 0;
    const timeout = new Promise((resolve) => {
      timer = window.setTimeout(() => resolve({ error: "page bridge timed out", items: [] }), BRIDGE_TIMEOUT_MS);
    });
    const request = Promise.resolve().then(() => codexPlusCompanionBridge(path, payload || {}))
      .catch((error) => ({ error: error?.message || "page bridge failed", items: [] }));
    return Promise.race([request, timeout]).finally(() => window.clearTimeout(timer));
  }
