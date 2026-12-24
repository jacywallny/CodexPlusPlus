import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const [, , mode, batch, ...extraArgs] = process.argv;
const allowOfflineArchived = extraArgs.includes("--offline-archived");
if (!["plan", "pilot", "apply-open", "pilot-archive", "apply-archive", "verify", "restore"].includes(mode) || !/^[0-9a-z-]{8,64}$/.test(batch || "")) {
  throw new Error("Usage: node compact-session-titles.mjs <plan|pilot|apply-open|pilot-archive|apply-archive|verify|restore> <batch> [--offline-archived]");
}
if (!process.env.APPDATA) throw new Error("APPDATA is required on the target Windows account");
const appData = join(process.env.APPDATA, "Codex++");
const backupDir = join(appData, "extension-data", "compact-session-title", "title-backups");
const backupPath = join(backupDir, `${batch}.json`);
const count = (value) => [...value].length;
const report = (value) => console.log(JSON.stringify({ machine: hostname(), ...value }));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect() {
  const response = await fetch("http://127.0.0.1:9229/json/list", { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Codex debugger returned HTTP ${response.status}`);
  const target = (await response.json()).find((item) => item.type === "page" && item.url === "app://-/index.html");
  if (!target?.webSocketDebuggerUrl) throw new Error("Codex renderer is unavailable");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let sequence = 0;
  const rejectAllPending = (reason) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  };
  ws.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.resolve(message);
  });
  ws.addEventListener("close", () => rejectAllPending("Codex debugger connection closed"));
  ws.addEventListener("error", () => rejectAllPending("Codex debugger connection error"));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Codex debugger connection timed out")), 8000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Codex debugger connection failed")); }, { once: true });
  });
  const evaluate = (expression) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) {
      reject(new Error("Codex debugger connection is not open"));
      return;
    }
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Codex request timed out")); }, 30000);
    pending.set(id, {
      timer,
      reject,
      resolve: (message) => {
        clearTimeout(timer);
        pending.delete(id);
        if (message.error || message.result?.exceptionDetails) reject(new Error("Codex request failed"));
        else resolve(message.result?.result?.value);
      },
    });
    ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  return { evaluate, close: () => ws.close() };
}

async function enumerate(evaluate) {
  const inventory = new Map();
  const format = (row, archived) => ({
    id: row.id,
    name: row.name || "",
    original: row.name || row.preview || "",
    internal: Boolean(row.agentRole || row.parentThreadId || row.ephemeral),
    recencyAt: row.recencyAt,
    archived,
  });
  for (const archived of [false, true]) {
    const cursors = new Set();
    let cursor;
    for (let page = 0; ; page++) {
      if (page === 200 || (cursor && cursors.has(cursor))) throw new Error("Incomplete Codex inventory pagination");
      if (cursor) cursors.add(cursor);
      const result = await evaluate(`(async()=>{const r=await window.__codexPlusSessionsCall('list',${JSON.stringify({ limit: 100, archived, cursor })});return {rows:r.data?.map(({id,name,preview,agentRole,parentThreadId,ephemeral,recencyAt})=>({id,name,preview,agentRole,parentThreadId,ephemeral,recencyAt})),cursor:r.nextCursor};})()`);
      if (!Array.isArray(result?.rows)) throw new Error("Unexpected native session list response");
      for (const row of result.rows) {
        if (typeof row.id !== "string") continue;
        const prior = inventory.get(row.id);
        if (prior && prior.archived !== archived) throw new Error("Native archive inventories overlap");
        inventory.set(row.id, format(row, archived));
      }
      cursor = result.cursor;
      if (!cursor) break;
    }
  }
  return inventory;
}

async function verifySidebar(evaluate, entries, maxLength) {
  const targetTitles = entries.filter((entry) => !entry.archived).map(({ id, title, original }) => [id, { title, original }]);
  return evaluate(`(()=>{const expected=new Map(${JSON.stringify(targetTitles)});const observed=new Map();for(const row of document.querySelectorAll('[data-app-action-sidebar-thread-id]')){const id=row.getAttribute('data-app-action-sidebar-thread-id')?.replace(/^local:/,'');const title=row.querySelector('[data-thread-title]')?.textContent?.trim();if(expected.has(id)&&title)observed.set(id,title);}const norm=(s)=>s.trim().replace(/\\s+/gu,' ');const values=[...observed];return {sampled:values.length,confirmed:values.filter(([id,title])=>norm(expected.get(id).title)===norm(title)).length,oldVisible:values.filter(([id,title])=>norm(expected.get(id).original)===norm(title)).length,visibleOverLimit:values.filter(([id,title])=>[...title].length>${JSON.stringify(maxLength)}).length};})()`);
}

function resolveTitleJsPath() {
  const repoTitle = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "extensions", "compact-session-title", "title.js");
  const candidates = [
    join(appData, "bundled_extensions", "compact-session-title", "title.js"),
    join(appData, "user_scripts", "compact-session-title", "title.js"),
    repoTitle,
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`compact-session-title/title.js not found in: ${candidates.join(", ")}`);
  return found;
}

function makePlan(inventory, maxLength) {
  const path = resolveTitleJsPath();
  const compact = runInNewContext(`${readFileSync(path, "utf8")}\ncompactCodexPlusSessionTitle`, Object.create(null));
  const rows = [...inventory.values()];
  const occupied = new Set(rows.filter((row) => !row.internal && count(row.original) <= maxLength).map((row) => row.original));
  const entries = [];
  let fallback = 0;
  let tagged = 0;
  let deduplicated = 0;
  for (const row of rows) {
    if (row.internal || count(row.original) <= maxLength) continue;
    let subject = row.original;
    const heading = subject.trimStart().match(/^【([^】]+)/u)?.[1]?.split(/[|｜]/u).map((part) => part.trim());
    if (heading?.length >= 3 && /^\d{4}-\d{2}-\d{2}$/u.test(heading[1]) && heading[2]) {
      subject = heading.slice(2).join(" ");
      tagged++;
    }
    let base = compact(subject, maxLength, "");
    if (!base || !/[\p{L}\p{N}]/u.test(base)) {
      const basename = subject.trim().split(/[\\/]/u).at(-1) || "";
      const text = compact(basename, maxLength, "");
      base = /[\p{L}\p{N}]/u.test(text) ? text : `会话 ${row.id.slice(-5)}`;
      fallback++;
    }
    if (count(base) > maxLength) throw new Error("Compactor exceeded the configured title length");
    let title = base;
    for (let suffix = 2; occupied.has(title); suffix++) {
      const tail = `·${suffix}`;
      title = [...base].slice(0, maxLength - count(tail)).join("").trimEnd() + tail;
    }
    if (title !== base) deduplicated++;
    occupied.add(title);
    entries.push({ id: row.id, original: row.original, originalName: row.name, title, archived: row.archived });
  }
  return { entries, fallback, tagged, deduplicated };
}

function storePlan(data) {
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(backupPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
}

function loadPlan() {
  const data = JSON.parse(readFileSync(backupPath, "utf8"));
  if (data.schema !== 1 || data.machine !== hostname() || data.batch !== batch || !Array.isArray(data.entries)) throw new Error("Backup does not belong to this machine and batch");
  if (!data.entries.every((e) => /^[0-9a-f-]{36}$/i.test(e.id) && typeof e.original === "string" && typeof e.originalName === "string" && typeof e.archived === "boolean" && typeof e.title === "string" && e.title.trim() && count(e.title) <= data.maxLength && count(e.original) > data.maxLength)) throw new Error("Invalid title backup entries");
  return data;
}

const emptyOutcomes = () => ({ applied: 0, already: 0, changedSincePlan: 0, missing: 0, rejected: 0 });

// The native rename request searches active rollouts only. For paginated
// archives the thread list reads threads.name, so update only that column.
async function writeArchivedTitles(entries, inventory, restoring) {
  const outcomes = emptyOutcomes();
  const requests = [];
  for (const entry of entries) {
    const row = inventory.get(entry.id);
    const originalName = entry.originalName || null;
    const name = restoring ? originalName : entry.title;
    const expectedName = restoring ? entry.title : originalName;
    const expected = restoring ? entry.title : entry.original;
    const desired = restoring ? entry.original : entry.title;
    if (!row) outcomes.missing++;
    else if (row.archived && row.original === desired) outcomes.already++;
    else if (!row.archived || row.internal || row.original !== expected || (row.name || null) !== expectedName) outcomes.changedSincePlan++;
    else requests.push({ id: entry.id, expectedName, name });
  }
  if (!requests.length) return outcomes;
  if (!allowOfflineArchived) {
    throw new Error("Refusing to write archived titles directly to SQLite while Codex app-server is running; close Codex or pass --offline-archived explicitly");
  }

  const { DatabaseSync } = await import("node:sqlite");
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const dbPaths = [
    join(codexHome, "sqlite", "state_5.sqlite"),
    join(codexHome, "state_5.sqlite"),
  ].filter((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  if (!dbPaths.length) throw new Error("Codex state database is unavailable");
  const remaining = new Map(requests.map((entry) => [entry.id, entry]));
  for (const dbPath of dbPaths) {
    if (!remaining.size) break;
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      const lookup = db.prepare("SELECT * FROM threads WHERE id = ?");
      const update = db.prepare("UPDATE threads SET name = ? WHERE id = ? AND archived = 1 AND history_mode = 'paginated' AND name IS ?");
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const entry of [...remaining.values()]) {
          const prior = lookup.get(entry.id);
          if (!prior) continue;
          remaining.delete(entry.id);
          if (prior.archived !== 1 || prior.history_mode !== "paginated" || prior.name !== entry.expectedName) {
            outcomes.changedSincePlan++;
          } else {
            if (update.run(entry.name, entry.id, entry.expectedName).changes !== 1) throw new Error("A single archived name update was expected");
            const current = lookup.get(entry.id);
            if (!current || current.name !== entry.name || Object.keys(prior).some((key) => key !== "name" && prior[key] !== current[key])) {
              throw new Error("Archived name update changed other metadata");
            }
            outcomes.applied++;
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
  }
  outcomes.missing += remaining.size;
  return outcomes;
}

async function writeTitles(evaluate, entries, inventory, restoring) {
  const outcomes = emptyOutcomes();
  for (let index = 0; index < entries.length; index += 10) {
    const requests = [];
    for (const entry of entries.slice(index, index + 10)) {
      const row = inventory.get(entry.id);
      const title = restoring ? entry.original : entry.title;
      const expected = restoring ? entry.title : entry.original;
      if (!row) outcomes.missing++;
      else if (row.original === title) outcomes.already++;
      else if (row.internal || row.original !== expected || row.archived !== entry.archived) outcomes.changedSincePlan++;
      else requests.push({ id: entry.id, name: title });
    }
    if (!requests.length) continue;
    const result = await evaluate(`(async()=>{let applied=0,rejected=0;for(const entry of ${JSON.stringify(requests)}){try{await window.__codexPlusSessionsCall('rename',entry);applied++;}catch{rejected++;}}return {applied,rejected};})()`);
    outcomes.applied += result.applied;
    outcomes.rejected += result.rejected;
  }
  return outcomes;
}

const { evaluate, close } = await connect();
try {
  const inventory = await enumerate(evaluate);
  if (mode === "plan") {
    const limit = await evaluate(`window.__codexPlusUserScripts?.scripts?.['bundled:compact-session-title']?.manifest?.config?.maxLength ?? window.__codexPlusUserScripts?.scripts?.['user:compact-session-title']?.manifest?.config?.maxLength ?? 18`);
    if (!Number.isInteger(limit) || limit < 8 || limit > 40) throw new Error("Invalid configured title length");
    const { entries, fallback, tagged, deduplicated } = makePlan(inventory, limit);
    storePlan({ schema: 1, machine: hostname(), batch, createdAt: new Date().toISOString(), maxLength: limit, entries });
    report({ backupPath, reviewed: inventory.size, internal: [...inventory.values()].filter((row) => row.internal).length, candidates: entries.length, archivedCandidates: entries.filter((row) => row.archived).length, maxLength: limit, fallback, tagged, deduplicated });
  } else {
    const plan = loadPlan();
    const { maxLength } = plan;
    const entries = mode === "pilot" ? plan.entries.filter((row) => !row.archived).slice(0, 1)
      : mode === "apply-open" ? plan.entries.filter((row) => !row.archived)
      : mode === "pilot-archive" ? [plan.entries.find((row) => row.archived && row.originalName), plan.entries.find((row) => row.archived && !row.originalName)].filter(Boolean)
      : mode === "apply-archive" ? plan.entries.filter((row) => row.archived) : plan.entries;
    const restoring = mode === "restore";
    let writes = {};
    if (mode !== "verify") {
      const archived = await writeArchivedTitles(entries.filter((row) => row.archived), inventory, restoring);
      const active = await writeTitles(evaluate, entries.filter((row) => !row.archived), inventory, restoring);
      writes = Object.fromEntries(Object.keys(active).map((key) => [key, active[key] + archived[key]]));
    }
    let latest = inventory;
    if (mode !== "verify" && writes.applied) {
      await delay(1200);
      latest = await enumerate(evaluate);
    }
    let confirmed = 0;
    let archivedConfirmed = 0;
    let recencyChanged = 0;
    for (const entry of entries) {
      const row = latest.get(entry.id);
      if (row?.original === (restoring ? entry.original : entry.title) && row.archived === entry.archived) {
        confirmed++;
        if (row.archived) archivedConfirmed++;
        if (inventory.get(entry.id)?.recencyAt !== row.recencyAt) recencyChanged++;
      }
    }
    const sidebar = mode === "verify" ? await verifySidebar(evaluate, entries, maxLength) : undefined;
    report({ mode, backupPath, ...writes, planned: entries.length, confirmed, archivedConfirmed, recencyChanged, unconfirmed: entries.length - confirmed, remainingLong: [...latest.values()].filter((row) => !row.internal && count(row.original) > maxLength).length, sidebar });
    if (confirmed !== entries.length || writes.rejected || recencyChanged) process.exitCode = 2;
  }
} finally {
  close();
}
