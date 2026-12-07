// Windows integration fixture. Supply an already built gateway and a Codex app-server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const [manager, codex, scratch, ...only] = process.argv.slice(2);
assert.ok(manager && codex && scratch, "Pass manager.exe codex.exe scratch-directory");
const root = await fs.mkdtemp(path.join(path.resolve(scratch), "gateway-outage-"));
const model = "gpt-6.2-sol";
const token = "loopback-fixture";
const throughLocalProxy = process.env.GATEWAY_TEST_LOCAL_PROXY === "1";
const state = path.join(root, "state");
const managerHome = path.join(root, "manager-home");
const children = new Set();
const servers = new Set();
const sockets = new Set();
const results = [];
console.log(root);

const isolatedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:CODEX_|OPENAI_|CHATGPT_|(?:HTTPS?|ALL|NO)_PROXY)/i.test(key)));

async function listen(server, port = 0) {
  servers.add(server);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function start(exe, args, cwd, env, stdio = "ignore") {
  const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio });
  children.add(child);
  child.once("close", () => children.delete(child));
  return child;
}

async function until(check, description, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await sleep(25);
  } while (Date.now() < deadline);
  assert.fail(`Timed out: ${description}`);
}

async function records(file) {
  const content = await fs.readFile(path.join(state, file), "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return content.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function appServer(directory, url, env, notifications) {
  const child = start(codex, ["app-server"], directory,
    { ...env, CODEX_HOME: directory, CODEX_SQLITE_HOME: directory, FIXTURE_KEY: token },
    ["pipe", "pipe", "ignore"]);
  let serial = 0;
  const pending = new Map();
  const write = (message) => child.stdin.write(JSON.stringify(message) + "\n");
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line);
    if (message.id !== undefined && message.method) {
      write({ id: message.id, error: { code: -32601, message: "No client tools" } });
    } else if (message.id !== undefined) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } else {
      notifications.push(message);
    }
  });
  return {
    child, write,
    async call(method, params) {
      const id = ++serial;
      const response = new Promise(resolve => pending.set(id, resolve));
      write({ id, method, params });
      const result = await Promise.race([response, sleep(8_000, null, { ref: false })]);
      assert.ok(result, `${method} timed out (${url})`);
      assert.ok(!result.error, JSON.stringify(result.error));
      return result.result;
    },
  };
}

