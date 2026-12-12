// P1-1: a lapsed Cloudflare Access session must say so, and nothing else may (P1 review
// B1, B2, S1, S3, S4, S7, N3, N4, N9). lapseSign over every shape (fake Response
// objects), the probe that confirms a "maybe", the banner and its button, and each call
// site: the interests sync, the Jev client, watchedFetch, the functions' 503 when the
// Access certs cannot be read, the service worker's pool path and navigation fallback,
// and sw-register.js.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import {
  checkLapse, confirmLapse, isAccessLapse, isLapseFetchError, lapseSign, reportLapse, resetLapse, trustedTransport, watchedFetch,
  UNSURE_TEXT,
} from "../../app/static/js/access-lapse.js";
import { syncInterests, SYNC_KEY } from "../../app/static/js/interests-sync.js";
import { askJev } from "../../app/static/js/jev/client.js";
import { MemoryStorage } from "../../app/static/js/profile/store.js";
import { handle as interestsHandle } from "../../functions/api/interests.js";
import { handle as jevHandle } from "../../functions/api/jev.js";

const ORIGIN = "https://almanac.example";
const html = { get: (n) => (n.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null) };
const json = { get: (n) => (n.toLowerCase() === "content-type" ? "application/json" : null) };

const SURE = {
  opaqueredirect: { type: "opaqueredirect", ok: false, status: 0 },
  crossOriginRedirect: { type: "basic", ok: true, status: 200, redirected: true, url: "https://team.cloudflareaccess.com/login" },
};
const MAYBE = {
  s401: { type: "basic", ok: false, status: 401, headers: json, json: async () => ({}) },
  s403: { type: "basic", ok: false, status: 403, headers: json, json: async () => ({ error: "same origin only" }) },
  loginHtml: { type: "basic", ok: true, status: 200, headers: html, json: async () => { throw new SyntaxError("html"); } },
};
const NEVER = {
  s500html: { type: "basic", ok: false, status: 500, headers: html, json: async () => { throw new SyntaxError("html"); } },
  s502html: { type: "basic", ok: false, status: 502, headers: html },
  s503: { type: "basic", ok: false, status: 503, headers: json, json: async () => ({ reason: "auth_unavailable" }) },
  s404html: { type: "basic", ok: false, status: 404, headers: html },
};
const FINE = { type: "basic", ok: true, status: 200, headers: json, redirected: false, url: `${ORIGIN}/api/interests`, json: async () => ({}) };
const PROBE = {
  lapse: async () => SURE.opaqueredirect,
  throws: async () => { throw new TypeError("offline"); },
  fine: async () => ({ type: "basic", ok: true, status: 200, redirected: false, url: `${ORIGIN}/manifest.webmanifest` }),
};

function fakePage(href = `${ORIGIN}/profile`) {
  const link = { handlers: {}, addEventListener(t, f) { this.handlers[t] = f; } };
  const text = { nodeType: 3, nodeValue: "Your sign-in has expired. " };
  const banner = { hidden: true, firstChild: text };
  const assigned = [];
  const reloads = [];
  const u = new URL(href);
  globalThis.location = { origin: u.origin, href, protocol: u.protocol, hostname: u.hostname, assign: (x) => assigned.push(x), reload: () => reloads.push(href) };
  globalThis.document = { getElementById: (id) => ({ "signin-banner": banner, "signin-banner-link": link })[id] || null };
  return { banner, link, assigned, reloads, text };
}

/** A fetch for one call site: `answer` for the site's own URL, `probe` for the manifest. */
function siteFetch(answer, probe = PROBE.fine) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith("/manifest.webmanifest")) { calls.push("probe"); return probe(url, init); }
    calls.push(init.method || "GET");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fetchImpl, calls };
}

beforeEach(() => {
  resetLapse();
  delete globalThis.document;
  delete globalThis.location;
});

