// P1 review B2: an HTML 500 (Cloudflare's own error page) is not a lapse. The sync
// reports "failed", shows no banner, and the scheduler keeps its 1m, 5m, 15m backoff.
// Runs the real module with fake browser globals and mocked timers (its own process, so
// the module's scheduler state is fresh).
import { test, mock } from "node:test";
import assert from "node:assert/strict";

import { MemoryStorage } from "../../app/static/js/profile/store.js";

const flush = async (done = () => false) => {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise((resolve) => setImmediate(resolve));
};

test("an HTML 500 keeps the retry backoff going and never shows the banner", async () => {
  const storage = new MemoryStorage();
  const calls = [];
  const banner = { hidden: true };
  globalThis.window = { localStorage: storage };
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
  globalThis.addEventListener = () => {};
  globalThis.document = { visibilityState: "visible", getElementById: (id) => (id === "signin-banner" ? banner : null), addEventListener: () => {} };
  globalThis.fetch = async (url, init = {}) => {
    calls.push(String(url).startsWith("/manifest") ? "probe" : init.method);
    return { type: "basic", ok: false, status: 500, headers: { get: () => "text/html; charset=utf-8" } };
  };
  mock.timers.enable({ apis: ["setTimeout"] });
  const { startSync } = await import("../../app/static/js/interests-sync.js");

  startSync(0);
  mock.timers.tick(0);
  await flush(() => calls.length >= 1);
  assert.deepEqual(calls, ["PUT"]);
  mock.timers.tick(60_000); // the first backoff step
  await flush(() => calls.length >= 2);
  assert.deepEqual(calls, ["PUT", "PUT"], "retried after a minute");
  mock.timers.tick(5 * 60_000);
  await flush(() => calls.length >= 3);
  assert.deepEqual(calls, ["PUT", "PUT", "PUT"], "and again after five");
  assert.equal(banner.hidden, true);
  mock.timers.reset();
});
