// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { ZodError } from "zod";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";

const ending = "relay.profile.ending", draft = "relay.profile.draft", resume = "relay.profile.resume";
const headers = { "x-relay-session": "new-session" };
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

it.each(["lost", "busy", "refused"])("recovers a %s deletion reply on same-tab reload without another mutation", async outcome => {
  let mutations = 0, reads = 0;
  const client = createDashboardClient({ baseUrl: location.origin, fetchImpl: async url => {
    if (url.endsWith("/state")) {
      reads++;
      return Response.json(active, { headers });
    }
    assert.ok(url.endsWith("/delete-account"));
    mutations++;
    if (outcome === "lost") throw new TypeError("lost");
    return Response.json({ state: "refused", code: outcome === "busy" ? "PROFILE_TRANSITION_BLOCKED" : "PROFILE_ACCOUNT_DELETION_REFUSED" }, { status: 409 });
  } });
  await client.readProfileSession();
  const deletion = client.deleteProfileAccount({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch });
  if (outcome === "lost") await assert.rejects(deletion);
  else assert.equal((await deletion).state, "refused");
  assert.equal(sessionStorage.getItem(ending), "new-session");
  assert.deepEqual(await client.readProfileSession(), { state: "refused", code: "PROFILE_SESSION_STALE" });
  await assert.rejects(client.readProfileDuoKeys({ profileId: active.profileId, epoch: active.epoch }), /Duo key session changed/u);
  assert.equal(reads, 1);
  const fresh = outcome === "refused" ? active : { ...active, epoch: 3, profileId: outcome === "lost" ? operationId : active.profileId };
  const reloadCalls: (string | null)[] = [];
  let keyReads = 0;
  const snapshot = { revision: 1, keys: [] };
  const reload = createDashboardClient({ baseUrl: location.origin, fetchImpl: async (url, init) => {
    const sent = new Headers(init?.headers);
    assert.equal(sent.has("x-relay-resume"), false);
    assert.equal(init?.method ?? "GET", "GET");
    if (url.endsWith("/state")) {
      reloadCalls.push(sent.get("x-relay-session"));
      return reloadCalls.length === 1 && outcome !== "refused" ? Response.json({ ...signedOut, signUpRequired: outcome === "lost" })
        : Response.json(fresh, { headers });
    }
    assert.ok(url.endsWith("/duo-keys"));
    assert.equal(sent.get("x-relay-session"), headers["x-relay-session"]);
    keyReads++;
    return Response.json({ profileId: fresh.profileId, epoch: fresh.epoch, snapshot });
  } });
  assert.deepEqual(await reload.readProfileSession(), fresh);
  assert.deepEqual(reloadCalls, outcome === "refused" ? ["new-session"] : ["new-session", null]);
  assert.deepEqual(await reload.readProfileDuoKeys({ profileId: fresh.profileId, epoch: fresh.epoch }), snapshot);
  assert.equal(keyReads, 1);
  assert.equal(mutations, 1);
  assert.equal(sessionStorage.getItem(ending), null);
  assert.equal(localStorage.getItem(resume), null);
});

it.each(["logoutIncomplete", "resumable", "active", "onboarding", "stale", "accepted", "lost"])(
  "keeps the original ending credential after a %s erase reply and a stale workspace read", async outcome => {
    localStorage.setItem(resume, "retired");
    let reads = 0;
    let mutations = 0;
    let stale = 0;
    const client = createDashboardClient({ baseUrl: location.origin, fetchImpl: async (url, init) => {
      if (url.endsWith("/state")) {
        reads++;
        return Response.json(active, { headers });
      }
      const sent = new Headers(init?.headers);
      assert.equal(sent.get("x-relay-session"), headers["x-relay-session"]);
      assert.equal(sent.has("x-relay-resume"), false);
      if (url.endsWith("/bootstrap")) return Response.json({ state: "refused", code: "PROFILE_SESSION_STALE" }, { status: 401 });
      assert.ok(url.endsWith("/delete-account"));
      assert.equal(init?.method, "POST");
      mutations++;
      if (outcome === "lost") throw new TypeError("lost");
      if (outcome === "accepted") return Response.json(signedOut, { status: 202 });
      if (outcome === "stale") return Response.json({ state: "refused", code: "PROFILE_SESSION_STALE" }, { status: 401 });
      if (outcome === "active" || outcome === "onboarding") {
        return Response.json(outcome === "active" ? active : owned, {
          headers: { "x-relay-session": "replacement-session" },
        });
      }
      return Response.json({ ...signedOut, [outcome]: true });
    } });
    await client.readProfileSession();
    const unsubscribe = client.subscribeProfileSessionStale(() => { stale++; });
    try {
      const deletion = client.deleteProfileAccount({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch });
      if (outcome === "resumable") await assert.rejects(deletion, ZodError);
      else if (outcome === "lost" || outcome === "accepted") await assert.rejects(deletion);
      else assert.equal((await deletion).state, outcome === "stale" ? "refused" : outcome === "logoutIncomplete" ? "signed-out" : outcome);
      await assert.rejects(client.bootstrap(), { status: 401 });
      assert.equal(stale, 0);
      assert.equal(sessionStorage.getItem(ending), headers["x-relay-session"]);
      assert.equal(sessionStorage.getItem(draft), null);
      assert.equal(localStorage.getItem(resume), "retired");
      assert.equal(reads, 1);
      assert.equal(mutations, 1);
    } finally {
      unsubscribe();
    }
  });