test("lapseSign: sure, maybe and never shapes; a 5xx never counts, HTML only on a 2xx", () => {
  fakePage();
  for (const [name, shape] of Object.entries(SURE)) assert.equal(lapseSign(shape, { expectJson: true }), "sure", name);
  for (const [name, shape] of Object.entries(MAYBE)) assert.equal(lapseSign(shape, { expectJson: true }), "maybe", name);
  for (const [name, shape] of Object.entries(NEVER)) assert.equal(lapseSign(shape, { expectJson: true }), "", name);
  assert.equal(lapseSign(FINE, { expectJson: true }), "");
  assert.equal(lapseSign(null), "");
  assert.equal(lapseSign(MAYBE.loginHtml), "", "HTML only counts where JSON was expected");
  assert.equal(lapseSign({ ok: true, status: 200, redirected: true, url: `${ORIGIN}/profile` }), "", "same-origin redirect");
  assert.equal(isAccessLapse(SURE.opaqueredirect), true);
  assert.equal(isAccessLapse(MAYBE.s403), false, "a 403 alone is never sure");
});

test("isLapseFetchError: a TypeError while online only", () => {
  assert.equal(isLapseFetchError(new TypeError("Failed to fetch"), true), true);
  assert.equal(isLapseFetchError(new TypeError("Failed to fetch"), false), false);
  assert.equal(isLapseFetchError(new Error("x"), true), false);
  assert.equal(isLapseFetchError(new DOMException("timed out", "AbortError"), true), false, "a timeout is not a lapse");
});

test("B1: the button reloads, also on a hash URL (no fragment-only assign); shown once; no page, no throw", () => {
  assert.equal(reportLapse(), false);
  const { banner, link, assigned, reloads } = fakePage(`${ORIGIN}/#home`);
  assert.equal(reportLapse(), true);
  assert.equal(banner.hidden, false);
  assert.equal(reportLapse(), false, "once per page");
  link.handlers.click();
  assert.deepEqual(reloads, [`${ORIGIN}/#home`]);
  assert.deepEqual(assigned, []);
});

test("S4: https and loopback keep the Access wording; a plain http page (a portal could forge) gets the neutral one", () => {
  assert.equal(trustedTransport({ protocol: "https:", hostname: "almanac.example" }), true);
  assert.equal(trustedTransport({ protocol: "http:", hostname: "127.0.0.1" }), true);
  assert.equal(trustedTransport({ protocol: "http:", hostname: "localhost" }), true);
  assert.equal(trustedTransport({ protocol: "http:", hostname: "192.168.1.20" }), false);
  let page = fakePage(`${ORIGIN}/`);
  reportLapse();
  assert.equal(page.text.nodeValue, "Your sign-in has expired. ");
  resetLapse();
  page = fakePage("http://192.168.1.20:8000/");
  reportLapse();
  assert.equal(page.text.nodeValue, UNSURE_TEXT);
  assert.equal(UNSURE_TEXT, "Can't reach Almanac. ");
  assert.equal(page.link.textContent, "Try again", "the button reads right after the neutral wording");
  resetLapse();
  page = fakePage(`${ORIGIN}/`);
  reportLapse();
  assert.equal(page.link.textContent, undefined, "the Access wording keeps the markup's button text");
});

test("S4: on https a captive portal makes the fetch and the probe throw (TLS), so no banner", async () => {
  const { banner } = fakePage();
  const { fetchImpl, calls } = siteFetch(new TypeError("Failed to fetch"), PROBE.throws);
  await assert.rejects(watchedFetch("source-catalog.json", {}, { fetchImpl }), TypeError);
  assert.equal(await confirmLapse({ fetchImpl, online: true }), false);
  assert.equal(banner.hidden, true);
  assert.ok(calls.includes("probe"));
});

// --- the interests sync ---

