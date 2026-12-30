(() => {
  // 原生输入预测（实验）：本机自定义 API 对话使用 thread/sample；
  // 本机官方对话可选择独立 API。两者都沿用 Codex 的灰字与 Tab 采纳交互。
  const root = typeof window === "object" ? window : {};
  const id = "[A-Za-z_$][\\w$]*";
  const featureGate = "`4290031608`";
  const handle = "window.__codexPlusNativePredictions";
  const promptVersion = "codex-plus-native-predictions-v1";
  const sampleDeadlineMs = 45_000;
  const independentDeadlineMs = 18_000;
  const providerTtlMs = 5 * 60_000;
  const maxCachedSamples = 32;
  const maxSuggestionLength = 600;
  // 官方身份不归本功能管：它们走原生控制器或保持原样。
  const officialProviders = new Set(["openai", "amazon-bedrock", "amazonbedrock"]);

  // 状态挂在 window 上：设置心跳会重新执行本脚本，进行中的采样和去重缓存不能丢。
  const state = root.__codexPlusNativePredictionsState && typeof root.__codexPlusNativePredictionsState === "object"
    ? root.__codexPlusNativePredictionsState
    : {
      settings: null,
      officialGate: false,
      preference: null,
      marks: {},
      unsupported: false,
      samples: new Map(),
      providers: new Map(),
      pending: new Map(),
      diagnostics: [],
      listening: false,
      sequence: 0,
    };
  root.__codexPlusNativePredictionsState = state;

  const runtime = {
    update(settings) {
      const previousRelayId = state.settings?.nativePredictionsIndependentRelayId || "";
      const previous = state.settings;
      state.settings = settings && typeof settings === "object" ? {
        enhancementsEnabled: settings.enhancementsEnabled === true,
        codexAppNativePredictions: settings.codexAppNativePredictions === true,
        codexAppPredictionCache: settings.codexAppPredictionCache === true,
        nativePredictionCacheScope: settings.nativePredictionCacheScope || null,
        nativePredictionsLocalApiConfigured: settings.nativePredictionsLocalApiConfigured === true,
        nativePredictionsIndependentRelayId: typeof settings.nativePredictionsIndependentRelayId === "string"
          ? settings.nativePredictionsIndependentRelayId : "",
        nativePredictionsProvider: customProvider(settings.nativePredictionsProvider) ? settings.nativePredictionsProvider : null,
      } : null;
      const status = runtime.status();
      if (previousRelayId !== status.independentRelayId) {
        for (const [key, entry] of state.samples) {
          if (!entry.independent) continue;
          cancelEntry(entry, "relay-changed");
          state.samples.delete(key);
        }
      }
      const changed = previous?.nativePredictionsProvider !== state.settings?.nativePredictionsProvider
        || previous?.nativePredictionCacheScope !== state.settings?.nativePredictionCacheScope;
      if (!status.enabled || (!status.localApiConfigured && !status.independentRelayId) || changed) {
        cancelAll(changed ? "provider-changed" : "disabled");
        state.samples.clear();
        state.providers.clear();
        state.detachComposer?.();
      }
      return status;
    },
    status() {
      const settings = state.settings;
      const enhancementsEnabled = settings?.enhancementsEnabled === true;
      const optedIn = settings?.codexAppNativePredictions === true;
      return {
        enabled: enhancementsEnabled && optedIn,
        enhancementsEnabled,
        optedIn,
        localApiConfigured: settings?.nativePredictionsLocalApiConfigured === true,
        independentRelayId: settings?.nativePredictionsIndependentRelayId || "",
        unsupported: state.unsupported === true,
      };
    },
    // 只有后端确认本机自定义 API 或独立预测档案时才放宽门控。
    relax(hostId) {
      const status = runtime.status();
      return hostId === "local" && status.enabled
        && (!!status.independentRelayId || (status.localApiConfigured && !status.unsupported));
    },
  };

  function diagnostic(event, detail = {}) {
    // 只记录事件与原因，不记录对话内容、预测文本或请求参数。
    const entry = { event, ...detail, at: Date.now() };
    state.diagnostics.push(entry);
    if (state.diagnostics.length > 50) state.diagnostics.splice(0, state.diagnostics.length - 50);
    try {
      const bridge = typeof codexPlusCompanionBridge === "function" ? codexPlusCompanionBridge : null;
      if (typeof bridge === "function") {
        Promise.resolve(bridge("/diagnostics/log", { event: `native_predictions.${event}`, detail })).catch(() => {});
      }
    } catch { /* 诊断失败不影响预测。 */ }
  }

  // ---------- 模块改写 ----------

  function iife(name, body, argument) {
    // 参数名带前缀，避免与压缩后的外层绑定重名；外层表达式只求值一次。
    return `((${name})=>${body})(${argument})`;
  }

  function gateText(gate, host, kind) {
    return `(${iife("__codexPlusGate", `${handle}?.gate?.(__codexPlusGate,${host},\`${kind}\`)??__codexPlusGate`, gate)})`;
  }

  // 每个目标块只认一处完整结构；任何一项缺失、重复或绑定冲突都整体放弃该块。
  const structures = {
    "app-initial": [
      {
        kind: "availability",
        pattern: [
          `${id}=${id}\\(${id},\\(\\{get:(?<get>${id})\\}\\)=>`,
          `(?<gate>\\k<get>\\(${id},${featureGate}\\))&&`,
          `(?<preference>${id}\\(\\k<get>,${id}\\(\\)\\.enabled\\))&&`,
          `${id}\\.cumberbatch!=null\\)`,
        ].join(""),
        edits: [
          { group: "gate", text: (g) => gateText(g.gate, "`local`", "availability") },
          {
            group: "preference",
            text: (g) => `(${iife("__codexPlusPreference", `(${handle}?.observePreference?.(__codexPlusPreference),__codexPlusPreference)`, g.preference)})`,
          },
        ],
      },
    ],
    "composer-content": [
      {
        kind: "catch-up",
        pattern: [
          `(?<service>${id})=${id}\\.cumberbatch,${id};`,
          `[\\s\\S]{0,160}?\\[\`cumberbatch\`,${id}\\]`,
          `[\\s\\S]{0,240}?\\{let\\{signal:(?<signal>${id})\\}=${id},(?<target>${id})=\\{\\.\\.\\.${id},generationTrigger:\`catch_up\`\\};`,
          `[\\s\\S]{0,320}?let (?<callback>${id})=new ${id}\\(${id}=>\\{${id}\\(\\{scope:${id},target:\\k<target>,ineligibility:${id}\\}\\)\\}\\);`,
          `return ${id}\\(${id}\\((?<call>\\k<service>\\.requestUserMessagePrediction\\(\\k<target>,\\k<callback>\\))\\),\\k<signal>\\)`,
        ].join(""),
        distinct: ["service", "signal", "target", "callback"],
        edits: [
          {
            group: "call",
            text: (g) => `(${handle}?.request?.(${g.service},${g.target},${g.callback},${g.signal},null)??${g.call})`,
          },
        ],
      },
    ],
    "initialize-app-host-services": [
      {
        kind: "live",
        pattern: [
          `async function ${id}\\((?<scope>${id}),(?<client>${id}),(?<event>${id}),(?<current>${id})\\)\\{`,
          `let (?<service>${id})=${id}\\?\\.cumberbatch;`,
          `if\\(\\k<service>!=null&&!${id}\\(\\k<event>\\.hostId\\)&&\\k<current>\\(\\)&&(?<gate>(?<check>${id})\\(\\k<scope>,${featureGate}\\))\\)try\\{`,
          `[\\s\\S]{0,200}?getCachedConversationMetadata\\(\\k<event>\\.conversationId\\)[\\s\\S]{0,12}?`,
          `if\\(!\\k<current>\\(\\)\\|\\|!(?<recheck>\\k<check>\\(\\k<scope>,${featureGate}\\))\\|\\|`,
          `[\\s\\S]{0,500}?let (?<target>${id})=\\{hostId:\\k<event>\\.hostId,threadId:\\k<event>\\.conversationId,latestTurnId:\\k<event>\\.turnId,generationTrigger:\`live\`\\},(?<callback>${id})=`,
          `[\\s\\S]{0,240}?(?<call>\\k<service>\\.requestUserMessagePrediction\\(\\k<target>,\\k<callback>\\))`,
        ].join(""),
        distinct: ["scope", "client", "event", "current", "service", "check", "target", "callback"],
        edits: [
          { group: "gate", text: (g) => gateText(g.gate, `${g.event}.hostId`, "live") },
          { group: "recheck", text: (g) => gateText(g.recheck, `${g.event}.hostId`, "live") },
          {
            group: "call",
            text: (g) => `(${handle}?.request?.(${g.service},${g.target},${g.callback},null,${g.current},${g.client})??${g.call})`,
          },
        ],
      },
    ],
    "general-settings": [
      {
        kind: "settings-row",
        pattern: [
          `(?<flag>${id})=(?<gate>${id}\\(${featureGate}\\)),(?<service>${id})=${id}\\.cumberbatch,`,
          `[\\s\\S]{0,240}?\\[\`cumberbatch-availability\`,`,
          `[\\s\\S]{0,360}?\\k<flag>&&\\k<service>!=null\\?async ${id}=>\\k<service>!=null&&(?<remote>\\k<service>\\.isEnabledByRemoteConfig\\(\\)):`,
          `[\\s\\S]{0,600}?if\\(!\\k<flag>\\|\\|`,
          `[\\s\\S]{0,900}?\`settings\\.general\\.messagePredictions\\.label\``,
          `[\\s\\S]{0,1600}?onChange:(?<value>${id})=>\\{${id}\\(${id},${id},\\k<value>\\),${id}\\(\\{scope:${id},globallyEnabled:\\k<value>\\}\\)(?<notify>)\\}`,
        ].join(""),
        distinct: ["flag", "service", "value"],
        edits: [
          { group: "gate", text: (g) => gateText(g.gate, "`local`", "settings") },
          { group: "remote", text: (g) => `(${handle}?.remoteConfig?.(${g.service})??${g.remote})` },
          { group: "notify", text: (g) => `,${handle}?.observePreference?.(${g.value})` },
        ],
      },
    ],
  };

  const targets = [
    { name: "app-initial", prefix: "app-initial-", unique: true },
    { name: "composer-content", prefix: "composer-content-", via: ["app-initial-"] },
    { name: "initialize-app-host-services", prefix: "initialize-app-host-services-", via: ["app-main-"] },
    { name: "general-settings", prefix: "general-settings-", via: ["app-main-", "settings-lazy-routes-"] },
  ];

  // Rspack uses numeric chunks and wraps imports in module factory calls.
  // 26.1212 部分模块改用直接调用。保留方法与事件的完整结构检查。
  const rspackCall = `(?:\\(0,${id}\\.${id}\\)|${id}\\.${id})`;
  const rspackFlag = `"4290031608"`;
  // 压缩器会对调等式两边，后续版本也可能排除更多回合状态。只识别当前事件的比较，原样保留所有限制。
  const literalStatus = '"[a-zA-Z][a-zA-Z_]{0,40}"';
  const turnStatusGuard = `(?:${literalStatus}===\\k<event>\\.status|\\k<event>\\.status===${literalStatus})\\|\\|`;
  const relax = (host) => `${handle}?.runtime?.relax?.(${host})===true`;
  const rspackStructures = {
    "app-initial": [{
      kind: "availability",
      pattern: [
        `\\(\\{get:(?<get>${id})\\}\\)=>(?<gate>\\k<get>\\(${id}\\.${id},${rspackFlag}\\))&&`,
        `(?<preference>${rspackCall}\\(\\k<get>,${rspackCall}\\(\\)\\.enabled\\))&&`,
        `(?<service>null!=${id}\\.appServices\\.cumberbatch)`,
      ].join(""),
      edits: [
        { group: "gate", text: (g) => gateText(g.gate, `"local"`, "availability") },
        { group: "preference", text: (g) => `(${iife("__codexPlusPreference", `(${handle}?.observePreference?.(__codexPlusPreference),__codexPlusPreference)`, g.preference)})` },
        { group: "service", text: (g) => `(${g.service}||${relax(`"local"`)})` },
      ],
    }],
    "composer-content": [{
      kind: "catch-up",
      pattern: [
        `(?<service>${id})=${id}\\.appServices\\.cumberbatch,[^]{0,320}?`,
        `queryFn:null==(?<source>${id})\\|\\|(?<missing>null==\\k<service>)\\?${id}\\.${id}:async\\(\\{signal:(?<signal>${id})\\}\\)=>`,
        `[^]{0,720}?let (?<target>${id})=\\{\\.\\.\\.\\k<source>,generationTrigger:"catch_up"\\},(?<callback>${id})=`,
        `[^]{0,500}?(?<call>\\k<service>\\.requestUserMessagePrediction\\(\\k<target>,\\k<callback>\\))`,
      ].join(""),
      distinct: ["service", "source", "signal", "target", "callback"],
      edits: [
        { group: "missing", text: (g) => `(${g.missing}&&!(${relax(`${g.source}.hostId`)}))` },
        { group: "call", text: (g) => `(${handle}?.request?.(${g.service},${g.target},${g.callback},${g.signal},null)??${g.call})` },
      ],
    }],
    "initialize-app-host-services": [{
      kind: "live",
      pattern: [
        `async function\\((?<scope>${id}),(?<client>${id}),(?<event>${id}),(?<current>${id})\\)\\{`,
        `let (?<service>${id})=${id}\\.appServices\\?\\.cumberbatch;`,
        `if\\(!\\((?<missing>null==\\k<service>)\\|\\|(?:${turnStatusGuard}){0,4}null!=\\k<event>\\.automationKind\\|\\|(?:${turnStatusGuard}){0,4}${rspackCall}\\(\\k<event>\\.hostId\\)\\)`,
        `&&\\k<current>\\(\\)&&(?<gate>(?<check>${rspackCall})\\(\\k<scope>,${rspackFlag}\\))\\)try\\{`,
        `[^]{0,360}?getCachedConversationMetadata\\(\\k<event>\\.conversationId\\)[^]{0,40}?`,
        `if\\(!\\k<current>\\(\\)\\|\\|!(?<recheck>\\k<check>\\(\\k<scope>,${rspackFlag}\\))\\|\\|`,
        `[^]{0,550}?let (?<base>${id})=\\{hostId:\\k<event>\\.hostId,threadId:\\k<event>\\.conversationId,latestTurnId:\\k<event>\\.turnId\\},`,
        `[^]{0,220}?(?<target>${id})=\\{\\.\\.\\.\\k<base>,generationTrigger:"live"\\},(?<callback>${id})=`,
        `[^]{0,450}?(?<call>\\k<service>\\.requestUserMessagePrediction\\(\\k<target>,\\k<callback>\\))`,
      ].join(""),
      distinct: ["scope", "client", "event", "current", "service", "base", "target", "callback"],
      edits: [
        { group: "missing", text: (g) => `(${g.missing}&&!(${relax(`${g.event}.hostId`)}))` },
        { group: "gate", text: (g) => gateText(g.gate, `${g.event}.hostId`, "live") },
        { group: "recheck", text: (g) => gateText(g.recheck, `${g.event}.hostId`, "live") },
        { group: "call", text: (g) => `(${handle}?.request?.(${g.service},${g.target},${g.callback},null,${g.current},${g.client})??${g.call})` },
      ],
    }],
    // 26.1209 将设置项拆为可被多个分块注册的同一目录模块，以及唯一的面板开关。
    "settings-catalog": [{
      kind: "settings-catalog",
      pattern: [
        `(?:^|[,{])(?<catalogId>${id})\\(${id},${id},${id}\\)\\{[^{}]{0,80}?\\.d\\(${id},\\{${id}:\\(\\)=>${id}\\}\\);`,
        `[^]{0,420}?"settings\\.general\\.messagePredictions\\.label"[^]{0,1200}?`,
        `(?<row>${id})=\\{section:"general-settings",id:"general-show-predictions",[^]{0,620}?`,
        `queryKey:\\["cumberbatch-availability",${id},${id}\\],queryFn:async\\(\\{signal:${id}\\}\\)=>\\{(?<remoteStart>)`,
        `(?:var ${id};)?return null!=(?<service>${id}\\.appServices\\.cumberbatch)\\?\\k<service>\\.isEnabledByRemoteConfig\\(\\):`,
        `[^]{0,900}?\\((?<mode>${id}),\\{get:(?<get>${id})\\}\\)=>\\{if\\(!`,
        `(?<gate>\\k<get>\\("search"===\\k<mode>\\?${id}\\.${id}:${id}\\.${id},${rspackFlag}\\))\\)return null;`,
        `let\\{data:(?<data>${id}),isError:(?<error>${id})\\}=\\k<get>\\(${id}\\);return!0!==\\k<data>\\|\\|\\k<error>\\?null:\\k<row>\\}`,
      ].join(""),
      distinct: ["row", "mode", "get", "data", "error"],
      edits: [
        { group: "gate", text: (g) => gateText(g.gate, `"local"`, "settings") },
        { group: "remoteStart", text: () => `if(${relax(`"local"`)})return true;` },
      ],
    }],
    "settings-toggle": [{
      kind: "settings-toggle",
      pattern: [
        `(?<catalog>${id})=${id}\\("(?<catalogId>${id})"\\);function ${id}\\(\\)\\{[^]{0,350}?`,
        `let (?<pref>${id})=${id}\\.enabled,(?<checked>${id})=${rspackCall}\\(\\k<pref>\\),${id}=${rspackCall}\\(\\k<catalog>\\.${id},"panel"\\);`,
        `[^]{0,240}?checked:\\k<checked>,onChange:(?<value>${id})=>\\{${rspackCall}\\((?<scope>${id}),\\k<pref>,\\k<value>\\),`,
        `${rspackCall}\\(\\{scope:\\k<scope>,globallyEnabled:\\k<value>\\}\\)(?<notify>)\\}`,
      ].join(""),
      distinct: ["catalog", "pref", "checked", "scope", "value"],
      edits: [{ group: "notify", text: (g) => `,${handle}?.observePreference?.(${g.value})` }],
    }],
    "general-settings": [{
      kind: "settings-row",
      pattern: [
        `(?<flag>${id})=(?<gate>${rspackCall}\\(${rspackFlag}\\)),(?<service>${id})=${id}\\.appServices\\.cumberbatch,`,
        `[^]{0,460}?"cumberbatch-availability"[^]{0,420}?\\k<flag>\\?async ${id}=>\\{`,
        `let\\{signal:${id}\\}=${id};(?<remoteStart>)if\\(null!=\\k<service>\\)return \\k<service>\\.isEnabledByRemoteConfig\\(\\);`,
        `[^]{0,1800}?"settings\\.general\\.messagePredictions\\.label"`,
        `[^]{0,1300}?onChange:(?<value>${id})=>\\{${rspackCall}\\(${id},${id},\\k<value>\\),${rspackCall}\\(\\{scope:${id},globallyEnabled:\\k<value>\\}\\)(?<notify>)\\}`,
      ].join(""),
      distinct: ["flag", "service", "value"],
      edits: [
        { group: "gate", text: (g) => gateText(g.gate, `"local"`, "settings") },
        { group: "remoteStart", text: () => `if(${relax(`"local"`)})return true;` },
        { group: "notify", text: (g) => `,${handle}?.observePreference?.(${g.value})` },
      ],
    }],
  };

  function plan(source, url, target, format) {
    const diagnostics = { url, target, reason: "ready", matched: 0, matches: {} };
    const failed = (reason) => ({ ok: false, replacements: [], diagnostics: { ...diagnostics, reason } });
    const definitions = (format === "rspack" ? rspackStructures : structures)[target];
    if (!definitions) return failed("unknown-target");
    if (typeof source !== "string" || !source || typeof url !== "string" || !url.trim()) return failed("invalid-input");
    const replacements = [];
    for (const definition of definitions) {
      const matches = [...source.matchAll(new RegExp(definition.pattern, "gd"))];
      diagnostics.matches[definition.kind] = matches.length;
      if (matches.length === 0) continue;
      diagnostics.matched++;
      if (matches.length > 1) return failed("ambiguous-structure");
      const [match] = matches;
      if (match.groups.catalogId) diagnostics.catalogId = match.groups.catalogId;
      const names = (definition.distinct ?? []).map((name) => match.groups[name]);
      if (new Set(names).size !== names.length) return failed("shadowed-bindings");
      for (const edit of definition.edits) {
        const [start, end] = match.indices.groups[edit.group] ?? [];
        if (!Number.isInteger(start) || !Number.isInteger(end)) return failed("unsupported-shape");
        const text = edit.text(match.groups);
        if (/[\r\n]/.test(text) || /[\r\n]/.test(source.slice(start, end))) return failed("unsupported-shape");
        replacements.push({ kind: `${definition.kind}:${edit.group}`, start, end, text });
      }
    }
    if (diagnostics.matched !== definitions.length) return failed(diagnostics.matched === 0 ? "incomplete-structure" : "partial-structure");
    replacements.sort((left, right) => left.start - right.start || left.end - right.end);
    if (replacements.some((item, index) => index > 0 && item.start < replacements[index - 1].end)) return failed("overlapping-structure");
    return { ok: true, replacements, diagnostics };
  }

  function transform(source, url, target, format) {
    const result = plan(source, url, target, format);
    let patchedSource = source;
    if (result.ok) {
      for (const replacement of [...result.replacements].reverse()) {
        patchedSource = patchedSource.slice(0, replacement.start) + replacement.text + patchedSource.slice(replacement.end);
      }
    }
    return { ...result, patchedSource };
  }

  async function prepareRspackAssets(urls, fetchText) {
    const failed = (reason) => ({ ok: false, reason, modules: [] });
    if (!Array.isArray(urls) || urls.length === 0 || urls.length > 24
      || new Set(urls).size !== urls.length
      || urls.some((url) => !/^app:\/\/-\/assets\/async\/\d+\.[a-f\d]+\.js$/.test(url))) {
      return failed("rspack-prediction-assets-unavailable");
    }
    const sources = await Promise.all(urls.map(async (url) => {
      try { return { url, source: await fetchText(url) }; } catch { return { url, source: null }; }
    }));
    if (sources.some(({ source }) => typeof source !== "string")) return failed("rspack-prediction-asset-unreadable");
    const byUrl = new Map();
    const catalogs = sources.filter(({ source }) => source.includes('"general-show-predictions"'));
    const names = targets.flatMap(({ name }) => name === "general-settings" && catalogs.length
      ? ["settings-catalog", "settings-toggle"] : [name]);
    let catalogId;
    for (const name of names) {
      const isCatalog = name === "settings-catalog";
      const candidates = isCatalog ? catalogs : name === "settings-toggle"
        ? sources.filter(({ source }) => source.includes("globallyEnabled:")) : sources;
      const matches = candidates.map(({ url, source }) => ({
        url, source, plan: plan(source, url, name, "rspack"),
      })).filter(({ plan }) => plan.diagnostics.matched > 0);
      if (matches.length !== (isCatalog ? catalogs.length : 1) || matches.some(item => !item.plan.ok)) {
        return failed(`rspack-prediction-${name}-unmatched`);
      }
      for (const { url, source, plan: match } of matches) {
        if (isCatalog || name === "settings-toggle") {
          catalogId ??= match.diagnostics.catalogId;
          if (catalogId !== match.diagnostics.catalogId) return failed("rspack-prediction-settings-conflict");
        }
        const entry = byUrl.get(url) ?? { url, source, edits: [] };
        entry.edits.push(...match.replacements);
        byUrl.set(url, entry);
      }
    }
    const modules = [];
    for (const { url, source, edits } of byUrl.values()) {
      edits.sort((a, b) => b.start - a.start);
      let patchedSource = source;
      for (const [index, edit] of edits.entries()) {
        if (index > 0 && edit.end > edits[index - 1].start) return failed("rspack-prediction-overlapping-edits");
        patchedSource = patchedSource.slice(0, edit.start) + edit.text + patchedSource.slice(edit.end);
      }
      modules.push({ url, patchedSource });
    }
    return { ok: true, modules };
  }

  const rewriter = {
    id: "predictions",
    targets,
    enabled: () => runtime.status().enabled,
    plan,
  };

  // ---------- 原生预测路径的运行时 ----------

  // 统一返回布尔值：原生门控已通过时原样保留；否则只为本机自定义 API 放宽。
  function gate(official, hostId, kind) {
    const value = official === true;
    state.officialGate = value;
    if (typeof kind === "string") state.marks[kind] = true;
    if (value) return true;
    // 后台完成的回合只在可用性门控也已打补丁时采样，避免预测生成了却无处显示。
    if (kind === "live" && state.marks.availability !== true) return false;
    return runtime.relax(hostId);
  }

  function observePreference(value) {
    if (typeof value === "boolean") {
      const wasEnabled = state.preference === true;
      state.preference = value;
      if (wasEnabled && !value) {
        for (const entry of state.samples.values()) {
          if (entry.independent) cancelEntry(entry, "preference");
        }
      }
    }
    return value;
  }

  // 设置页的可见性：官方 remote config 只对 ChatGPT 登录有效，自定义 API 由本功能声明可用。
  function remoteConfig(service) {
    if (!runtime.relax("local")) return undefined;
    void service;
    return Promise.resolve(true);
  }

  function customProvider(provider) {
    return typeof provider === "string" && provider.trim() !== "" && !officialProviders.has(provider.trim().toLowerCase());
  }

  function bridge() {
    const value = root.electronBridge;
    return value && typeof value.sendMessageFromView === "function" ? value : null;
  }

  function nextId(kind) {
    state.sequence += 1;
    const random = typeof root.crypto?.randomUUID === "function"
      ? root.crypto.randomUUID()
      : `${Date.now().toString(36)}-${state.sequence}-${Math.random().toString(36).slice(2)}`;
    // thread/sample: 前缀与原生内部请求一致：被放弃后主进程收到的迟到回包会被静默丢弃。
    return `${kind}:codex-plus-${random}`;
  }

  function send(message) {
    const target = bridge();
    if (!target) return false;
    try {
      Promise.resolve(target.sendMessageFromView(message)).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  function ensureListener() {
    if (state.listening || typeof root.addEventListener !== "function") return;
    state.listening = true;
    root.addEventListener("message", (event) => {
      const data = event?.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "mcp-response" && (data.hostId ?? "local") === "local") {
        const key = String(data.message?.id ?? "");
        const pending = state.pending.get(key);
        if (!pending) return;
        state.pending.delete(key);
        pending(data.message);
        return;
      }
      if (data.type === "mcp-notification" && (data.hostId ?? "local") === "local" && data.method === "turn/started") {
        const threadId = data.params?.threadId;
        if (typeof threadId !== "string") return;
        // 源对话开了新回合：采样已不可能对应最新回合，立即取消。
        for (const entry of [...state.samples.values()]) {
          if (entry.threadId === threadId && !entry.done) cancelEntry(entry, "source-turn-started");
        }
      }
    });
  }

  function request(method, params, { timeoutMs = 10_000 } = {}) {
    ensureListener();
    const requestId = nextId(method);
    return new Promise((resolve) => {
      let timer = null;
      const finish = (message) => {
        if (timer != null) root.clearTimeout?.(timer);
        state.pending.delete(requestId);
        resolve(message ?? null);
      };
      state.pending.set(requestId, finish);
      if (!send({ type: "mcp-request", hostId: "local", request: { id: requestId, method, params }, coalesce: false })) {
        finish(null);
        return;
      }
      timer = root.setTimeout?.(() => finish(null), timeoutMs) ?? null;
    });
  }

  async function threadProvider(threadId) {
    if (typeof threadId !== "string" || !threadId) return null;
    const cached = state.providers.get(threadId);
    if (!state.settings?.nativePredictionsProvider && cached && Date.now() - cached.at < providerTtlMs) return cached.value;
    const message = await request("thread/read", { threadId, includeTurns: false });
    const thread = message?.result?.thread;
    if (!thread || typeof thread !== "object") return null;
    const value = {
      provider: typeof thread.modelProvider === "string" ? thread.modelProvider : null,
      model: typeof thread.model === "string" && thread.model ? thread.model : null,
    };
    state.providers.set(threadId, { at: Date.now(), value });
    if (state.providers.size > 64) state.providers.delete(state.providers.keys().next().value);
    return value;
  }

  const responseSchema = JSON.stringify({
    type: "object",
    properties: { suggestion: { type: ["string", "null"] } },
    required: ["suggestion"],
    additionalProperties: false,
  });

  // 自行编写的提示词：只要求模型给出用户下一句可能输入的话，不调用工具、不回答问题。
  const prompt = [
    "Predict the next message the user is most likely to type into the composer of this conversation.",
    "Base it on the whole conversation, especially the assistant's latest reply.",
    "Write it in the user's own voice and in the same language the user has been using.",
    "Keep it to one short, concrete sentence the user could send as-is.",
    "Do not answer, explain, greet, or speak as the assistant; do not repeat the assistant's text; do not call tools.",
    "If there is no confident prediction, use null.",
    "",
    `Return only JSON matching this schema: ${responseSchema}`,
  ].join("\n");

  function parseSuggestion(text) {
    if (typeof text !== "string") return { ok: false };
    let body = text.trim();
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body);
    if (fenced) body = fenced[1];
    let value;
    try {
      value = JSON.parse(body);
    } catch {
      const start = body.indexOf("{");
      const end = body.lastIndexOf("}");
      if (start < 0 || end <= start) return { ok: false };
      try { value = JSON.parse(body.slice(start, end + 1)); } catch { return { ok: false }; }
    }
    if (!value || typeof value !== "object" || !("suggestion" in value)) return { ok: false };
    if (value.suggestion == null) return { ok: true, suggestion: null };
    if (typeof value.suggestion !== "string") return { ok: false };
    const suggestion = value.suggestion.trim();
    if (!suggestion) return { ok: true, suggestion: null };
    return { ok: true, suggestion: suggestion.length > maxSuggestionLength ? suggestion.slice(0, maxSuggestionLength).trimEnd() : suggestion };
  }

  function numberOrUndefined(value) {
    const number = typeof value === "string" ? Number(value) : value;
    return Number.isFinite(number) ? number : undefined;
  }

  function unsupportedError(error) {
    const text = String(error?.message ?? "");
    return error?.code === -32601 || /method not found|unknown variant|unknown method/i.test(text);
  }

  function settle(entry, value) {
    if (entry.done) return;
    entry.done = true;
    if (entry.timer != null) root.clearTimeout?.(entry.timer);
    entry.timer = null;
    entry.hostRequest?.unsubscribe?.();
    entry.hostRequest = null;
    state.pending.delete(entry.requestId);
    entry.resolve(value);
  }

  async function sendHostSample(entry, params) {
    const { hostRequest: host, requestId } = entry;
    const options = { timeoutMs: sampleDeadlineMs, coalesce: false };
    if (typeof host.client.addRequestLifecycleListener === "function") {
      // clientUserMessageId 只标识本次派发。取消必须用 started 事件里的实际 RPC ID。
      options.clientUserMessageId = requestId;
      host.unsubscribe = host.client.addRequestLifecycleListener(event => {
        if (event.hostId !== "local" || event.method !== "thread/sample" || event.clientUserMessageId !== requestId) return;
        if (event.type === "started") host.id ??= event.id;
        if (event.type === "timed-out" && host.id != null && event.id === host.id) cancelEntry(entry, "deadline");
      });
    } else {
      // 直接传入的本地客户端可能只接受选项中的信号。
      options.signal = host.controller.signal;
    }
    return host.client.sendRequest("thread/sample", {
      ...params, threadSource: "composer_predictions", interruptOnCancel: true,
    }, options, host.controller.signal);
  }

  async function cancelHostSample(host, reason) {
    // 第四个参数的信号负责撤出原生队列。已派发的采样还要用客户端报告的 ID 停止生成。
    host.controller?.abort();
    if (host.id == null) return;
    try {
      await host.client.sendRequest("thread/sample/cancel", { requestId: host.id }, { timeoutMs: 10_000 });
      diagnostic("sample_cancel_acknowledged", { reason });
    } catch {
      diagnostic("sample_cancel_failed", { reason });
    }
  }

  function cancelEntry(entry, reason) {
    if (entry.done) return;
    // 先结束本地请求（迟到回包从此被丢弃），再清理主进程里仍在排队的请求，
    // 最后用原始请求 ID 调用 thread/sample/cancel 停掉已经开始的采样。
    const host = entry.hostRequest;
    settle(entry, null);
    if (reason !== "deadline" && state.samples.get(entry.key) === entry) state.samples.delete(entry.key);
    if (entry.independent) {
      // 后端请求有短超时；丢弃过时的结果，不发送 thread/sample/cancel。
      diagnostic("independent_prediction_discarded", { reason });
      return;
    }
    if (host) {
      void cancelHostSample(host, reason);
      diagnostic(reason === "deadline" ? "sample_timed_out" : "sample_canceled", { reason });
      return;
    }
    send({ type: "mcp-request-abandon", hostId: "local", requestId: entry.requestId });
    const cancelId = nextId("thread/sample/cancel");
    let timer = null;
    state.pending.set(cancelId, (message) => {
      if (timer != null) root.clearTimeout?.(timer);
      diagnostic("sample_cancel_acknowledged", { reason, error: message?.error?.code ?? null });
    });
    timer = root.setTimeout?.(() => state.pending.delete(cancelId), 10_000) ?? null;
    send({
      type: "mcp-request",
      hostId: "local",
      request: { id: cancelId, method: "thread/sample/cancel", params: { requestId: entry.requestId } },
      coalesce: false,
    });
    // 超时结果保留在缓存里，避免同一回合反复消耗额度；其它取消原因允许之后重新请求。
    diagnostic("sample_canceled", { reason });
  }

  function cancelAll(reason) {
    for (const entry of [...(state.samples?.values?.() ?? [])]) {
      if (!entry.done) cancelEntry(entry, reason);
    }
  }

  function sampleEntry(target, requestId, independent = false, details = null) {
    const entry = {
      key: sampleKey(target),
      threadId: target.threadId,
      turnId: target.latestTurnId,
      hostRequest: details?.client ? { client: details.client, controller: new AbortController() } : null,
      requestId,
      independent,
      done: false,
      waiters: 0,
      timer: null,
      resolve: null,
      promise: null,
    };
    entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
    return entry;
  }

  function startSample(target, details) {
    if (!details?.client) ensureListener();
    const requestId = nextId("thread/sample");
    const entry = sampleEntry(target, requestId, false, details);
    const requestedAt = new Date().toISOString();
    const started = Date.now();
    const finish = (message) => {
      if (entry.done) return;
      if (message?.error) {
        if (unsupportedError(message.error)) {
          state.unsupported = true;
          diagnostic("sample_unsupported", { code: message.error.code ?? null });
        } else {
          diagnostic("sample_failed", { code: message.error.code ?? null });
        }
        settle(entry, null);
        return;
      }
      const result = message?.result;
      if ((result?.sourceTurnId && result.sourceTurnId !== target.latestTurnId) ||
          (result?.sourceThreadId && result.sourceThreadId !== target.threadId)) {
        diagnostic("sample_stale");
        settle(entry, null);
        return;
      }
      const parsed = parseSuggestion(result?.text);
      if (!parsed.ok || (entry.hostRequest && parsed.suggestion &&
          (/^[\/@!]/.test(parsed.suggestion) || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(parsed.suggestion)))) {
        diagnostic("sample_unparsable", {});
        settle(entry, null);
        return;
      }
      settle(entry, {
        ...predictionResult(target, entry, parsed.suggestion, details?.model, requestedAt, started),
        responseId: typeof result.responseId === "string" && result.responseId ? result.responseId : requestId,
        inputTokens: numberOrUndefined(result.inputTokens),
        cachedInputTokens: numberOrUndefined(result.cachedInputTokens),
      });
      diagnostic("sample_completed", { suggested: parsed.suggestion != null, durationMs: Date.now() - started });
    };
    // 采样继承已加载源对话的模型、供应商和推理强度；不传 effort，不创建任何临时对话或回合。
    const params = {
      threadId: target.threadId,
      expectedTurnId: target.latestTurnId,
      prompt,
      turnTrigger: "composer_predictions",
      disableMcp: true,
    };
    if (entry.hostRequest) {
      entry.timer = root.setTimeout(() => cancelEntry(entry, "deadline"), sampleDeadlineMs);
      diagnostic("sample_started", { trigger: target.generationTrigger });
      // sampleLocal 刚核验过当前回合。共享采样由所有等待方共同持有，不再依赖首个调用方的信号。
      sendHostSample(entry, params).then(result => finish({ result }), error => finish({ error: error ?? {} }));
      return entry;
    }
    state.pending.set(requestId, finish);
    const sent = send({
      type: "mcp-request",
      hostId: "local",
      request: {
        id: requestId,
        method: "thread/sample",
        params,
      },
      coalesce: false,
    });
    if (!sent) {
      diagnostic("sample_transport_unavailable", {});
      settle(entry, null);
      return entry;
    }
    entry.timer = root.setTimeout?.(() => cancelEntry(entry, "deadline"), sampleDeadlineMs) ?? null;
    diagnostic("sample_started", { trigger: target.generationTrigger ?? null });
    return entry;
  }

  function predictionResult(target, entry, suggestion, model, requestedAt, started) {
    return {
      requestedAt,
      hostKind: "local",
      text: suggestion,
      responseId: entry.requestId,
      generationTrigger: target.generationTrigger,
      sourceThreadId: target.threadId,
      sourceTurnId: target.latestTurnId,
      model: model ?? null,
      reasoningEffort: null,
      serviceTier: null,
      parentReasoningEffort: null,
      configuredReasoningEffort: null,
      promptVersion: entry.independent ? "codex-plus-independent-predictions-v1" : promptVersion,
      totalDurationMs: Date.now() - started,
    };
  }

  function completedTurnText(turn, target) {
    if (turn?.id !== target.latestTurnId || turn.status !== "completed" || !Array.isArray(turn.items)) return null;
    const userIndex = turn.items.findLastIndex((item) => item?.type === "userMessage");
    if (userIndex < 0) return null;
    const content = turn.items[userIndex].content;
    if (!Array.isArray(content)) return null;
    const user = content.filter((item) => item?.type === "text" && typeof item.text === "string")
      .map((item) => item.text).join("\n").trim().slice(0, 2000);
    const messages = turn.items.slice(userIndex + 1).filter((item) => item?.type === "agentMessage");
    const final = messages.findLast((item) => item.phase === "final_answer")
      ?? (messages.length === 1 && messages[0].phase == null ? messages[0] : null);
    const assistant = typeof final?.text === "string" ? final.text.trim().slice(-4000) : "";
    return user && assistant ? { user, assistant } : null;
  }

  // 新版 Electron 的请求和回包通过当前宿主的客户端传送，旧版可回退到页面消息。
  // 客户端只在本次 live 回合使用，切换宿主或账号后不得复用。
  async function readCompletedTurn(threadId, client) {
    if (typeof client?.sendRequest !== "function") {
      const [metadata, turns] = await Promise.all([
        request("thread/read", { threadId, includeTurns: false }, { timeoutMs: 4_000 }),
        request("thread/turns/list", { threadId, limit: 1, itemsView: "full" }, { timeoutMs: 4_000 }),
      ]);
      return [metadata?.result?.thread, turns?.result?.data?.[0]];
    }
    if (typeof client.hostId === "string" && client.hostId !== "local") return [];
    const options = { priority: "background", source: "thread_hydration", timeoutMs: 4_000 };
    const [metadata, turns] = await Promise.all([
      client.sendRequest("thread/read", { threadId, includeTurns: false }, options),
      client.sendRequest("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "full" }, options),
    ]);
    return [metadata?.thread, turns?.data?.[0]];
  }

  function startIndependentSample(target, relayId, isCurrent, client) {
    const entry = sampleEntry(target, nextId("independent-prediction"), true);
    const started = Date.now();
    const requestedAt = new Date(started).toISOString();
    entry.timer = root.setTimeout?.(() => cancelEntry(entry, "deadline"), independentDeadlineMs) ?? null;
    void (async () => {
      try {
        const threadId = target.threadId;
        const [thread, turn] = await readCompletedTurn(threadId, client);
        if (!thread || !turn) {
          diagnostic("independent_prediction_skipped", { reason: "turn-unavailable" });
          return;
        }
        if (thread?.id !== threadId || thread.modelProvider !== "openai") return;
        const context = completedTurnText(turn, target);
        const status = runtime.status();
        const bridge = typeof codexPlusCompanionBridge === "function" ? codexPlusCompanionBridge : null;
        if (!context || entry.done || state.preference !== true || !status.enabled || status.independentRelayId !== relayId
          || (isCurrent && !isCurrent()) || typeof bridge !== "function") return;
        diagnostic("independent_prediction_started");
        const result = await bridge("/composer-predictions/generate", { relayId, ...context });
        if (entry.done || state.preference !== true || runtime.status().independentRelayId !== relayId
          || (isCurrent && !isCurrent())) return;
        const parsed = result?.status === "ok" ? parseSuggestion(result.text) : { ok: false };
        if (parsed.ok) {
          settle(entry, predictionResult(target, entry, parsed.suggestion, result.model, requestedAt, started));
          diagnostic("independent_prediction_completed", { suggested: parsed.suggestion != null });
        } else {
          diagnostic("independent_prediction_failed");
        }
      } catch {
        diagnostic("independent_prediction_failed");
      } finally {
        settle(entry, null);
      }
    })();
    return entry;
  }

  function attach(entry, signal) {
    entry.waiters += 1;
    if (!signal || typeof signal.addEventListener !== "function") return entry.promise;
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      entry.waiters -= 1;
      // 所有等待方都放弃时才取消；后台（live）请求没有 signal，会一直持有到完成。
      if (entry.waiters <= 0 && !entry.done) cancelEntry(entry, "abandoned");
    };
    if (signal.aborted) {
      detach();
      return entry.promise;
    }
    signal.addEventListener("abort", detach, { once: true });
    entry.promise.finally(() => signal.removeEventListener?.("abort", detach));
    return entry.promise;
  }

  function sampleKey(target) {
    return `${target.threadId}\u0000${target.latestTurnId}`;
  }

  function sample(target, signal, start) {
    const key = sampleKey(target);
    let entry = state.samples.get(key);
    if (!entry) {
      if (signal?.aborted) return Promise.resolve(null);
      // 同一对话只保留最新回合；旧回合仍在进行的采样直接取消。
      for (const [otherKey, other] of [...state.samples]) {
        if (other.threadId !== target.threadId) continue;
        if (!other.done) cancelEntry(other, "superseded");
        state.samples.delete(otherKey);
      }
      entry = start();
      state.samples.set(key, entry);
      while (state.samples.size > maxCachedSamples) {
        const [oldestKey, oldest] = state.samples.entries().next().value;
        if (!oldest.done) cancelEntry(oldest, "evicted");
        state.samples.delete(oldestKey);
      }
    }
    return attach(entry, signal);
  }

  async function delegate(service, target, callback) {
    // 原生控制器的结果是可释放的 RPC 句柄：等待完成后释放，和原调用方的处理保持一致。
    const pending = service.requestUserMessagePrediction(target, callback);
    try {
      return await pending;
    } finally {
      try { pending?.[Symbol.dispose]?.(); } catch { /* 句柄已释放。 */ }
    }
  }

  // 返回 undefined 表示交还原调用；返回 Promise 表示由本功能接管。
  function requestPrediction(service, target, callback, signal, isCurrent, client) {
    const status = runtime.status();
    // Replaced call sites may have no native service in a local API session.
    if (!status.enabled) return service ? undefined : Promise.resolve(null);
    if (!target || typeof target !== "object") return undefined;
    const officialAllowed = state.officialGate === true && typeof service?.requestUserMessagePrediction === "function";
    const relayId = status.independentRelayId;
    if (target.hostId === "local" && relayId) {
      if (state.preference !== true || signal?.aborted || (isCurrent && !isCurrent())) return Promise.resolve(null);
      if (typeof target.threadId !== "string" || !target.threadId
        || typeof target.latestTurnId !== "string" || !target.latestTurnId) return Promise.resolve(null);
      if (target.generationTrigger === "catch_up") {
        // 切回历史对话只复用已发起的预测，避免读取旧回合时自动向供应商发送其文字。
        const entry = state.samples.get(sampleKey(target));
        return entry?.independent ? attach(entry, signal) : Promise.resolve(null);
      }
      if (target.generationTrigger !== "live") return Promise.resolve(null);
      return sample(target, signal, () => startIndependentSample(target, relayId, isCurrent, client));
    }
    // 远端 / SSH / 云端对话保持原有行为。
    if (target.hostId !== "local" || !status.localApiConfigured || status.unsupported) {
      return officialAllowed ? undefined : Promise.resolve(null);
    }
    return (async () => {
      const provider = state.settings?.nativePredictionsProvider;
      const details = await threadProvider(target.threadId);
      if (!runtime.relax(target.hostId) || state.settings?.nativePredictionsProvider !== provider) return null;
      if (!customProvider(details?.provider) || (provider && details.provider !== provider)) {
        return officialAllowed ? delegate(service, target, callback) : null;
      }
      if (state.preference !== true) {
        diagnostic("sample_skipped", { reason: "preference" });
        return null;
      }
      if (typeof isCurrent === "function" && !isCurrent()) return null;
      if (typeof target.threadId !== "string" || typeof target.latestTurnId !== "string" || !target.latestTurnId) return null;
      return sample(target, signal, () => startSample(target, details));
    })();
  }

  // Rspack 只走已核实的本机客户端。完成通知可能早于 host 空闲，短暂重读元数据，采样只发一次。
  async function sampleLocal(client, target, signal, isCurrent, requestClient = client, { refresh = false, restore } = {}) {
    const relayId = runtime.status().independentRelayId;
    const provider = relayId ? "openai" : state.settings?.nativePredictionsProvider;
    const valid = () => runtime.relax(target.hostId) && runtime.status().independentRelayId === relayId
      && (relayId || state.settings?.nativePredictionsProvider === provider)
      && requestClient?.hostId === "local" && requestClient.disposed !== true
      && state.preference === true && !signal.aborted && isCurrent();
    if (!provider || client?.hostId !== "local" || typeof client.sendRequest !== "function" ||
        !target?.threadId || !target.latestTurnId) return null;
    for (const delay of [0, 100, 250, 500, 1000, 2000]) {
      if (delay) await new Promise(resolve => root.setTimeout(resolve, delay));
      if (!valid()) return null;
      const { thread } = await client.sendRequest("thread/read", { threadId: target.threadId, includeTurns: false }, { timeoutMs: 5000 });
      if (!valid() || thread?.id !== target.threadId || thread.modelProvider !== provider || thread.ephemeral) return null;
      if (thread.status?.type === "idle") {
        // 恢复只校验本机元数据，不能触发采样，也不占用付费请求的去重记录。
        if (restore !== undefined) {
          if (typeof restore !== "string" || !restore.trim() || restore.length > maxSuggestionLength ||
              /^[\/@!]|[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(restore)) return null;
          return { text: restore, hostKind: "local", sourceThreadId: thread.id, sourceTurnId: target.latestTurnId,
            model: thread.model, generationTrigger: "catch_up", requestedAt: new Date().toISOString(),
            responseId: nextId("restore"), promptVersion };
        }
        const key = target.threadId + "\u0000" + target.latestTurnId;
        // 只有主动刷新能替换已经结束的请求。刷新期间旧灰字仍由原生插件持有。
        if (refresh && state.samples.get(key)?.done) state.samples.delete(key);
        return sample(target, signal, () => relayId
          ? startIndependentSample(target, relayId, isCurrent, client)
          : startSample(target, { client: requestClient, model: thread.model }));
      }
      if (thread.status?.type !== "active" || thread.status.activeFlags?.length !== 0) break;
    }
    diagnostic("host_not_idle");
    return null;
  }

  const api = {
    sampleLocal,
    diagnostic,
    plan,
    transform,
    prepareRspackAssets,
    rewriter,
    runtime,
    gate,
    observePreference,
    remoteConfig,
    request: requestPrediction,
    prompt,
    parseSuggestion,
    deadlineMs: sampleDeadlineMs,
    state,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof window === "object") {
    window.__codexPlusNativePredictions = api;
    window.__codexPlusNativeFastUnlock?.registerRewriter?.(rewriter);
  }
})();
