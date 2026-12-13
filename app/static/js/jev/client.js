// J1: the phone's one call to Jev, through its own site's /api/jev (functions/api/jev.js).
// Same origin, the Access cookie rides along, no key on the device. The answers are
// cleaned again here against the questions that were asked (js/jev/contract.js), so the
// page never trusts the network more than the function does.

import { normalizeAnswers } from "./contract.js";
import { checkLapse, confirmLapse, isLapseFetchError, trustedTransport, UNSURE_TEXT } from "../access-lapse.js";

export const TIMEOUT_MS = 12_000;

/** Why a call failed, in words the page can show as they are. */
export const FAILURES = Object.freeze({
  offline: "You're offline. Jev needs a connection.",
  not_set_up: "Jev isn't set up on this site yet.",
  // same wording rule as the banner (S4): off https a portal could forge the answer
  get signed_out() {
    return trustedTransport() ? "Your sign-in has expired. Reload the page to sign in again." : `${UNSURE_TEXT}Reload the page to try again.`;
  },
  no_answer: "Jev didn't answer. Try again in a moment.",
  budget: "Jev's budget for today is used up. It resets at midnight UTC.",
  paused: "Jev is paused for now.",
});

export class JevError extends Error {
  constructor(kind, reason = "") {
    super(reason ? `${FAILURES[kind] || FAILURES.no_answer} (${reason})` : FAILURES[kind] || FAILURES.no_answer);
    this.kind = kind;
    this.reason = reason;
  }
}

/** {answers, missing, model} for `questions` about `state`, or throws a JevError. */
export async function askJev(state, questions, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, online = globalThis.navigator?.onLine, probeImpl = globalThis.fetch } = {}) {
  if (online === false) throw new JevError("offline");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl("/api/jev", {
      method: "POST",
      credentials: "same-origin",
      redirect: "manual", // N3: Access's login hop comes back as an opaqueredirect
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ v: 1, state, questions }),
      signal: controller.signal,
    });
  } catch (error) {
    // a dead network and (with redirects followed) a login hop both throw: probe to tell
    if (isLapseFetchError(error, online)) await confirmLapse({ fetchImpl: probeImpl, online });
    throw new JevError("no_answer");
  } finally {
    clearTimeout(timer);
  }
  // Access answers a lapsed session with a redirect to its login page; a 401 or 403 is
  // confirmed by the probe first, since the function's own "same origin only" is a 403.
  if (await checkLapse(response, { expectJson: true, fetchImpl: probeImpl, online })) throw new JevError("signed_out");
  if (response.status === 503) {
    let reason = "";
    try {
      reason = (await response.json())?.reason || "";
    } catch {
      reason = "";
    }
    if (reason === "auth_unavailable") throw new JevError("no_answer", reason); // S1: try again
    throw new JevError(reason === "paused" ? "paused" : "not_set_up"); // J40
  }
  if (response.status === 429) throw new JevError("budget"); // J25: the phone's daily budget
  if (!response.ok) {
    // J7: the server's short reason ("openrouter_401: ...", "timeout"), shown after the
    // message so a failure says why. Plain text only; the server never puts a key in it.
    let reason = "";
    try {
      const body = await response.json();
      reason = typeof body?.reason === "string" ? body.reason.replace(/[\u0000-\u001f<>]/g, "").slice(0, 160) : "";
    } catch {
      reason = "";
    }
    throw new JevError("no_answer", reason);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    // N3: login HTML was checked above (checkLapse); anything else unreadable is no answer
    throw new JevError("no_answer");
  }
  const { answers, missing } = normalizeAnswers(questions, data);
  return { answers, missing, model: typeof data?.model === "string" ? data.model : "" };
}