for (const [name, shape] of Object.entries(SURE)) {
  test(`interests sync, ${name}: signed_out without a probe, banner shown, nothing stored as sent`, async () => {
    const { banner } = fakePage();
    const storage = new MemoryStorage();
    const { fetchImpl, calls } = siteFetch(shape);
    assert.equal(await syncInterests({ storage, fetchImpl }), "signed_out");
    assert.equal(banner.hidden, false);
    assert.equal(storage.getItem(SYNC_KEY), null, "the edit is kept for after sign-in");
    assert.deepEqual(calls, ["PUT"]);
  });
}

for (const [name, shape] of Object.entries(MAYBE)) {
  test(`interests sync, ${name}: confirmed by the probe is signed_out; refused by it is failed with no banner (S1)`, async () => {
    let page = fakePage();
    let site = siteFetch(shape, PROBE.lapse);
    assert.equal(await syncInterests({ storage: new MemoryStorage(), fetchImpl: site.fetchImpl }), "signed_out");
    assert.deepEqual(site.calls, ["PUT", "probe"]);
    assert.equal(page.banner.hidden, false);
    resetLapse();
    page = fakePage();
    site = siteFetch(shape, PROBE.fine);
    const storage = new MemoryStorage();
    assert.equal(await syncInterests({ storage, fetchImpl: site.fetchImpl }), "failed");
    assert.equal(page.banner.hidden, true);
    assert.equal(storage.getItem(SYNC_KEY), null);
  });
}

for (const [name, shape] of Object.entries(NEVER)) {
  test(`B2: interests sync, ${name}: failed (kept for the retry), no probe, no banner`, async () => {
    const { banner } = fakePage();
    const { fetchImpl, calls } = siteFetch(shape, PROBE.lapse);
    assert.equal(await syncInterests({ storage: new MemoryStorage(), fetchImpl }), "failed");
    assert.deepEqual(calls, ["PUT"]);
    assert.equal(banner.hidden, true);
  });
}

test("interests sync: a sure lapse on the work-rules GET reports signed_out; a 500 there does not", async () => {
  const { banner } = fakePage();
  const adopt = async () => null;
  const sure = siteFetch(SURE.opaqueredirect, PROBE.fine);
  let r = await syncInterests({ storage: new MemoryStorage(), fetchImpl: sure.fetchImpl, adopt });
  assert.equal(r, "signed_out");
  assert.equal(banner.hidden, false);
  assert.deepEqual(sure.calls, ["GET"], "sure: no probe");
  resetLapse();
  const offline = fakePage();
  r = await syncInterests({ storage: new MemoryStorage(), fetchImpl: siteFetch(new TypeError("Failed to fetch"), PROBE.fine).fetchImpl, adopt });
  assert.equal(r, "failed");
  assert.equal(offline.banner.hidden, true);
  resetLapse();
  const page = fakePage();
  r = await syncInterests({ storage: new MemoryStorage(), fetchImpl: siteFetch(NEVER.s500html, PROBE.lapse).fetchImpl, adopt });
  assert.equal(r, "failed");
  assert.equal(page.banner.hidden, true);
});

test("interests sync: onLapse is injectable and called once", async () => {
  let n = 0;
  await syncInterests({ storage: new MemoryStorage(), fetchImpl: siteFetch(MAYBE.s401, PROBE.lapse).fetchImpl, onLapse: () => { n++; } });
  assert.equal(n, 1);
});

// --- the Jev client ---

for (const [name, shape] of Object.entries(SURE)) {
  test(`jev client, ${name}: signed_out and the banner`, async () => {
    const { banner } = fakePage();
    let probed = 0;
    await assert.rejects(askJev({}, [], { fetchImpl: async () => shape, online: true, probeImpl: async () => { probed++; return PROBE.fine(); } }), (e) => e.kind === "signed_out");
    assert.equal(banner.hidden, false);
    assert.equal(probed, 0, "a sure lapse sends no probe");
  });
}

