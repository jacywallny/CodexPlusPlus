import assert from "node:assert/strict";
import test from "node:test";
import { updatePersonalMain } from "../windows-release-push.mjs";

const base = "a".repeat(40);
const candidate = "b".repeat(40);
const fork = "https://github.com/jacywallny/CodexPlusPlus.git";
const main = "refs/heads/main";
const refspec = `${candidate}:${main}`;
const read = ["ls-remote", "--exit-code", fork, main];
const dryRun = ["push", "--dry-run", "--no-follow-tags", fork, refspec];
const push = ["push", "--no-follow-tags", fork, refspec];
const http = ["-c", "http.version=HTTP/1.1"];
const proxy = ["-c", `http.${fork}.proxy=http://127.0.0.1:7897`];
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const gitError = (stderr) => ({ status: 128, stdout: "", stderr });
const reset = gitError("fatal: unable to access URL: Recv failure: Connection was reset");
const timeout = { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) };
const remoteMain = (commit = base) => ok(`${commit}\t${main}\n`);

function fixture(...steps) {
  const expected = [
    [["remote", "get-url", "--push", "--all", "fork"], ok(fork)],
    [["merge-base", "--is-ancestor", base, candidate], ok()],
    ...steps,
  ];
  const messages = [];
  const print = (message) => messages.push(message);
  return {
    options: {
      output: { log: print, warn: print, error: print },
      runGit(args, options) {
        const next = expected.shift();
        assert.ok(next, `Unexpected Git call: ${args.join(" ")}`);
        assert.deepEqual(args, next[0]);
        assert.equal(Boolean(options.useProxy), args.includes(proxy[1]));
        return next[1];
      },
    },
    messages,
    done: () => assert.deepEqual(expected, []),
  };
}

test("default mode reads the personal fork before dry-run and never pushes", () => {
  const { options, done } = fixture([[...http, ...read], remoteMain()], [[...http, ...dryRun], ok()]);
  updatePersonalMain(base, candidate, options);
  done();
});

test("connection reset while reading main retries once and keeps the proxy for dry-run", () => {
  const { options, messages, done } = fixture(
    [[...http, ...read], reset],
    [[...http, ...proxy, ...read], remoteMain()],
    [[...http, ...proxy, ...dryRun], ok()],
  );
  updatePersonalMain(base, candidate, options);
  assert.match(messages[0], /7897.*\n.*Connection was reset/);
  done();
});

test("a timeout during dry-run also gets one proxy retry", () => {
  const { options, done } = fixture(
    [[...http, ...read], remoteMain()],
    [[...http, ...dryRun], timeout],
    [[...http, ...proxy, ...dryRun], ok()],
  );
  updatePersonalMain(base, candidate, options);
  done();
});

test("an empty GitHub response during preflight triggers the proxy", () => {
  const { options, done } = fixture(
    [[...http, ...read], gitError("fatal: unable to access URL: Empty reply from server")],
    [[...http, ...proxy, ...read], remoteMain()],
    [[...http, ...proxy, ...dryRun], ok()],
  );
  updatePersonalMain(base, candidate, options);
  done();
});

test("a failed proxy retry stops with the original and final connection errors", () => {
  const { options, messages, done } = fixture(
    [[...http, ...read], reset],
    [[...http, ...proxy, ...read], gitError("Failed to connect to 127.0.0.1 port 7897")],
  );
  assert.throws(() => updatePersonalMain(base, candidate, options), /代理重试失败.*\n.*Failed to connect/);
  assert.match(messages[0], /Connection was reset/);
  done();
});

test("no second fallback if the earlier read already used the proxy", () => {
  const { options, done } = fixture(
    [[...http, ...read], reset],
    [[...http, ...proxy, ...read], remoteMain()],
    [[...http, ...proxy, ...dryRun], reset],
  );
  assert.throws(() => updatePersonalMain(base, candidate, options), /dry-run失败.*\n.*Connection was reset/);
  done();
});

test("authorization failure during dry-run does not trigger a proxy retry", () => {
  const { options, done } = fixture(
    [[...http, ...read], remoteMain()],
    [[...http, ...dryRun], gitError("fatal: The requested URL returned error: 403")],
  );
  assert.throws(() => updatePersonalMain(base, candidate, options), /403/);
  done();
});

test("a changed remote main stops before dry-run", () => {
  const { options, done } = fixture([[...http, ...read], remoteMain("c".repeat(40))]);
  assert.throws(() => updatePersonalMain(base, candidate, options), /远端 main 已变化/);
  done();
});

test("an unexpected push destination stops before any network command", () => {
  updateDestinationCheck(`${fork}\nhttps://github.com/BigPizzaV3/CodexPlusPlus.git`);
  updateDestinationCheck("https://github.com/BigPizzaV3/CodexPlusPlus.git");
});

function updateDestinationCheck(destination) {
  assert.throws(() => updatePersonalMain(base, candidate, {
    runGit(args) {
      assert.deepEqual(args, ["remote", "get-url", "--push", "--all", "fork"]);
      return ok(destination);
    },
  }), /fork 必须只配置个人仓库/);
}

test("an interrupted applied push reads back the ref without sending another push", () => {
  const { options, messages, done } = fixture(
    [[...http, ...read], remoteMain()],
    [[...http, ...dryRun], ok()],
    [[...http, ...push], reset],
    [[...http, ...read], remoteMain(candidate)],
  );
  updatePersonalMain(base, candidate, { ...options, apply: true });
  assert.match(messages.at(-2), /正式推送失败.*\n.*Connection was reset/);
  assert.match(messages.at(-1), /已核验远端 main/);
  done();
});
