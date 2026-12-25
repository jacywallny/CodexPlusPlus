import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export async function install(run, wait = delay) {
  for (let attempt = 1; ; attempt++) {
    const { status, stdout, stderr, error } = run();
    if (error) throw error;
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    if (status === 0) return 0;
    if (attempt === 3 || !/^npm (?:error|ERR!) code (?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED)\s*$/im.test(stderr)) {
      return status ?? 1;
    }
    await wait(attempt * 5000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await install(() => spawnSync("npm ci --prefer-offline --no-audit", {
    shell: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  }));
}