it("rejects retired resume data during startup recovery without trying another binding", async () => {
  sessionStorage.setItem(ending, "ending");
  sessionStorage.setItem(draft, "draft");
  const reload = tab(() => Response.json({ ...signedOut, resumable: true }));
  await assert.rejects(reload.read(), ZodError);
  assert.deepEqual(reload.calls, ["ending"]);
  assert.equal(sessionStorage.getItem(ending), "ending");
  assert.equal(sessionStorage.getItem(draft), "draft");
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
  assert.equal(localStorage.getItem(resume), kind === "empty" ? null : "old");
});

it.each([refused, { state: "refused", code: "PROFILE_MULTIPLE_PEOPLE" }, { state: "cancelling", operationId },
  { ...signedOut, logoutIncomplete: true }, { state: "error", code: "INTERNAL_FAILURE" }, owned])(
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
    if (kind === "replaced") sessionStorage.setItem(draft, "peer");
    return Response.json(active, { status: kind === "bad-status" ? 500 : 200,
      headers: kind === "partial" ? { "x-relay-session": " " } : kind === "missing" ? {} : headers });
  });
  if (kind === "refusal" || kind === "replaced") assert.equal((await reload.read()).state, "refused");
  else await assert.rejects(reload.read());
  assert.deepEqual(reload.calls, ["draft", null]);
  assert.equal(sessionStorage.getItem(draft), kind === "replaced" ? "peer" : "draft");
  assert.equal(localStorage.getItem(resume), "old");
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
    const sent = new Headers(init?.headers);
    assert.equal(sent.has("x-relay-resume"), false);
    requests.push(sent.get("x-relay-session"));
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
  assert.equal(localStorage.getItem(resume), "prior");
});

it("reads retained Duo keys in a headerless same-origin sample without granting changes or accepting a late epoch", async () => {
  const sample = { ...active, duoState: "ready" };
  const scope = { profileId: active.profileId, epoch: active.epoch };
  const key = { id: "a".repeat(64), shortId: "aB12cd34", name: "Sample key", addedAt: "2026-11-01T10:00:00.000Z" };
  const snapshot = { revision: 1, keys: [key] };
  const pending = Promise.withResolvers<Response>(), dispatched = Promise.withResolvers<void>();
  const paths: string[] = [];
  let epoch = scope.epoch, reads = 0;
  const client = createDashboardClient({ baseUrl: location.origin, surface: () => "settings", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    paths.push(path);
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(new URL(url).search, "");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.body, undefined);
    const sent = new Headers(init?.headers);
    assert.ok(sent.has("x-relay-tab"));
    assert.equal(sent.has("x-relay-session"), false);
    assert.equal(sent.has("x-relay-resume"), false);
    if (path.endsWith("/state")) return Response.json({ ...sample, epoch });
    if (path.endsWith("/environment")) return Response.json({ kind: "installed", profile: "development", scenario: "everyday" });
    assert.equal(path, "/api/v1/profile/account/duo-keys");
    if (++reads === 1) return Response.json({ ...scope, snapshot });
    dispatched.resolve();
    return pending.promise;
  } });
  assert.deepEqual(await client.readProfileSession(), sample);
  assert.deepEqual(await client.readProfileDuoKeys(scope), snapshot);
  await assert.rejects(client.changeProfileDuoKey({ ...scope, change: {
    kind: "remove", keyId: key.id, commandId: operationId, expectedRevision: snapshot.revision,
  } }), /Duo key session changed/u);
  const late = client.readProfileDuoKeys(scope);
  await dispatched.promise;
  epoch++;
  await client.readProfileSession();
  pending.resolve(Response.json({ ...scope, snapshot }));
  await assert.rejects(late, /Duo key session changed/u);
  await assert.rejects(client.readProfileDuoKeys(scope), /Duo key session changed/u);
  assert.equal(reads, 2);
  assert.equal(paths.length, 6);
  assert.equal(localStorage.getItem(resume), null);
  assert.equal(sessionStorage.getItem(draft), null);
});
