// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";

const ending = "relay.profile.ending", draft = "relay.profile.draft", resume = "relay.profile.resume";
const headers = { "x-relay-session": "new-session", "x-relay-resume": "new-proof" };
const active = { state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 2, duoState: "not-set-up" };
const signedOut = { state: "signed-out", signUpRequired: true };
const refused = { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" };
const operationId = "00000000-0000-4000-8000-000000000002";
const owned = { state: "onboarding", operationId, profileId: active.profileId, step: "duo", browser: { state: "open", generation: 1 },
  methods: { key: { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false } } };
Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, run: () => unknown) => run() } });
afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

function tab(answer: (count: number) => Response, baseUrl = location.origin) {
  const calls: (string | null)[] = [];
  const client = createDashboardClient({ baseUrl, fetchImpl: async (url, init) => {
    assert.equal(new URL(url).pathname, "/api/v1/profile/state");
    assert.equal(init?.method ?? "GET", "GET");
    const sent = new Headers(init?.headers);
    assert.equal(sent.has("x-relay-resume"), false);
    calls.push(sent.get("x-relay-session"));
    return answer(calls.length);
  } });
  return { calls, read: () => client.readProfileSession() };
}

it.each(["lost", "busy"])("recovers a %s deletion reply on same-tab reload without another mutation", async outcome => {
  let mutations = 0;
  const client = createDashboardClient({ baseUrl: location.origin, fetchImpl: async url => {
    if (url.endsWith("/state")) return Response.json(active, { headers });
    assert.ok(url.endsWith("/delete-account"));
    mutations++;
    if (outcome === "lost") throw new TypeError("lost");
    return Response.json({ state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED" }, { status: 409 });
  } });
  await client.readProfileSession();
  const deletion = client.deleteProfileAccount({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch });
  if (outcome === "lost") await assert.rejects(deletion);
  else assert.equal((await deletion).state, "refused");
  assert.equal(sessionStorage.getItem(ending), "new-session");
  const fresh = { ...active, epoch: 3, profileId: outcome === "lost" ? operationId : active.profileId };
  const reload = tab(count => count === 1 ? Response.json({ ...signedOut, signUpRequired: outcome === "lost" })
    : Response.json(fresh, { headers: { ...headers, "x-relay-resume": "rotated" } }));
  assert.deepEqual(await reload.read(), fresh);
  assert.deepEqual(reload.calls, ["new-session", null]);
  assert.equal(mutations, 1);
  assert.equal(sessionStorage.getItem(ending), null);
  assert.equal(localStorage.getItem(resume), "rotated");
});

it.each(["draft", "both", "proof", "empty"])("validates a fresh opening with %s evidence", async kind => {
  if (kind !== "empty") localStorage.setItem(resume, "old");
  if (kind === "draft" || kind === "both") sessionStorage.setItem(draft, "draft");
  if (kind === "both") sessionStorage.setItem(ending, "ending");
  const expected = kind === "both" ? ["ending", "draft", null] : kind === "draft" ? ["draft", null] : [null];
  const reload = tab(count => count < expected.length ? Response.json(signedOut) : Response.json(active, { headers }));
  assert.deepEqual(await reload.read(), active);
  assert.deepEqual(reload.calls, expected);
  assert.equal(sessionStorage.length, 0);
  assert.equal(localStorage.getItem(resume), "new-proof");
});

it.each([refused, { state: "refused", code: "PROFILE_MULTIPLE_PEOPLE" }, { state: "cancelling", operationId },
  { ...signedOut, logoutIncomplete: true }, { ...signedOut, resumable: true }, { state: "error", code: "INTERNAL_FAILURE" }, owned])(
  "retains both bindings and proof when a draft read returns %j", async held => {
    sessionStorage.setItem(ending, "ending");
    sessionStorage.setItem(draft, "draft");
    localStorage.setItem(resume, "old");
    const reload = tab(count => Response.json(count === 1 ? signedOut : held));
    assert.deepEqual(await reload.read(), held);
    assert.deepEqual(reload.calls, ["ending", "draft"]);
    assert.equal(sessionStorage.getItem(ending), "ending");
    assert.equal(sessionStorage.getItem(draft), "draft");
    assert.equal(localStorage.getItem(resume), "old");
  });

it.each(["refusal", "missing", "partial", "transport", "replaced", "bad-status"])("keeps rejected draft evidence through %s on the fresh read", async kind => {
  sessionStorage.setItem(draft, "draft");
  localStorage.setItem(resume, "old");
  const reload = tab(count => {
    if (count === 1) return Response.json(signedOut);
    if (kind === "transport") throw new TypeError("lost");
    if (kind === "refusal") return Response.json(refused, { status: 409 });
    if (kind === "replaced") localStorage.setItem(resume, "peer");
    return Response.json(active, { status: kind === "bad-status" ? 500 : 200,
      headers: kind === "partial" ? { "x-relay-session": "partial" } : kind === "missing" ? {} : headers });
  });
  if (kind === "refusal" || kind === "replaced") assert.equal((await reload.read()).state, "refused");
  else await assert.rejects(reload.read());
  assert.deepEqual(reload.calls, ["draft", null]);
  assert.equal(sessionStorage.getItem(draft), "draft");
  assert.equal(localStorage.getItem(resume), kind === "replaced" ? "peer" : "old");
});

it("does not carry tab evidence to another origin", async () => {
  sessionStorage.setItem(ending, "ending");
  const other = tab(() => Response.json(signedOut), "http://fixture.test");
  assert.deepEqual(await other.read(), signedOut);
  assert.deepEqual(other.calls, [null]);
  assert.equal(sessionStorage.getItem(ending), "ending");
});

it("keeps the owned operation until cancellation and validates the new workspace binding", async () => {
  sessionStorage.setItem(draft, "owned");
  localStorage.setItem(resume, "prior");
  const requests: (string | null)[] = [];
  const client = createDashboardClient({ baseUrl: location.origin, fetchImpl: async (url, init) => {
    requests.push(new Headers(init?.headers).get("x-relay-session"));
    if (url.endsWith("/cancel")) return Response.json(signedOut);
    if (requests.length === 1) return Response.json(owned);
    if (requests.length === 3) return Response.json(active, { headers });
    return Response.json(active);
  } });
  assert.deepEqual(await client.readProfileSession(), owned);
  assert.equal(sessionStorage.getItem(draft), "owned");
  assert.deepEqual(await client.cancelProfileOnboarding({ operationId }), signedOut);
  assert.deepEqual(await client.readProfileSession(), active);
  assert.deepEqual(await client.readProfileSession(), active);
  assert.deepEqual(requests, ["owned", "owned", null, "new-session"]);
  assert.equal(localStorage.getItem(resume), "new-proof");
});
