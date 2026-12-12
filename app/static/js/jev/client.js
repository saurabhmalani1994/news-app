// J1: the phone's one call to Jev, through its own site's /api/jev (functions/api/jev.js).
// Same origin, the Access cookie rides along, no key on the device. The answers are
// cleaned again here against the questions that were asked (js/jev/contract.js), so the
// page never trusts the network more than the function does.

import { normalizeAnswers } from "./contract.js";
import { confirmLapse, isAccessLapse, isLapseFetchError, reportLapse } from "../access-lapse.js";

export const TIMEOUT_MS = 12_000;

/** Why a call failed, in words the page can show as they are. */
export const FAILURES = Object.freeze({
  offline: "You're offline. Jev needs a connection.",
  not_set_up: "Jev isn't set up on this site yet.",
  signed_out: "Your sign-in has expired. Reload the page to sign in again.",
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
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ v: 1, state, questions }),
      signal: controller.signal,
    });
  } catch (error) {
    // a cross-origin login hop fails as a TypeError, so is a dead network: probe to tell
    if (isLapseFetchError(error, online)) await confirmLapse({ fetchImpl: probeImpl, online });
    throw new JevError("no_answer");
  } finally {
    clearTimeout(timer);
  }
  // Access answers a lapsed session with a redirect to its login page.
  if (isAccessLapse(response)) { reportLapse(); throw new JevError("signed_out"); }
  if (response.status === 503) {
    let reason = "";
    try {
      reason = (await response.json())?.reason || "";
    } catch {
      reason = "";
    }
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
    reportLapse(); // login HTML where JSON was expected
    throw new JevError("signed_out");
  }
  const { answers, missing } = normalizeAnswers(questions, data);
  return { answers, missing, model: typeof data?.model === "string" ? data.model : "" };
}
