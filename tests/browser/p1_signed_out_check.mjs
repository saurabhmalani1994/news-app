// P1-1 browser proof, run by hand (needs Chrome, so not in the node --test glob):
//   node tests/browser/p1_signed_out_check.mjs [<screenshot dir>]
// Builds the golden pool and serves it behind a gate wrapper in front of cdp.mjs's
// serve(). Gate modes: off (everything passes through); "access" (/api/* answers 401,
// every other request is a 302 to /login on a DIFFERENT origin, as Cloudflare Access
// does); "e500" (/api/* and pool.json answer Cloudflare-style HTML 500s, the rest passes);
// "forbid" (/api/* 401, everything else an HTML 403). Headless Chrome loads /#home with
// the service worker installed while ungated, then each path is triggered:
//   1. access: an interests sync (visibilitychange with the sent-marker cleared): the 401
//      is confirmed by the manifest probe and the banner shows
//   2. e500 (P1 review B2): the sync and a pool refresh meet HTML 500s: no banner, the
//      edit is not recorded as sent
//   3. access: a pool refresh through the service worker (fresh page at /#home): the
//      cached pool is still served and the banner shows (screenshot)
//   4. B1: a real mouse click on "Sign in again" on that hash URL lands on the login page
//   5. forbid (S3): a navigation answered 403 serves the cached page, and the banner
//      reaches that loading page
// The banner must read exactly "Your sign-in has expired. Sign in again". Exits 1 on any
// failure. A screenshot of the banner (pool case) is saved when a directory is given.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { launch, parseHeaders, serve, sleep } from "./cdp.mjs";
import { PYTHON } from "./python.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SHOTS = resolve(process.argv[2] || join(ROOT, "reports"));
const TEXT = "Your sign-in has expired. Sign in again";
const TMP = mkdtempSync(join(tmpdir(), "almanac-p1-"));
const dist = join(TMP, "dist");
execFileSync(PYTHON, ["-m", "app.build", "--pool", join(ROOT, "tests/fixtures/golden_pool.json"), "--out", dist], { cwd: ROOT, stdio: "ignore" });

const results = {};
let ok = true;
const check = (name, pass, detail = "") => { results[name] = { pass: Boolean(pass), detail }; ok &&= Boolean(pass); };

const json = (req, res, own) => res.writeHead(200, { ...own, "content-type": "application/json" }).end("{}");
const inner = await serve(dist, parseHeaders(readFileSync(join(dist, "_headers"), "utf-8")), { "/api/interests": json });
const innerPort = new URL(inner.origin).port;

const login = createServer((req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<title>Gate login</title><p>Sign in</p>")).listen(0, "127.0.0.1");
await new Promise((r) => login.on("listening", r));
const loginOrigin = `http://localhost:${login.address().port}`; // another host name: another origin

let lapsed = false; // false, "access", "e500" or "forbid"
const ERROR_PAGE = "<!doctype html><title>Error 500</title><p>Internal server error</p>";
const front = createServer((req, res) => {
  if (lapsed === "e500" && (req.url.startsWith("/api/") || req.url.startsWith("/pool.json"))) {
    res.writeHead(500, { "content-type": "text/html; charset=utf-8" }).end(ERROR_PAGE);
    return;
  }
  if (lapsed === "access" || lapsed === "forbid") {
    if (req.url.startsWith("/api/")) { res.writeHead(401, { "content-type": "application/json" }).end("{}"); return; }
    if (lapsed === "forbid") { res.writeHead(403, { "content-type": "text/html" }).end("<title>Forbidden</title>"); return; }
    res.writeHead(302, { location: `${loginOrigin}/login` }).end();
    return;
  }
  const up = httpRequest({ host: "127.0.0.1", port: innerPort, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  req.pipe(up);
}).listen(0, "127.0.0.1");
await new Promise((r) => front.on("listening", r));
const origin = `http://127.0.0.1:${front.address().port}`;

const chrome = await launch("p1-signed-out");
const { send, evaluate } = chrome;
await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 780, deviceScaleFactor: 3, mobile: true });

async function until(expr, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await evaluate(expr)) return true; } catch { /* page is navigating */ }
    await sleep(150);
  }
  return false;
}
const bannerState = `(() => { const b = document.getElementById("signin-banner"); return b && !b.hidden ? b.textContent : ""; })()`;