for (const [name, shape] of Object.entries(MAYBE)) {
  test(`jev client, ${name}: signed_out only when the probe confirms, else no_answer and no banner`, async () => {
    let page = fakePage();
    await assert.rejects(askJev({}, [], { fetchImpl: async () => shape, online: true, probeImpl: PROBE.lapse }), (e) => e.kind === "signed_out");
    assert.equal(page.banner.hidden, false);
    resetLapse();
    page = fakePage();
    await assert.rejects(askJev({}, [], { fetchImpl: async () => shape, online: true, probeImpl: PROBE.fine }), (e) => e.kind === "no_answer");
    assert.equal(page.banner.hidden, true);
  });
}

test("jev client N3: the POST does not follow redirects; a JSON-typed 200 that fails to parse is no_answer with no probe", async () => {
  const { banner } = fakePage();
  const seen = [];
  let probed = 0;
  const broken = { type: "basic", ok: true, status: 200, headers: json, json: async () => { throw new SyntaxError("bad"); } };
  await assert.rejects(askJev({}, [], { fetchImpl: async (u, o) => { seen.push(o); return broken; }, online: true, probeImpl: async () => { probed++; return SURE.opaqueredirect; } }), (e) => e.kind === "no_answer");
  assert.equal(seen[0].redirect, "manual");
  assert.equal(probed, 0);
  assert.equal(banner.hidden, true);
});

test("jev client: a 503 auth_unavailable (S1) and an HTML 500 (B2) are no_answer, no banner", async () => {
  const { banner } = fakePage();
  await assert.rejects(askJev({}, [], { fetchImpl: async () => NEVER.s503, online: true, probeImpl: PROBE.lapse }), (e) => e.kind === "no_answer" && e.reason === "auth_unavailable");
  await assert.rejects(askJev({}, [], { fetchImpl: async () => NEVER.s500html, online: true, probeImpl: PROBE.lapse }), (e) => e.kind === "no_answer");
  assert.equal(banner.hidden, true);
});

test("jev client: TypeError plus a lapse probe is no_answer with the banner; a throwing or 200 probe shows nothing; offline never probes", async () => {
  const typeError = async () => { throw new TypeError("Failed to fetch"); };
  let page = fakePage();
  await assert.rejects(askJev({}, [], { fetchImpl: typeError, online: true, probeImpl: PROBE.lapse }), (e) => e.kind === "no_answer");
  assert.equal(page.banner.hidden, false);
  for (const name of ["throws", "fine"]) {
    resetLapse();
    page = fakePage();
    await assert.rejects(askJev({}, [], { fetchImpl: typeError, online: true, probeImpl: PROBE[name] }), (e) => e.kind === "no_answer");
    assert.equal(page.banner.hidden, true, name);
  }
  resetLapse();
  page = fakePage();
  let probed = 0;
  await assert.rejects(askJev({}, [], { fetchImpl: typeError, online: false, probeImpl: async () => { probed++; return SURE.opaqueredirect; } }), (e) => e.kind === "offline");
  assert.equal(probed, 0);
  assert.equal(page.banner.hidden, true);
});

// --- confirmLapse, checkLapse, watchedFetch ---

test("confirmLapse: probes a cache-busted manifest URL with redirects not followed; N4: not again once shown", async () => {
  const { banner } = fakePage();
  const seen = [];
  const fetchImpl = async (u, o) => { seen.push([u, o]); return MAYBE.s403; };
  assert.equal(await confirmLapse({ fetchImpl, online: true, now: () => 7 }), true);
  assert.equal(seen[0][0], "/manifest.webmanifest?probe=7");
  assert.equal(seen[0][1].redirect, "manual");
  assert.equal(seen[0][1].cache, "no-store");
  assert.equal(banner.hidden, false);
  assert.equal(await confirmLapse({ fetchImpl, online: true }), true);
  assert.equal(seen.length, 1, "no second probe once the banner is up");
});

