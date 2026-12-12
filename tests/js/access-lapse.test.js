// P1-1: a lapsed Cloudflare Access session must say so. isAccessLapse over every shape
// Access answers with (fake Response objects), the banner shown once, and each call
// site: the interests sync, the Jev client, the service worker's pool path and
// navigation fallback with sw-register.js, spend-view-style GETs.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { confirmLapse, isAccessLapse, isLapseFetchError, reportLapse, resetLapse } from "../../app/static/js/access-lapse.js";
import { syncInterests, SYNC_KEY } from "../../app/static/js/interests-sync.js";
import { askJev } from "../../app/static/js/jev/client.js";
import { MemoryStorage } from "../../app/static/js/profile/store.js";

const ORIGIN = "https://almanac.example";
const html = { get: (n) => (n.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null) };
const json = { get: (n) => (n.toLowerCase() === "content-type" ? "application/json" : null) };

const SHAPES = {
  opaqueredirect: { type: "opaqueredirect", ok: false, status: 0 },
  crossOriginRedirect: { type: "basic", ok: true, status: 200, redirected: true, url: "https://team.cloudflareaccess.com/login" },
  s401: { type: "basic", ok: false, status: 401 },
  s403: { type: "basic", ok: false, status: 403 },
  loginHtml: { type: "basic", ok: true, status: 200, headers: html, json: async () => { throw new SyntaxError("html"); } },
};
const FINE = { type: "basic", ok: true, status: 200, headers: json, redirected: false, url: `${ORIGIN}/api/interests`, json: async () => ({}) };

function fakePage() {
  const link = { handlers: {}, addEventListener(t, f) { this.handlers[t] = f; } };
  const banner = { hidden: true };
  const assigned = [];
  globalThis.location = { origin: ORIGIN, href: `${ORIGIN}/profile`, assign: (u) => assigned.push(u) };
  globalThis.document = { getElementById: (id) => ({ "signin-banner": banner, "signin-banner-link": link })[id] || null };
  return { banner, link, assigned };
}

beforeEach(() => {
  resetLapse();
  delete globalThis.document;
  delete globalThis.location;
});

test("isAccessLapse: true for each lapse shape, false for an ordinary answer", () => {
  fakePage();
  for (const [name, shape] of Object.entries(SHAPES)) assert.equal(isAccessLapse(shape, { expectJson: true }), true, name);
  assert.equal(isAccessLapse(FINE, { expectJson: true }), false);
  assert.equal(isAccessLapse(null), false);
  // login HTML only counts where JSON was expected (the front page is HTML)
  assert.equal(isAccessLapse(SHAPES.loginHtml), false);
  // a same-origin redirect (a trailing-slash 308) is not a lapse
  assert.equal(isAccessLapse({ ok: true, status: 200, redirected: true, url: `${ORIGIN}/profile` }), false);
});

test("isLapseFetchError: a TypeError while online only", () => {
  assert.equal(isLapseFetchError(new TypeError("Failed to fetch"), true), true);
  assert.equal(isLapseFetchError(new TypeError("Failed to fetch"), false), false);
  assert.equal(isLapseFetchError(new Error("x"), true), false);
  assert.equal(isLapseFetchError(Object.assign(new Error("aborted"), { name: "AbortError" }), true), false);
});

test("reportLapse: shows the banner once and its button reloads the same URL; no page, no throw", () => {
  assert.equal(reportLapse(), false);
  const { banner, link, assigned } = fakePage();
  assert.equal(reportLapse(), true);
  assert.equal(banner.hidden, false);
  assert.equal(reportLapse(), false, "once per page");
  link.handlers.click();
  assert.deepEqual(assigned, [`${ORIGIN}/profile`]);
});

for (const [name, shape] of Object.entries(SHAPES)) {
  test(`interests sync, ${name}: signed_out, banner shown, nothing stored as sent`, async () => {
    const { banner } = fakePage();
    const storage = new MemoryStorage();
    const calls = [];
    const result = await syncInterests({ storage, fetchImpl: async (u, o) => { calls.push(o.method); return shape; } });
    assert.equal(result, "signed_out");
    assert.equal(banner.hidden, false);
    assert.equal(storage.getItem(SYNC_KEY), null, "the edit is kept for after sign-in");
    assert.deepEqual(calls, ["PUT"]);
  });
}

