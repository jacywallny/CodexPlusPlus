import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("关闭 Skills 快捷栏仍保留拓展命令，并丢弃迟到的结果", async () => {
  const source = readFileSync(new URL("../../../assets/inject/renderer-inject/92-extension-host.js", import.meta.url), "utf8");
  const logic = source.slice(source.indexOf("  function showCodexPlusCommandHints("), source.indexOf("  function renderCodexPlusCommandHints("));
  let enabled = false;
  let requests = 0;
  const results: number[] = [];
  const editor = { closest: () => true, contains: () => true, innerText: "/", isConnected: true };
  const show = new Function("codexPlusSettings", "loadCodexPlusSlashSkills", "renderCodexPlusCommandHints",
    "const codexPlusRegistry = {}, window = {location:{}}, document = {}, codexPlusCommandHintsGeneration=1; let codexPlusCommandHintsOwner; function hideCodexPlusCommandHints(){} function pruneCodexPlusCommandHints(){} function codexPlusCurrentSessionId(){} function codexPlusExtensionItems(){return [{name:'hello'}]} " + logic + " return showCodexPlusCommandHints;")(
    () => ({ slashSkillsBar: enabled }), async () => { requests++; return [{ name: "test" }]; },
    (_: unknown, _matches: unknown, skills: unknown[]) => results.push(skills.length));
  show(editor, "");
  assert.equal(requests, 0);
  enabled = true;
  show(editor, "");
  enabled = false;
  await Promise.resolve();
  assert.equal(requests, 1);
  assert.deepEqual(results, [0, 0]);
});