function completedStream(res, finish) {
  const item = { id: "msg_loopback", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "loopback ok", annotations: [] }] };
  const response = { id: "resp_loopback", object: "response", model };
  const event = (type, fields) => `data: ${JSON.stringify({ type, ...fields })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(event("response.created", { response: { ...response, status: "in_progress" } }));
  res.write(event("response.output_item.added", { output_index: 0, item: { ...item, content: [], status: "in_progress" } }));
  res.write(event("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: "loopback ok" }));
  if (!finish) {
    res.end();
    return;
  }
  res.write(event("response.output_item.done", { output_index: 0, item }));
  res.end(event("response.completed", { response: { ...response, status: "completed", output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }));
}

try {
  await Promise.all([fs.mkdir(state), fs.mkdir(managerHome)]);
  const managerCopy = path.join(root, "codex-plus-plus.exe");
  await fs.copyFile(manager, managerCopy);
  const modes = ["offline", "protected", "replay", "after-output"];
  assert.ok(only.every(mode => modes.includes(mode)));
  const cases = new Map(modes.map(mode => [mode, { posts: 0, failures: 0, offline: true }]));
  const upstream = http.createServer(async (req, res) => {
    const fixture = cases.get(req.url.split("/")[1]);
    if (!fixture) return res.writeHead(404).end();
    if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: model, object: "model" }] }));
    for await (const _ of req) { /* Consume the complete POST before dropping it. */ }
    fixture.posts++;
    if (fixture.offline && fixture.dropHeaders) {
      fixture.failures++;
      return res.socket.destroy();
    }
    completedStream(res, !fixture.dropBody);
  });
  const upstreamPort = await listen(upstream);
  const offlineServer = http.createServer(async (req, res) => {
    if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: model, object: "model" }] }));
    if (req.method !== "POST" || req.url !== "/offline/v1/responses") return res.writeHead(404).end();
    for await (const _ of req) { /* Consume the complete POST. */ }
    cases.get("offline").posts++;
    completedStream(res, true);
  });
  const proxy = http.createServer((_, res) => res.writeHead(403).end());
  proxy.on("connect", (_, socket) => socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"));
  const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
  const env = { ...isolatedEnv, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
    NO_PROXY: "127.0.0.1,localhost,::1" };
  const reservations = Array.from({ length: 4 }, () => net.createServer());
  const [port, managerGuard, launcherGuard, offlinePort] = await Promise.all(reservations.map(s => listen(s)));
  const providers = modes.map(mode => {
    const base = `http://127.0.0.1:${mode === "offline" ? offlinePort : upstreamPort}/${mode}/v1`;
    return { enabled: true, relay: { id: mode, name: mode, upstreamBaseUrl: base, apiKey: token,
      relayMode: "pureApi", protocol: "responses", gatewayProxy: "direct", modelList: model,
      configContents: `[model_providers.${mode.replace("-", "_")}]\nwire_api = "responses"\nbase_url = "${base}"\n` } };
  });
  const gatewayUrl = `http://127.0.0.1:${port}/gw/codex/v1`;
  const settings = { enhancementsEnabled: false, watcherStartCodex: false, watcherStartCodexOnOpen: false,
    managerAgentFocus: "all", updateAutoCheck: false, gatewayStreamHealthRoutingEnabled: true,
    gatewayTextContinuationEnabled: false,
    ...(throughLocalProxy ? {
      activeRelayId: "codex-plus-gateway",
      relayProfiles: [{ id: "codex-plus-gateway", name: "Fixture gateway", upstreamBaseUrl: gatewayUrl,
        apiKey: token, relayMode: "pureApi", protocol: "responses", gatewayProxy: "direct", modelList: model,
        configContents: `model_provider = "openai"\n[model_providers.custom]\nname = "Fixture gateway"\nwire_api = "responses"\nbase_url = "${gatewayUrl}"\n`,
      }],
    } : {}),
  };
  const setMode = (mode) => fs.writeFile(path.join(state, "settings.json"), JSON.stringify({
    ...settings, gatewayReplayBeforeHeaders: mode === "replay" || mode === "after-output",
  }));
  const gatewayFile = path.join(state, "gateway.json");
  const routeMode = (mode) => fs.writeFile(gatewayFile, JSON.stringify({
    version: 6, autoModels: true, restoreOnExit: false, responsesWebsocket: false, providers,
    bindings: { codex: { enabled: true, model, token } },
    autoGroups: { [model]: { sticky: "off", members: modes.map(candidate => ({
      model: `${candidate}/${model}`, disabled: candidate !== mode,
    })) } },
  }));
  await Promise.all([
    fs.writeFile(path.join(managerHome, "config.toml"), "check_for_update_on_startup = false\n"),
    routeMode("offline"),
    fs.writeFile(path.join(state, "watcher.start-minimized"), ""),
    setMode("offline"),
  ]);
  await Promise.all(reservations.map(close));
  const isolated = start(managerCopy, ["--autostart"], root, {
    ...env, CODEX_PLUS_STATE_DIR: state, CODEX_HOME: managerHome, CODEX_SQLITE_HOME: managerHome,
    CODEX_PLUS_PROTOCOL_PROXY_PORT: String(port), CODEX_PLUS_MANAGER_GUARD_PORT: String(managerGuard),
    CODEX_PLUS_LAUNCHER_GUARD_PORT: String(launcherGuard), WEBVIEW2_USER_DATA_FOLDER: path.join(root, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--proxy-server=${proxyUrl}`,
  });
  await until(async () => (await records("codex-plus.log")).find(entry =>
    entry.pid === isolated.pid && entry.event === "manager.resident_helper.ready" && entry.detail.port === port),
  "isolated manager listening");

  for (const mode of only.length ? only : modes) {
    await Promise.all([setMode(mode), routeMode(mode)]);
    const fixture = cases.get(mode);
    fixture.dropHeaders = mode === "protected" || mode === "replay";
    fixture.dropBody = mode === "after-output";
    const notifications = [];
    const directory = path.join(root, mode);
    const url = throughLocalProxy ? `http://127.0.0.1:${port}/v1` : gatewayUrl;
    // Exercise the automatic group with exactly one enabled member per case.
    const selectedModel = model;
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "config.toml"), [
      `model = "${selectedModel}"`, 'model_provider = "outage_fixture"',
      "check_for_update_on_startup = false", 'web_search = "disabled"',
      "[model_providers.outage_fixture]", 'name = "Outage fixture"', `base_url = "${url}"`,
      'wire_api = "responses"', 'env_key = "FIXTURE_KEY"', "supports_websockets = false",
      "request_max_retries = 0", "stream_max_retries = 5",
    ].join("\n") + "\n");
    const client = appServer(directory, url, env, notifications);
    await client.call("initialize", { clientInfo: { name: "outage_fixture", version: "1.0.0" } });
    client.write({ method: "initialized" });
    const { thread } = await client.call("thread/start", {
      cwd: directory, model: selectedModel, modelProvider: "outage_fixture", approvalPolicy: "never",
    });
    const { turn } = await client.call("turn/start", {
      threadId: thread.id, input: [{ type: "text", text: "Reply with loopback ok.", text_elements: [] }],
    });
    const events = () => notifications.filter(e => e.params?.threadId === thread.id && e.params?.turnId === turn.id);
    const finished = () => notifications.find(e => e.method === "turn/completed" && e.params?.turn?.id === turn.id);
    const shouldRecover = mode === "offline" || mode === "replay";
    if (shouldRecover) {
      const result = await until(() => events().find(e => e.method === "error" && e.params.willRetry) ?? finished(),
        `${mode} reconnect notification`);
      assert.equal(result.method, "error", JSON.stringify(result));
      assert.equal(fixture.posts, mode === "offline" ? 0 : fixture.failures);
      if (mode === "offline") await listen(offlineServer, offlinePort);
      fixture.offline = false;
    }
    const terminal = await until(finished, `${mode} turn completion`);
    const { thread: history } = await client.call("thread/read", { threadId: thread.id, includeTurns: true });
    const errors = events().filter(e => e.method === "error");
    const deltas = events().filter(e => e.method === "item/agentMessage/delta").map(e => e.params.delta).join("");
    const requests = await records("request-log.jsonl");
    const historyTurn = history.turns.find(entry => entry.id === turn.id);
    assert.ok(historyTurn, "the original turn must be present in history");
    const observed = { mode, throughLocalProxy, posts: fixture.posts, droppedPosts: fixture.failures,
      gatewayStatuses: requests.filter(entry => entry.threadId === thread.id && entry.model === selectedModel)
        .map(entry => entry.statusCode),
      status: terminal.params.turn.status, interimErrors: errors.map(e => ({
        retry: e.params.willRetry, message: e.params.error?.message,
      })), historyStatus: historyTurn.status, historyError: historyTurn.error,
      historyItems: historyTurn.items.map(item => item.type), deltas };
    results.push(observed);
    console.log(JSON.stringify(observed));
    assert.equal(observed.status, shouldRecover ? "completed" : "failed");
    if (shouldRecover) {
      assert.equal(errors.every(e => e.params.willRetry === true), true);
      assert.equal(fixture.posts, 1 + fixture.failures);
      assert.deepEqual(observed.gatewayStatuses, [503, 200]);
      assert.equal(deltas, "loopback ok");
      assert.equal(historyTurn.status, "completed");
      assert.equal(historyTurn.error ?? null, null);
      assert.equal(historyTurn.items.filter(item => item.type === "agentMessage").length, 1);
    } else {
      assert.equal(fixture.posts, 1);
      assert.equal(errors.some(e => e.params.willRetry === true), false);
      assert.deepEqual(observed.gatewayStatuses, [mode === "protected" ? 400 : 200]);
    }
    client.child.kill();
  }
} finally {
  await fs.writeFile(path.join(root, "result.json"), JSON.stringify(results, null, 2));
  for (const child of children) child.kill();
  for (const socket of sockets) socket.destroy();
  await Promise.all([...servers].map(close));
}