test("interests sync: a lapse on the work-rules GET also reports signed_out; a plain failure stays failed", async () => {
  const { banner } = fakePage();
  const adopt = async () => null;
  let r = await syncInterests({ storage: new MemoryStorage(), fetchImpl: async () => SHAPES.opaqueredirect, adopt });
  assert.equal(r, "signed_out");
  assert.equal(banner.hidden, false);
  resetLapse();
  r = await syncInterests({ storage: new MemoryStorage(), fetchImpl: async () => ({ ok: false, status: 500, headers: json }) });
  assert.equal(r, "failed");
  r = await syncInterests({ storage: new MemoryStorage(), fetchImpl: async () => { throw new TypeError("offline"); } });
  assert.equal(r, "failed");
});

test("interests sync: onLapse is injectable and called once", async () => {
  let n = 0;
  await syncInterests({ storage: new MemoryStorage(), fetchImpl: async () => SHAPES.s401, onLapse: () => { n++; } });
  assert.equal(n, 1);
});

for (const [name, shape] of Object.entries(SHAPES)) {
  test(`jev client, ${name}: signed_out and the banner (the old redirected test was dead)`, async () => {
    const { banner } = fakePage();
    await assert.rejects(askJev({}, [], { fetchImpl: async () => shape, online: true }), (e) => e.kind === "signed_out");
    assert.equal(banner.hidden, false);
  });
}

const typeError = async () => { throw new TypeError("Failed to fetch"); };
const probes = {
  lapse: async () => SHAPES.opaqueredirect,
  throws: async () => { throw new TypeError("offline"); },
  fine: async () => ({ type: "basic", ok: true, status: 200, redirected: false, url: `${ORIGIN}/manifest.webmanifest` }),
};

test("jev client: TypeError plus a lapse probe is no_answer with the banner", async () => {
  const { banner } = fakePage();
  await assert.rejects(askJev({}, [], { fetchImpl: typeError, online: true, probeImpl: probes.lapse }), (e) => e.kind === "no_answer");
  assert.equal(banner.hidden, false);
});

test("jev client: TypeError plus a throwing probe, or a 200 probe, shows nothing; offline never probes", async () => {
  for (const name of ["throws", "fine"]) {
    resetLapse();
    const { banner } = fakePage();
    await assert.rejects(askJev({}, [], { fetchImpl: typeError, online: true, probeImpl: probes[name] }), (e) => e.kind === "no_answer");
    assert.equal(banner.hidden, true, name);
  }
  resetLapse();
  const { banner } = fakePage();
  let probed = 0;
  await assert.rejects(askJev({}, [], { fetchImpl: typeError, online: false, probeImpl: async () => { probed++; return SHAPES.s401; } }), (e) => e.kind === "offline");
  assert.equal(probed, 0);
  assert.equal(banner.hidden, true);
});

test("confirmLapse: probes a cache-busted manifest URL with redirects not followed", async () => {
  const { banner } = fakePage();
  const seen = [];
  assert.equal(await confirmLapse({ fetchImpl: async (u, o) => { seen.push([u, o]); return SHAPES.s403; }, online: true, now: () => 7 }), true);
  assert.equal(seen[0][0], "/manifest.webmanifest?probe=7");
  assert.equal(seen[0][1].redirect, "manual");
  assert.equal(seen[0][1].cache, "no-store");
  assert.equal(banner.hidden, false);
});

test("confirmLapse: a throwing probe, a 200 probe or offline show nothing", async () => {
  for (const [name, fetchImpl, online] of [["throws", probes.throws, true], ["fine", probes.fine, true], ["offline", probes.lapse, false]]) {
    resetLapse();
    const { banner } = fakePage();
    assert.equal(await confirmLapse({ fetchImpl, online }), false, name);
    assert.equal(banner.hidden, true, name);
  }
});

// --- The service worker, run from the real template with the routes inlined. ---

