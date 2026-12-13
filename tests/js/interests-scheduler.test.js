// P1-1: after a lapse the interests sync stops its own retries. A signed_out answer
// schedules nothing (no backoff, no visibility retry, no later edit's debounce); the
// "online" event clears that and the sync resumes. Runs the real module with fake
// browser globals and mocked timers.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

import { MemoryStorage } from "../../app/static/js/profile/store.js";

// crypto.subtle digests run off the main thread, so a fixed count of turns is not
// enough on a busy machine: turn until `done` holds (or 2000 turns pass).
const flush = async (done = () => false) => {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise((resolve) => setImmediate(resolve));
};

test("signed_out stops the scheduler until the online event", async () => {
  const storage = new MemoryStorage();
  const handlers = {};
  const puts = [];
  let lapsed = true;
  globalThis.window = { localStorage: storage };
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
  globalThis.addEventListener = (type, fn) => { handlers[`window:${type}`] = fn; };
  globalThis.document = { visibilityState: "visible", getElementById: () => null, addEventListener: (type, fn) => { handlers[`doc:${type}`] = fn; } };
  globalThis.fetch = async (url, init) => {
    puts.push(init.method);
    return lapsed ? { type: "opaqueredirect", ok: false, status: 0 } : { ok: true, status: 200, headers: { get: () => "application/json" } };
  };
  mock.timers.enable({ apis: ["setTimeout"] });
  const { startSync, scheduleSync } = await import("../../app/static/js/interests-sync.js");

  startSync(0);
  mock.timers.tick(0);
  await flush();
  assert.deepEqual(puts, ["PUT"], "the first try went out and met the lapse");

  mock.timers.tick(10 * 3_600_000); // far past any backoff step
  await flush();
  scheduleSync(0); // a later edit's debounce
  handlers["doc:visibilitychange"](); // the app comes back to the front
  mock.timers.tick(10 * 3_600_000);
  await flush();
  assert.deepEqual(puts, ["PUT"], "no timer fired after signed_out");

  lapsed = false;
  handlers["window:online"]();
  mock.timers.tick(0);
  await flush(() => storage.getItem("almanac.interests.sync.v1") !== null);
  assert.deepEqual(puts, ["PUT", "PUT"], "online clears the stop and the sync resumes");
  assert.notEqual(storage.getItem("almanac.interests.sync.v1"), null, "and is recorded as sent");
  mock.timers.reset();
});
