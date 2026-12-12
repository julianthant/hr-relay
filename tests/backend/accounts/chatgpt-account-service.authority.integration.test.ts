import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { chatGptFixture } from "../../support/helpers/chatgpt-account-fixtures.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { createChatGptCredentialRepository } from "../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { createChatGptAccountService } from "../../../src/backend/accounts/chatgpt-account-service.js";

const image = { model: "gpt-6.1-sol", instruction: "Read this synthetic form", input: { kind: "image" as const, mediaType: "image/png" as const, base64: "YQ==" } };

it("revalidates token-free account authority against durable revision, expiry and service restart without OAuth", async () => {
  const f = await chatGptFixture();
  const repository = createChatGptCredentialRepository({ admission: f.admission, stateRoot: f.root });
  try {
    await repository.withLock(async transaction => transaction.replace({
      schemaVersion: 1, revision: 1, hostId: "urn:uuid:11111111-1111-4111-8111-111111111111", clientId: "oaiapp_fixture",
      registration: { subject: "fixture", name: "Fixture", email: "fixture@example.com" },
      session: { accessToken: "fixture-access", refreshToken: null, idToken: "fixture-id", expiresAt: IsoInstantSchema.parse("2026-10-12T13:00:00.000Z"),
        earliestRefreshAt: null, scopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"], usePlan: true, usage: "available" },
    }, null));
    const first = await f.service.readAuthority();
    assert.deepEqual(Object.keys(first).sort(), ["attemptGeneration", "availability", "revision"]);
    assert.equal(first.availability, "available");
    assert.equal(f.service.revalidateAuthority(first), true);
    assert.equal(f.service.revalidateAuthority({ ...first }), false);
    await repository.withLock(async transaction => { const current = transaction.read(); assert.ok(current); transaction.replace({ ...current, revision: current.revision + 1 }, current.revision); });
    assert.equal(f.service.revalidateAuthority(first), false);
    const fresh = await f.service.readAuthority(); assert.equal(f.service.revalidateAuthority(fresh), true);
    await f.service.close();
    assert.equal(f.service.revalidateAuthority(fresh), false);
    const restarted = createChatGptAccountService({ admission: f.admission, stateRoot: f.root, clock: f.clock, fetch: f.transport });
    try {
      const afterRestart = await restarted.readAuthority(); assert.equal(afterRestart.availability, "available");
      assert.equal(afterRestart.revision, fresh.revision);
      assert.equal(f.service.revalidateAuthority(fresh), false);
      assert.equal(restarted.revalidateAuthority(afterRestart), true);
      f.clock.advanceWall(3_600_001);
      assert.equal(restarted.revalidateAuthority(afterRestart), false);
      assert.equal((await restarted.readAuthority()).availability, "expired");
      await restarted.close(); assert.equal((await restarted.readAuthority()).availability, "closed");
    } finally { await restarted.close(); }
    assert.equal(f.calls.length, 0);
  } finally { await f.cleanup(); }
});

it("invalidates source captures while an attempt is cancelled before any OAuth listener or transport", async () => {
  const f = await chatGptFixture();
  try {
    const absent = await f.service.readAuthority(); assert.equal(absent.availability, "signed-out");
    const attempt = f.service.signIn({ usePlan: true });
    const rejected = assert.rejects(attempt, { code: "CHATGPT_AUTH_CANCELLED" });
    const closing = f.service.close();
    await rejected; await closing;
    const closed = await f.service.readAuthority(); assert.equal(closed.availability, "closed");
    assert.ok(closed.attemptGeneration > absent.attemptGeneration);
    assert.equal(f.service.revalidateAuthority(absent), false);
    assert.equal(f.calls.length, 0);
  } finally { await f.cleanup(); }
});

async function seedAuthorityAccount(f: Awaited<ReturnType<typeof chatGptFixture>>) {
  const repository = createChatGptCredentialRepository({ admission: f.admission, stateRoot: f.root });
  await repository.withLock(async transaction => transaction.replace({
    schemaVersion: 1, revision: 1, hostId: "urn:uuid:11111111-1111-4111-8111-111111111111", clientId: "oaiapp_fixture",
    registration: { subject: "fixture", name: "Fixture", email: "fixture@example.com" },
    session: { accessToken: "fixture-access", refreshToken: null, idToken: "fixture-id", expiresAt: IsoInstantSchema.parse("2026-10-12T13:00:00.000Z"),
      earliestRefreshAt: null, scopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"], usePlan: true, usage: "available" },
  }, null));
  assert.equal(f.service.readAccount().state, "connected"); assert.equal(f.calls.length, 0);
  return repository;
}

async function assertConcurrentReads(f: Awaited<ReturnType<typeof chatGptFixture>>) {
  for (const result of await Promise.allSettled([f.service.readAuthority(), f.service.readAuthority()])) {
    assert.equal(result.status, "fulfilled");
    if (result.status === "fulfilled") {
      assert.equal(result.value.revision, 1); assert.equal(f.service.revalidateAuthority(result.value), true);
    }
  }
}

it("R3 account authority reads concurrently through real busy writer locks without writing or acquiring authority", async () => {
  const f = await chatGptFixture();
  try {
    const repository = await seedAuthorityAccount(f);
    const before = readFileSync(join(f.root, "credentials/chatgpt-account.json"));
    for (let index = 0; index < 2; index++) {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const lock = repository.withLock(async () => held);
      try {
        await assertConcurrentReads(f);
        assert.equal(repository.read()?.revision === 1, true);
      } finally { release(); await lock; }
    }
    const captures = await Promise.all([f.service.readAuthority(), f.service.readAuthority(), f.service.readAuthority()]);
    assert.equal(repository.read()?.revision === 1, true);
    for (const capture of captures) {
      assert.equal(capture.availability, "available"); assert.equal(capture.revision === 1, true);
      assert.equal(f.service.revalidateAuthority(capture), true); assert.equal(f.service.revalidateAuthority({ ...capture }), false);
    }
    const cached = await f.service.readAuthority();
    assert.equal(cached.revision === 1 && f.service.revalidateAuthority(cached), true);
    assert.equal(readFileSync(join(f.root, "credentials/chatgpt-account.json")).equals(before), true);
    assert.equal(f.calls.length, 0);
  } finally { await f.cleanup(); }
});

it("R3 account authority preserves corrupt refusal and uncertain real mutation without implicit activation writes", async () => {
  const f = await chatGptFixture();
  let attempts = 0;
  const uncertain = createChatGptAccountService({ admission: f.admission, stateRoot: f.root, clock: f.clock, fetch: f.transport,
    credentialHooks: { afterRename() { attempts++; throw new Error("synthetic failure"); } } });
  try {
    const repository = await seedAuthorityAccount(f);
    const before = await uncertain.readAuthority();
    assert.equal(before.revision, 1); assert.equal(attempts, 0);
    const writer = createChatGptCredentialRepository({ admission: f.admission, stateRoot: f.root,
      afterRename() { attempts++; throw new Error("synthetic failure"); } });
    for (let index = 0; index < 2; index++) await assert.rejects(writer.withLock(async transaction => {
      const current = transaction.read(); assert.ok(current);
      transaction.replace({ ...current, revision: current.revision + 1 }, current.revision);
    }), { code: "CHATGPT_CREDENTIAL_UNCERTAIN" });
    assert.equal(attempts, 2); assert.equal(repository.read()?.revision, 3);
    assert.equal(uncertain.revalidateAuthority(before), false);
    assert.equal((await uncertain.readAuthority()).revision, 3);
    assert.equal(attempts, 2);
    writeFileSync(join(f.root, "credentials/chatgpt-account.json"), "{", { mode: 0o600 });
    for (let index = 0; index < 2; index++) await assert.rejects(f.service.readAuthority(), { code: "CHATGPT_CREDENTIAL_UNAVAILABLE" });
    assert.equal(f.calls.length, 0);
  } finally { await uncertain.close(); await f.cleanup(); }
});

for (const status of [401, 403] as const) it(`refuses issued authority after C1 HTTP ${status} rejection`, async () => {
  const f = await chatGptFixture();
  try {
    await f.connected();
    const capture = await f.service.readAuthority();
    assert.equal(capture.availability, "available");
    assert.equal(f.service.revalidateAuthority(capture), true);
    f.setResponse(() => Response.json({ detail: "synthetic refusal" }, { status }));
    await assert.rejects(f.service.extractText(image), { code: status === 401 ? "CHATGPT_ACCOUNT_EXPIRED" : "CHATGPT_PLAN_DISABLED" });
    assert.equal(f.service.revalidateAuthority(capture), false);
    assert.equal((await f.service.readAuthority()).availability, status === 401 ? "expired" : "unavailable");
    assert.equal(f.repository.read()?.session?.accessToken, "synthetic-access-1");
    assert.equal(readFileSync(join(f.root, "credentials/chatgpt-account.json"), "utf8").includes("synthetic-access-1"), false);
  } finally { await f.cleanup(); }
});


it("requires both account authority admissions to remain live and bound to the same root", async () => {
  const profile = await createBoundProfileFixture(), foreign = await createBoundProfileFixture();
  const f = await chatGptFixture(profile.admission);
  const claim = profile.admission.profileBinding.profileId;
  const delegated = profile.machine.profiles.admitProfile(claim), retained = profile.machine.profiles.admitProfile(claim);
  try {
    await seedAuthorityAccount(f);
    const captured = await f.service.readAuthority();
    assert.equal(f.service.revalidateAuthority(captured), true);
    assert.equal((await f.service.readAuthority(delegated)).availability, "available");
    assert.equal(f.service.revalidateAuthority(captured, delegated), true);
    await assert.rejects(f.service.readAuthority(foreign.admission), /state path is outside admission/u);
    assert.throws(() => f.service.revalidateAuthority(captured, foreign.admission), /state path is outside admission/u);
    delegated.release();
    await assert.rejects(f.service.readAuthority(delegated), /released admission/u);
    assert.throws(() => f.service.revalidateAuthority(captured, delegated), /released admission/u);
    assert.equal(f.service.revalidateAuthority(captured, retained), true);
    profile.admission.release();
    await assert.rejects(f.service.readAuthority(), /released admission/u);
    await assert.rejects(f.service.readAuthority(retained), /released admission/u);
    assert.throws(() => f.service.revalidateAuthority(captured, retained), /released admission/u);
  } finally {
    await f.cleanup();
    delegated.release(); retained.release(); await foreign.close(); await profile.close();
  }
});