test("confirmLapse: a throwing probe, a 200 probe, a 500 probe or offline show nothing", async () => {
  for (const [name, fetchImpl, online] of [["throws", PROBE.throws, true], ["fine", PROBE.fine, true], ["500", async () => NEVER.s502html, true], ["offline", PROBE.lapse, false]]) {
    resetLapse();
    const { banner } = fakePage();
    assert.equal(await confirmLapse({ fetchImpl, online }), false, name);
    assert.equal(banner.hidden, true, name);
  }
});

test("checkLapse: sure reports at once, maybe probes, never does nothing", async () => {
  const { fetchImpl, calls } = siteFetch(null, PROBE.lapse);
  let n = 0;
  const report = () => { n++; };
  assert.equal(await checkLapse(SURE.opaqueredirect, { fetchImpl, online: true, report }), true);
  assert.equal(await checkLapse(MAYBE.s401, { fetchImpl, online: true, report }), true);
  assert.equal(await checkLapse(NEVER.s500html, { expectJson: true, fetchImpl, online: true, report }), false);
  assert.equal(n, 2);
  assert.deepEqual(calls, ["probe"]);
});

test("N9 watchedFetch: hands back the response unchanged and raises the banner for a lapse shape", async () => {
  const { banner } = fakePage();
  const response = await watchedFetch("profile.schema.json", {}, { fetchImpl: async () => SURE.opaqueredirect });
  assert.equal(response, SURE.opaqueredirect);
  await new Promise((r) => setImmediate(r));
  assert.equal(banner.hidden, false);
});

test("NS3 watchedFetch: a maybe answer is probed through the injected fetch, and only a lapse probe shows the banner", async () => {
  for (const [probe, shown] of [[PROBE.lapse, false], [PROBE.fine, true]]) {
    resetLapse();
    const { banner } = fakePage();
    const site = siteFetch(MAYBE.s403, probe);
    const response = await watchedFetch("source-catalog.json", {}, { fetchImpl: site.fetchImpl });
    assert.equal(response, MAYBE.s403);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(site.calls, ["GET", "probe"]);
    assert.equal(banner.hidden, shown);
  }
});

test("NS3 watchedFetch: a TypeError while online is probed through the injected fetch, and rethrown", async () => {
  for (const [probe, shown] of [[PROBE.lapse, false], [PROBE.throws, true]]) {
    resetLapse();
    const { banner } = fakePage();
    const site = siteFetch(new TypeError("Failed to fetch"), probe);
    await assert.rejects(watchedFetch("source-catalog.json", {}, { fetchImpl: site.fetchImpl }), TypeError);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(site.calls, ["GET", "probe"]);
    assert.equal(banner.hidden, shown);
  }
});

test("N4: concurrent maybes share one probe; each caller's own report runs once", async () => {
  fakePage();
  let probes = 0;
  const fetchImpl = async () => { probes++; await new Promise((r) => setImmediate(r)); return SURE.opaqueredirect; };
  const reports = [];
  const results = await Promise.all([
    checkLapse(MAYBE.s401, { fetchImpl, online: true, report: () => reports.push("a") }),
    checkLapse(MAYBE.s403, { fetchImpl, online: true, report: () => reports.push("b") }),
    confirmLapse({ fetchImpl, online: true }),
  ]);
  assert.deepEqual(results, [true, true, true]);
  assert.equal(probes, 1);
  assert.deepEqual(reports, ["a", "b"]);
  assert.equal(await confirmLapse({ fetchImpl, online: true, report: () => reports.push("c") }), true, "already shown: true whatever report was passed");
  assert.equal(probes, 1);
});

// --- S1: the functions answer 503, not 403, when the Access certs cannot be read ---

const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const TOKEN = `${enc({ alg: "RS256", kid: "k1" })}.${enc({ email: "a@b.c" })}.c2ln`;
const failingCerts = async () => ({ ok: false, status: 500, json: async () => ({}) });

