import { readFileSync } from "node:fs";

const source = new URL("../crates/codex-plus-core/src/management_agents.rs", import.meta.url);

// A cheap check of the native registry before dispatch. Rust tests still exercise
// the resolved paths with a temporary home and the full agent catalog.
export function checkAgentPaths(text = readFileSync(source, "utf8")) {
  const registry = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  function arms(name) {
    const block = new RegExp("\\blet\\s+" + name + "\\s*=\\s*match\\s+id\\s*\\{([\\s\\S]*?)\\n\\s*\\};").exec(registry);
    if (!block) throw new Error("management_agents.rs: cannot locate " + name + " registry");
    return block[1];
  }
  if (/\/mcp(?:_config)?\.json"/.test(arms("skills"))) {
    throw new Error("management_agents.rs: MCP file registered under skills");
  }
  if (!/^\s*"agy"\s*=>\s*Some\(\s*env\.home_path\(\s*"\.gemini\/config\/mcp_config\.json"\s*,?\s*\)\s*,?\s*\)\s*,/m.test(arms("mcp"))) {
    throw new Error("management_agents.rs: expected agy MCP at ~/.gemini/config/mcp_config.json");
  }
}
