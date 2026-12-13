// P1-1: Cloudflare Access sits in front of the site. When its session lapses, a
// same-origin fetch comes back as a redirect to the login page, or as a 401 or 403.
// Nothing used to say so; the phone showed old news. lapseSign names those shapes, and
// reportLapse shows one persistent banner (static chrome, build.py SIGNIN_BANNER:
// #signin-banner, hidden until now) whose button reloads the page, which sends Access to
// its login.
//
// What counts (P1 review B2, S1):
//   "sure":  an opaqueredirect (fetched with redirect "manual"), or a followed redirect
//            that ended on another origin. Only Access sends a same-origin JSON or API
//            request off to another origin.
//   "maybe": a 401 or 403, or a 200 answer in HTML where JSON was expected. The site's
//            own functions also answer 403 ("same origin only"), and a missing file once
//            came back as the 200 index page, so these are confirmed first: the gated
//            manifest is fetched once with redirects not followed (confirmLapse), and
//            only a redirect, 401 or 403 answer to that shows the banner.
//   never:   a 5xx (Cloudflare's own error pages are HTML), any other status, or a
//            network error. Those keep the callers' ordinary retry.
//
// Captive portals (P1 review S4): a portal cannot answer for an https origin (the TLS
// handshake fails, so the fetch throws and the probe throws too: no banner) nor for a
// loopback one. The service worker only runs in such secure contexts. So on https and
// localhost a lapse shape is Cloudflare's own answer and the banner says "Your sign-in has
// expired". On a plain http page (a LAN test build) a portal could forge the redirect, so
// the banner there says only "Can't reach Almanac." with the same button. Known limit: a
// TLS-intercepting middlebox whose root certificate the phone trusts can still forge one.

const BANNER_ID = "signin-banner";
const LINK_ID = "signin-banner-link";
export const ACCESS_TEXT = "Your sign-in has expired. ";
export const UNSURE_TEXT = "Can't reach Almanac. ";
export const RETRY_LABEL = "Try again";
let reported = false;
let inflight = null; // N4: concurrent "maybe" answers share one probe

function sameOrigin(url) {
  try {
    return new URL(url, globalThis.location?.href).origin === globalThis.location?.origin;
  } catch {
    return false;
  }
}

/** "sure", "maybe" or "" for `response` (see the top of this file). `expectJson` lets a
 * 200 HTML answer count as "maybe". */
export function lapseSign(response, { expectJson = false } = {}) {
  if (!response) return "";
  if (response.status >= 500) return ""; // B2: Cloudflare's 5xx pages are HTML too
  if (response.type === "opaqueredirect") return "sure";
  if (response.redirected && (!response.url || !sameOrigin(response.url))) return "sure";
  if (response.status === 401 || response.status === 403) return "maybe";
  if (expectJson && response.ok) {
    const type = response.headers?.get?.("content-type") || "";
    if (/text\/html/i.test(type)) return "maybe";
  }
  return "";
}

/** True only for a "sure" lapse shape. */
export function isAccessLapse(response, options) {
  return lapseSign(response, options) === "sure";
}

/** A fetch that rejected with a TypeError while the phone is online: with redirects
 * followed, a cross-origin login hop fails exactly like that. Only a possible lapse. */
export function isLapseFetchError(error, online = globalThis.navigator?.onLine) {
  return error instanceof TypeError && online !== false;
}

const PROBE_PATH = "/manifest.webmanifest";
const PROBE_TIMEOUT_MS = 5000;

/** Asks once more: a small same-origin file Access gates, never held by the worker's
 * cache (a throwaway query), with redirects not followed. Only when that probe answers
 * with a redirect, 401 or 403 is the banner shown (through `report`); a probe that
 * throws (offline, a portal on https) or answers normally shows nothing. Returns true
 * when the banner is (or already was) up. */
export async function confirmLapse({ fetchImpl = globalThis.fetch, online = globalThis.navigator?.onLine, now = Date.now, report = reportLapse } = {}) {
  if (reported) return true; // N4: one probe is enough, whichever report function was given
  if (online === false || typeof fetchImpl !== "function") return false;
  if (!inflight) {
    inflight = (async () => {
      try {
        const init = { credentials: "same-origin", redirect: "manual", cache: "no-store" };
        if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) init.signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
        const probe = await fetchImpl(`${PROBE_PATH}?probe=${now()}`, init);
        return Boolean(lapseSign(probe));
      } catch {
        return false;
      } finally {
        inflight = null;
      }
    })();
  }
  if (!(await inflight)) return false;
  report();
  return true;
}

/** Shows the banner for a "sure" answer, confirms a "maybe" one first. Resolves true
 * when it counted as a lapse. */
export async function checkLapse(response, { expectJson = false, fetchImpl = globalThis.fetch, online = globalThis.navigator?.onLine, report = reportLapse } = {}) {
  const sign = lapseSign(response, { expectJson });
  if (sign === "sure") { report(); return true; }
  if (sign === "maybe") return confirmLapse({ fetchImpl, online, report });
  return false;
}

/** fetch() for a same-origin file, watched for a lapse (N9): a lapse shape is checked in
 * the background (the caller gets the response at once), and a TypeError while online
 * is probed. Errors and responses reach the caller unchanged. */
export async function watchedFetch(url, init, { expectJson = true, fetchImpl = globalThis.fetch } = {}) {
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    if (isLapseFetchError(error)) confirmLapse({ fetchImpl }).catch(() => {});
    throw error;
  }
  checkLapse(response, { expectJson, fetchImpl }).catch(() => {});
  return response;
}

/** True where no captive portal can forge an answer: https, or this machine. */
export function trustedTransport(loc = globalThis.location) {
  if (!loc) return true;
  return loc.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(loc.hostname);
}

/** Shows the sign-in banner, once per page. Safe where there is no page (tests). */
export function reportLapse() {
  if (reported) return false;
  const doc = globalThis.document;
  const banner = doc?.getElementById?.(BANNER_ID);
  if (!banner) return false;
  reported = true;
  // S4: only where a portal could have forged the answer does the wording change
  const link = doc.getElementById(LINK_ID);
  if (!trustedTransport()) {
    if (banner.firstChild?.nodeType === 3) banner.firstChild.nodeValue = UNSURE_TEXT;
    if (link) link.textContent = RETRY_LABEL; // the button must read right after "Can't reach Almanac."
  }
  banner.hidden = false;
  globalThis.console?.info?.("Almanac: sign-in banner shown (Cloudflare Access answered for the app)");
  // B1: reload(), not assign(href): on a hash URL (/#home) assigning the same URL is a
  // fragment move with no request, so Access never sees one.
  if (link) link.addEventListener("click", () => globalThis.location.reload());
  return true;
}

/** For tests: forget that the banner was shown. */
export function resetLapse() {
  reported = false;
  inflight = null;
}