test("S1: /api/interests and /api/jev answer 503 auth_unavailable when the certs fetch fails; a bad token stays 403", async () => {
  const req = (path) => new Request(`${ORIGIN}${path}`, { headers: { "cf-access-jwt-assertion": TOKEN } });
  const env = { ACCESS_TEAM_DOMAIN: "team.example.cloudflareaccess.com", ACCESS_AUD: "aud", INTERESTS: { get: async () => null } };
  for (const [name, answer] of [
    ["interests", await interestsHandle(req("/api/interests"), env, { fetch: failingCerts })],
    ["jev", await jevHandle(req("/api/jev"), env, { fetch: failingCerts })],
    ["getKeys throws", await interestsHandle(req("/api/interests"), env, { getKeys: async () => { throw new Error("certs down"); } })],
  ]) {
    assert.equal(answer.status, 503, name);
    assert.equal((await answer.json()).reason, "auth_unavailable", name);
  }
  const refused = await interestsHandle(req("/api/interests"), env, { getKeys: async () => [] });
  assert.equal(refused.status, 403);
});

// --- The service worker, run from the real template with the routes inlined. ---

function loadWorker({ fetchImpl, cached, reservedAfter = 0 }) {
  const routes = readFileSync(new URL("../../app/static/js/sw-routes.js", import.meta.url), "utf8").replace(/^export\s+/gm, "");
  const src = readFileSync(new URL("../../app/sw_template.js", import.meta.url), "utf8")
    .replace("@@SW_ROUTES@@", routes).replace("@@CACHE_VERSION@@", "t").replace("@@PRECACHE_URLS@@", "[]");
  const handlers = {};
  const posted = [];
  const toLoading = [];
  const waits = [];
  const store = new Map(Object.entries(cached || {}));
  const cache = { match: async (r) => store.get(typeof r === "string" ? r : r.url), put: async (k, v) => store.set(typeof k === "string" ? k : k.url, v), delete: async () => true };
  let asked = 0;
  vm.runInNewContext(src, {
    self: {
      location: { origin: ORIGIN },
      addEventListener: (t, f) => { handlers[t] = f; },
      clients: {
        matchAll: async () => [{ postMessage: (m) => posted.push(m) }],
        // the loading page's reserved client: not there for the first `reservedAfter` asks
        get: async (id) => (id === "loading" && asked++ >= reservedAfter ? { postMessage: (m) => toLoading.push(m) } : undefined),
      },
    },
    caches: { open: async () => cache, match: async () => undefined, keys: async () => [] },
    fetch: fetchImpl, Response, Request, URL, Promise, setTimeout, clearTimeout, Date,
  });
  const run = async (request, extra = {}) => {
    let answer;
    handlers.fetch({ request, respondWith: (p) => { answer = p; }, waitUntil: (p) => waits.push(p), ...extra });
    const result = await answer;
    await Promise.all(waits);
    return result;
  };
  return { run, posted, toLoading, store };
}

const get = (path, extra = {}) => ({ url: `${ORIGIN}${path}`, method: "GET", destination: "", mode: "cors", ...extra });
const cachedPool = new Response('{"cached":true}', { headers: { "content-type": "application/json" } });

for (const path of ["/pool.json", "/jev.json", "/reserve/tech.json"]) {
  for (const [name, answer, confirm] of [
    ["opaqueredirect", { type: "opaqueredirect", ok: false, status: 0, redirected: false }, false],
    ["redirected", { type: "basic", ok: true, status: 200, redirected: true, headers: html }, false],
    ["401", { type: "basic", ok: false, status: 401, redirected: false }, true],
    ["403", { type: "basic", ok: false, status: 403, redirected: false }, true],
    ["200 text/html (S2/S7)", new Response("<html>index</html>", { headers: { "content-type": "text/html" } }), true],
  ]) {
    test(`service worker ${path}, ${name}: serves the cached copy, never caches the answer, posts access-lapse confirm=${confirm}`, async () => {
      const { run, posted, store } = loadWorker({ fetchImpl: async () => answer, cached: { [`${ORIGIN}${path}`]: cachedPool } });
      assert.equal(await run(get(path)), cachedPool);
      assert.equal(store.get(`${ORIGIN}${path}`), cachedPool, "the good copy is kept");
      assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ type: "access-lapse", confirm }]);
    });
  }
}