try {
  await send("Page.navigate", { url: `${origin}/#home` });
  await until(`document.readyState === "complete"`);
  check("sw installed and in control", await until(`navigator.serviceWorker.ready.then(() => Boolean(navigator.serviceWorker.controller))`, 15000));
  check("initial sync sent while ungated", await until(`localStorage.getItem("almanac.interests.sync.v1") !== null`, 12000));
  check("banner hidden while signed in", (await evaluate(`document.getElementById("signin-banner").hidden`)) === true);
  await evaluate(`fetch("/pool.json").then((r) => r.status)`); // fills the worker's pool cache

  // 1. interests sync
  lapsed = "access";
  await evaluate(`localStorage.removeItem("almanac.interests.sync.v1"); document.dispatchEvent(new Event("visibilitychange")); true`);
  check("sync: banner visible with the exact text", await until(`${bannerState} === ${JSON.stringify(TEXT)}`, 8000), await evaluate(bannerState));
  check("sync: edit kept, not recorded as sent", (await evaluate(`localStorage.getItem("almanac.interests.sync.v1")`)) === null);

  // 2. HTML 500s are not a lapse (B2)
  lapsed = false;
  await send("Page.navigate", { url: `${origin}/?step=2#home` }); // a query: a real load, not a fragment move
  await until(`document.readyState === "complete" && Boolean(navigator.serviceWorker.controller)`, 15000);
  lapsed = "e500";
  await evaluate(`localStorage.removeItem("almanac.interests.sync.v1"); document.dispatchEvent(new Event("visibilitychange")); true`);
  const status500 = await evaluate(`fetch("/pool.json").then((r) => String(r.status))`);
  check("500: the pool's 500 passes through", status500 === "500", status500);
  await sleep(4000); // the sync's debounce and PUT
  check("500: no banner after the sync and pool meet HTML 500s", (await evaluate(`document.getElementById("signin-banner").hidden`)) === true);
  check("500: the edit is not recorded as sent", (await evaluate(`localStorage.getItem("almanac.interests.sync.v1")`)) === null);

  // 3. pool refresh through the worker, on a fresh page
  lapsed = false;
  await send("Page.navigate", { url: `${origin}/?step=3#home` }); // a query: a real load, not a fragment move
  await until(`document.readyState === "complete" && Boolean(navigator.serviceWorker.controller)`, 15000);
  check("fresh page: banner hidden again", (await evaluate(`document.getElementById("signin-banner").hidden`)) === true);
  lapsed = "access";
  const served = await evaluate(`fetch("/pool.json").then((r) => r.status + " " + r.url.endsWith("/pool.json"))`);
  check("pool: the cached pool is still served", served === "200 true", served);
  check("pool: banner visible with the exact text", await until(`${bannerState} === ${JSON.stringify(TEXT)}`, 8000), await evaluate(bannerState));
  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(join(SHOTS, "p1-signed-out.png"), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"));

  // 3b. NS2: with the reader open (z-index 2) the banner is still the top element at its button
  const tap = await evaluate(`(() => { const a = document.querySelector("#section-today a.story-link"); if (!a) return false; a.dataset.body = a.dataset.body || "p1-reader-probe"; a.click(); return true; })()`);
  check("reader: a story link was there to open", tap === true);
  check("reader: it opens", await until(`document.getElementById("reader")?.classList.contains("is-open")`, 8000));
  await sleep(400); // past the 180ms open transition
  const top = await evaluate(`(() => { const r = document.getElementById("signin-banner-link").getBoundingClientRect(); const t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return t && t.id; })()`);
  check("reader open: the banner button is the top element, not covered", top === "signin-banner-link", String(top));
  check("reader open: banner text unchanged", (await evaluate(bannerState)) === TEXT);
  writeFileSync(join(SHOTS, "p1-signed-out-reader.png"), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"));
  await evaluate(`document.querySelector(".reader-back").click()`);
  check("reader: it closes", await until(`!document.getElementById("reader").classList.contains("is-open")`, 8000));

  // 4. B1: a real click on the button, on a hash URL
  check("the page is on a hash URL", (await evaluate(`location.hash`)) === "#home");
  const box = await evaluate(`(() => { const r = document.getElementById("signin-banner-link").getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`);
  const [x, y] = JSON.parse(box);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  // (a redirect keeps the fragment, so the login URL ends in #home)
  check("the button click lands on the gate's login page", await until(`location.origin + location.pathname === ${JSON.stringify(`${loginOrigin}/login`)}`, 8000), await evaluate(`location.href`).catch(() => ""));

  // 5. S3: a 403 navigation serves the cached page and the banner reaches it
  lapsed = "forbid";
  await send("Page.navigate", { url: `${origin}/?step=5#home` }); // a query: a real load, not a fragment move
  await until(`document.readyState === "complete"`, 15000);
  check("403 navigation: the cached page is served", (await evaluate(`location.origin + " " + Boolean(document.getElementById("signin-banner"))`)) === `${origin} true`);
  check("403 navigation: banner visible on the page being loaded", await until(`${bannerState} === ${JSON.stringify(TEXT)}`, 10000), await evaluate(bannerState));
} catch (err) {
  check("no exception", false, String(err?.stack || err));
} finally {
  chrome.close();
  front.close(); login.close(); inner.close();
  rmSync(TMP, { recursive: true, force: true });
}
console.log(JSON.stringify(results, null, 2));
process.exit(ok ? 0 : 1);
