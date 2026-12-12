// P1-1 browser proof, run by hand (needs Chrome, so not in the node --test glob):
//   node tests/browser/p1_signed_out_check.mjs [<screenshot dir>]
// Builds the golden pool and serves it behind a gate wrapper in front of cdp.mjs's
// serve(): while ungated everything passes through; once the flag is set, /api/* answers
// 401 and every other request is a 302 to /login on a DIFFERENT origin (as Cloudflare
// Access does). Headless Chrome loads the page with the service worker installed while
// ungated, then the flag is set and each path is triggered:
//   1. an interests sync (visibilitychange with the sent-marker cleared): banner shows
//   2. a pool refresh through the service worker (fresh page): the cached pool is still
//      served and the banner shows
//   3. a reload navigation: lands on the gate's login page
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

let lapsed = false;
const front = createServer((req, res) => {
  if (lapsed) {
    if (req.url.startsWith("/api/")) { res.writeHead(401, { "content-type": "application/json" }).end("{}"); return; }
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
  await send("Page.navigate", { url: `${origin}/` });
  await until(`document.readyState === "complete"`);
  check("sw installed and in control", await until(`navigator.serviceWorker.ready.then(() => Boolean(navigator.serviceWorker.controller))`, 15000));
  check("initial sync sent while ungated", await until(`localStorage.getItem("almanac.interests.sync.v1") !== null`, 12000));
  check("banner hidden while signed in", (await evaluate(`document.getElementById("signin-banner").hidden`)) === true);
  await evaluate(`fetch("/pool.json").then((r) => r.status)`); // fills the worker's pool cache

  // 1. interests sync
  lapsed = true;
  await evaluate(`localStorage.removeItem("almanac.interests.sync.v1"); document.dispatchEvent(new Event("visibilitychange")); true`);
  check("sync: banner visible with the exact text", await until(`${bannerState} === ${JSON.stringify(TEXT)}`, 8000), await evaluate(bannerState));
  check("sync: edit kept, not recorded as sent", (await evaluate(`localStorage.getItem("almanac.interests.sync.v1")`)) === null);

  // 2. pool refresh through the worker, on a fresh page
  lapsed = false;
  await send("Page.navigate", { url: `${origin}/` });
  await until(`document.readyState === "complete" && Boolean(navigator.serviceWorker.controller)`, 15000);
  check("fresh page: banner hidden again", (await evaluate(`document.getElementById("signin-banner").hidden`)) === true);
  lapsed = true;
  const served = await evaluate(`fetch("/pool.json").then((r) => r.status + " " + r.url.endsWith("/pool.json"))`);
  check("pool: the cached pool is still served", served === "200 true", served);
  check("pool: banner visible with the exact text", await until(`${bannerState} === ${JSON.stringify(TEXT)}`, 8000), await evaluate(bannerState));
  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(join(SHOTS, "p1-signed-out.png"), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"));

  // 3. reload navigation
  await evaluate(`setTimeout(() => location.reload(), 0); true`);
  await sleep(2000);
  const href = await evaluate(`location.href`);
  check("reload lands on the gate's login page", href === `${loginOrigin}/login`, href);
} catch (err) {
  check("no exception", false, String(err?.stack || err));
} finally {
  chrome.close();
  front.close(); login.close(); inner.close();
  rmSync(TMP, { recursive: true, force: true });
}
console.log(JSON.stringify(results, null, 2));
process.exit(ok ? 0 : 1);
