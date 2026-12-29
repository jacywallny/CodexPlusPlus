// Sent via stdin to the selected machine. Only that host's gh handles its own credentials.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [id, tag, name, mode, port] = process.argv.slice(2);
if (!/^[1-9]\d+$/.test(id) || !/^codexpp-route-probe-[a-f0-9]{14,32}$/.test(tag) ||
    !/^speed-(local|jacy)-(direct|proxy)-[a-f0-9]+\.bin$/.test(name) ||
    !["direct", "proxy"].includes(mode) || !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) {
  throw new Error("Invalid probe arguments");
}
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(https?_proxy|all_proxy|no_proxy|gh_debug)$/i.test(key)) delete env[key];
}
if (mode === "proxy") env.HTTP_PROXY = env.HTTPS_PROXY = "http://127.0.0.1:" + port;
else env.NO_PROXY = "*";
const endpoint = "repos/jacywallny/CodexPlusPlus/releases/" + id;
function api(args, timeout) {
  const result = spawnSync("gh", ["api", ...args], { env, timeout, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) {
    const status = result.stderr?.match(/HTTP \d{3}|TLS handshake timeout|connection reset|EOF|timed out/i);
    throw new Error(result.error?.code || status?.[0] || "gh failed");
  }
  return JSON.parse(result.stdout);
}
function measure() {
  const draft = api([endpoint], 12000);
  if (draft.draft !== true || draft.tag_name !== tag || String(draft.id) !== id || draft.name !== tag) {
    throw new Error("Unexpected draft");
  }
  const bytes = randomBytes(1024 * 1024);
  const file = join(tmpdir(), name);
  const hash = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  writeFileSync(file, bytes, { flag: "wx" });
  try {
    const t = performance.now();
    const asset = api(["--method", "POST", "https://uploads.github.com/" + endpoint + "/assets?name=" + name,
      "-H", "Content-Type: application/octet-stream", "--input", file], 30000);
    const ms = Math.ceil(performance.now() - t);
    if (asset.name !== name || asset.size !== bytes.length || asset.state !== "uploaded" || asset.digest !== hash) {
      throw new Error("Asset validation failed");
    }
    return { name, ms, size: bytes.length };
  } finally {
    unlinkSync(file);
  }
}
try { console.log(JSON.stringify(measure())); }
catch (e) { console.log(JSON.stringify({ name, error: e.code || e.message })); }