function loadWorker({ fetchImpl, cached }) {
  const routes = readFileSync(new URL("../../app/static/js/sw-routes.js", import.meta.url), "utf8").replace(/^export\s+/gm, "");
  const src = readFileSync(new URL("../../app/sw_template.js", import.meta.url), "utf8")
    .replace("@@SW_ROUTES@@", routes).replace("@@CACHE_VERSION@@", "t").replace("@@PRECACHE_URLS@@", "[]");
  const handlers = {};
  const posted = [];
  const store = new Map(Object.entries(cached || {}));
  const cache = { match: async (r) => store.get(typeof r === "string" ? r : r.url), put: async (k, v) => store.set(typeof k === "string" ? k : k.url, v), delete: async () => true };
  vm.runInNewContext(src, {
    self: {
      location: { origin: ORIGIN },
      addEventListener: (t, f) => { handlers[t] = f; },
      clients: { matchAll: async () => [{ postMessage: (m) => posted.push(m) }] },
    },
    caches: { open: async () => cache, match: async () => undefined, keys: async () => [] },
    fetch: fetchImpl, Response, Request, URL, Promise, setTimeout, clearTimeout, Date,
  });
  const run = async (request) => {
    let answer;
    handlers.fetch({ request, respondWith: (p) => { answer = p; }, waitUntil: () => {} });
    return answer;
  };
  return { run, posted };
}

const get = (path, extra = {}) => ({ url: `${ORIGIN}${path}`, method: "GET", destination: "", mode: "cors", ...extra });
const cachedPool = new Response('{"cached":true}');

for (const path of ["/pool.json", "/jev.json", "/reserve/tech.json"]) {
  for (const [name, answer] of [
    ["opaqueredirect", { type: "opaqueredirect", ok: false, status: 0, redirected: false }],
    ["redirected", { type: "basic", ok: true, status: 200, redirected: true }],
    ["401", { type: "basic", ok: false, status: 401, redirected: false }],
    ["403", { type: "basic", ok: false, status: 403, redirected: false }],
  ]) {
    test(`service worker ${path}, ${name}: serves the cached copy and posts access-lapse`, async () => {
      const { run, posted } = loadWorker({ fetchImpl: async () => answer, cached: { [`${ORIGIN}${path}`]: cachedPool } });
      const response = await run(get(path));
      assert.equal(response, cachedPool);
      assert.equal(JSON.stringify(posted), "[{\"type\":\"access-lapse\"}]");
    });
  }
}

test("service worker pool: a plain network failure serves the cache without a lapse message", async () => {
  const { run, posted } = loadWorker({ fetchImpl: async () => { throw new TypeError("offline"); }, cached: { [`${ORIGIN}/pool.json`]: cachedPool } });
  assert.equal(await run(get("/pool.json")), cachedPool);
  assert.equal(posted.length, 0);
});

test("service worker navigation: a 403 serves the cached page and posts access-lapse; a 200 does not", async () => {
  const page = new Response("<html>cached</html>");
  const nav = { url: `${ORIGIN}/`, method: "GET", destination: "document", mode: "navigate" };
  let w = loadWorker({ fetchImpl: async () => new Response("denied", { status: 403 }), cached: { [`${ORIGIN}/`]: page } });
  const served = await w.run(nav);
  assert.equal(await served.text(), "<html>cached</html>");
  assert.equal(JSON.stringify(w.posted), "[{\"type\":\"access-lapse\"}]");
  w = loadWorker({ fetchImpl: async () => new Response("<html>fresh</html>"), cached: { [`${ORIGIN}/`]: page } });
  assert.equal(await (await w.run(nav)).text(), "<html>fresh</html>");
  assert.equal(w.posted.length, 0);
});

// --- sw-register.js passes the worker's message on to reportLapse. ---

test("sw-register: an access-lapse message loads access-lapse.js (dynamic import); other messages do not", () => {
  const src = readFileSync(new URL("../../app/static/js/sw-register.js", import.meta.url), "utf8");
  const on = {};
  const imports = [];
  vm.runInNewContext(src.replace(/import\(/g, "__imp("), {
    navigator: { serviceWorker: { addEventListener: (t, f) => { on[t] = f; }, register: () => Promise.resolve() } },
    window: { addEventListener() {} },
    document: { images: [] },
    __imp: (p) => { imports.push(p); return Promise.resolve({ reportLapse: () => imports.push("reported") }); },
  });
  on.message({ data: { type: "other" } });
  on.message({ data: null });
  assert.equal(imports.length, 0);
  on.message({ data: { type: "access-lapse" } });
  assert.equal(imports[0], "./access-lapse.js");
});