test("service worker pool: a 500 HTML answer passes through uncached with no lapse message (B2); JSON is cached", async () => {
  const err = new Response("<html>500</html>", { status: 500, headers: { "content-type": "text/html" } });
  let w = loadWorker({ fetchImpl: async () => err, cached: { [`${ORIGIN}/pool.json`]: cachedPool } });
  assert.equal((await w.run(get("/pool.json"))).status, 500);
  assert.equal(w.posted.length, 0);
  assert.equal(w.store.get(`${ORIGIN}/pool.json`), cachedPool);
  const fresh = new Response('{"fresh":1}', { headers: { "content-type": "application/json" } });
  w = loadWorker({ fetchImpl: async () => fresh, cached: {} });
  assert.equal(await w.run(get("/pool.json")), fresh);
  assert.ok(w.store.get(`${ORIGIN}/pool.json`));
});

test("service worker pool: a plain network failure serves the cache without a lapse message", async () => {
  const { run, posted } = loadWorker({ fetchImpl: async () => { throw new TypeError("offline"); }, cached: { [`${ORIGIN}/pool.json`]: cachedPool } });
  assert.equal(await run(get("/pool.json")), cachedPool);
  assert.equal(posted.length, 0);
});

test("S3: a 403 navigation serves the cached page and the message reaches the page being loaded (resultingClientId)", async () => {
  const page = new Response("<html>cached</html>");
  const nav = { url: `${ORIGIN}/`, method: "GET", destination: "document", mode: "navigate" };
  let w = loadWorker({ fetchImpl: async () => new Response("denied", { status: 403 }), cached: { [`${ORIGIN}/`]: page }, reservedAfter: 2 });
  const served = await w.run(nav, { resultingClientId: "loading" });
  assert.equal(await served.text(), "<html>cached</html>");
  assert.deepEqual(JSON.parse(JSON.stringify(w.toLoading)), [{ type: "access-lapse", confirm: true }]);
  assert.equal(w.posted.length, 0, "not only the already open pages");
  w = loadWorker({ fetchImpl: async () => new Response("<html>fresh</html>"), cached: { [`${ORIGIN}/`]: page } });
  assert.equal(await (await w.run(nav, { resultingClientId: "loading" })).text(), "<html>fresh</html>");
  assert.equal(w.toLoading.length + w.posted.length, 0);
});

// --- sw-register.js passes the worker's message on ---

test("sw-register: access-lapse loads access-lapse.js; confirm=true probes, otherwise reports; startMessages is called", async () => {
  const src = readFileSync(new URL("../../app/static/js/sw-register.js", import.meta.url), "utf8");
  const on = {};
  const imports = [];
  let started = 0;
  vm.runInNewContext(src.replace(/import\(/g, "__imp("), {
    navigator: { serviceWorker: { addEventListener: (t, f) => { on[t] = f; }, register: () => Promise.resolve(), startMessages: () => { started++; } } },
    window: { addEventListener() {} },
    document: { images: [] },
    __imp: (p) => { imports.push(p); return Promise.resolve({ reportLapse: () => imports.push("reported"), confirmLapse: () => imports.push("confirmed") }); },
  });
  assert.equal(started, 1);
  on.message({ data: { type: "other" } });
  on.message({ data: null });
  assert.equal(imports.length, 0);
  on.message({ data: { type: "access-lapse", confirm: false } });
  on.message({ data: { type: "access-lapse", confirm: true } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(imports, ["./access-lapse.js", "./access-lapse.js", "reported", "confirmed"]);
});
