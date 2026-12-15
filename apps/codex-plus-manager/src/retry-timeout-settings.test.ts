import assert from "node:assert/strict";
import { test } from "node:test";
import * as EN from "./i18n-en.ts";

import { normalizeRetryTimeoutSettings } from "./retry-timeout-settings.ts";

test("retry and upstream timeout settings use their documented defaults", () => {
  assert.deepEqual(normalizeRetryTimeoutSettings({}), {
    protocolProxyAutoRetryMaxAttempts: 5,
    protocolProxyAutoRetryIntervalSeconds: 2,
    upstreamConnectTimeoutSecs: 5,
    upstreamStreamIdleTimeoutSecs: 300,
  });
});

test("retry count preserves zero as disabled and clamps finite values", () => {
  assert.equal(normalizeRetryTimeoutSettings({ protocolProxyAutoRetryMaxAttempts: 0 }).protocolProxyAutoRetryMaxAttempts, 0);
  assert.equal(normalizeRetryTimeoutSettings({ protocolProxyAutoRetryMaxAttempts: -1 }).protocolProxyAutoRetryMaxAttempts, 0);
  assert.equal(normalizeRetryTimeoutSettings({ protocolProxyAutoRetryMaxAttempts: 999 }).protocolProxyAutoRetryMaxAttempts, 20);
  assert.equal(normalizeRetryTimeoutSettings({ protocolProxyAutoRetryMaxAttempts: Number.NaN }).protocolProxyAutoRetryMaxAttempts, 5);
});

test("connect timeout allows zero while stream idle timeout remains within 30..3600 seconds", () => {
  assert.equal(normalizeRetryTimeoutSettings({ upstreamConnectTimeoutSecs: 0 }).upstreamConnectTimeoutSecs, 0);
  assert.equal(normalizeRetryTimeoutSettings({ upstreamConnectTimeoutSecs: 999 }).upstreamConnectTimeoutSecs, 300);
  assert.equal(normalizeRetryTimeoutSettings({ upstreamStreamIdleTimeoutSecs: 0 }).upstreamStreamIdleTimeoutSecs, 30);
  assert.equal(normalizeRetryTimeoutSettings({ upstreamStreamIdleTimeoutSecs: 9999 }).upstreamStreamIdleTimeoutSecs, 3600);
  assert.equal(normalizeRetryTimeoutSettings({ upstreamStreamIdleTimeoutSecs: Infinity }).upstreamStreamIdleTimeoutSecs, 300);
});

test("disabled connect-timeout hint uses its exact English dictionary key", () => {
  const message = "仅影响经代理和网关转发的模型请求。0 表示不单独限制建连时间，响应头超时仍有效。";
  assert.equal(
    EN.EN_PLAIN[message],
    "Applies to proxied model requests. Zero disables the separate connect timeout. The response header timeout still applies.",
  );
});
