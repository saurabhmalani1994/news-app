// P1-1: Cloudflare Access sits in front of the site. When its session lapses, a
// same-origin fetch comes back as a redirect to the login page (opaqueredirect, or a
// redirected response from another origin), a 401 or 403, or login HTML where JSON was
// expected. Nothing used to say so; the phone showed old news. isAccessLapse names those
// shapes, and reportLapse shows one persistent banner (static chrome, build.py
// SIGNIN_BANNER: #signin-banner, hidden until now) whose button reloads the page, which
// sends Access to its login.

const BANNER_ID = "signin-banner";
const LINK_ID = "signin-banner-link";
let reported = false;

function sameOrigin(url) {
  try {
    return new URL(url, globalThis.location?.href).origin === globalThis.location?.origin;
  } catch {
    return false;
  }
}

/** True when `response` looks like Access answering instead of the app. `expectJson`
 * makes an HTML body count (a login page that came back as a 200). */
export function isAccessLapse(response, { expectJson = false } = {}) {
  if (!response) return false;
  if (response.type === "opaqueredirect") return true;
  if (response.redirected && (!response.url || !sameOrigin(response.url))) return true;
  if (response.status === 401 || response.status === 403) return true;
  if (expectJson) {
    const type = response.headers?.get?.("content-type") || "";
    if (/text\/html/i.test(type)) return true;
  }
  return false;
}

/** A fetch that rejected with a TypeError while the phone is online: with redirects
 * followed, a cross-origin login hop fails exactly like that. Only a possible lapse. */
export function isLapseFetchError(error, online = globalThis.navigator?.onLine) {
  return error instanceof TypeError && online !== false;
}

const PROBE_PATH = "/manifest.webmanifest";
const PROBE_TIMEOUT_MS = 5000;

/** A bare TypeError proves nothing (it is also what a dead network looks like), so ask
 * once more: a small same-origin file Access gates, never held by the worker's cache
 * (a throwaway query), with redirects not followed. Only when that probe is itself a
 * lapse is the banner shown; a probe that throws (offline) or answers normally shows
 * nothing. Returns true when it showed (or had already shown) the banner. */
export async function confirmLapse({ fetchImpl = globalThis.fetch, online = globalThis.navigator?.onLine, now = Date.now } = {}) {
  if (online === false || typeof fetchImpl !== "function") return false;
  try {
    const init = { credentials: "same-origin", redirect: "manual", cache: "no-store" };
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) init.signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const probe = await fetchImpl(`${PROBE_PATH}?probe=${now()}`, init);
    if (!isAccessLapse(probe)) return false;
  } catch {
    return false;
  }
  reportLapse();
  return true;
}

/** Shows the sign-in banner, once per page. Safe where there is no page (tests). */
export function reportLapse() {
  if (reported) return false;
  const doc = globalThis.document;
  const banner = doc?.getElementById?.(BANNER_ID);
  if (!banner) return false;
  reported = true;
  banner.hidden = false;
  const link = doc.getElementById(LINK_ID);
  if (link) link.addEventListener("click", () => globalThis.location.assign(globalThis.location.href));
  return true;
}

/** For tests: forget that the banner was shown. */
export function resetLapse() {
  reported = false;
}
