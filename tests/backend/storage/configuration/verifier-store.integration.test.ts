import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { createProfileVerifiers } from "../../../../src/backend/storage/configuration/verifier-store.js";
import { ProfileVerifierDocumentSchema } from "../../../../src/models/profiles/profile.js";

const profileId = "00000000-0000-4000-8000-000000000001";
const email = "operator@example.invalid";
const password = "synthetic fixture password";

function withVerifiers(run: (store: ReturnType<typeof createProfileVerifiers>, machine: string) => void) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "verifier-store-"));
  const machine = join(root, "machine");
  try {
    mkdirSync(machine, { mode: 0o700 });
    writeFileSync(join(machine, "profile-pepper"), Buffer.alloc(32), { mode: 0o600 });
    writeFileSync(join(machine, "profile-verifiers.json"), '{"schemaVersion":1,"profiles":[]}', { mode: 0o600 });
    const store = createProfileVerifiers(root);
    store.save(profileId, email, password);
    assert.deepEqual(store.identify(email), { profileId });
    assert.equal(store.passwordMatches(profileId, password), true);
    run(store, machine);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const fileName of ["profile-pepper", "profile-verifiers.json"] as const) {
  it(`refuses a symlinked ${fileName} during sign-in`, () => {
    withVerifiers((store, machine) => {
      const path = join(machine, fileName);
      const target = join(machine, "original");
      renameSync(path, target);
      symlinkSync(target, path);
      assert.throws(() => store.identify(email), /permissions or identity are invalid/u);
      if (fileName === "profile-verifiers.json") {
        assert.throws(() => store.passwordMatches(profileId, password), /permissions or identity are invalid/u);
      }
    });
  });
}

it("refuses a verifier document that exceeds the private read limit", () => {
  withVerifiers((store, machine) => {
    const path = join(machine, "profile-verifiers.json");
    writeFileSync(path, readFileSync(path, "utf8") + " ".repeat(1_048_576));
    assert.throws(() => store.identify(email), /permissions or identity are invalid/u);
    assert.throws(() => store.passwordMatches(profileId, password), /permissions or identity are invalid/u);
  });
});

it("refuses a missing pepper without creating it during sign-in", () => {
  withVerifiers((store, machine) => {
    const path = join(machine, "profile-pepper");
    rmSync(path);
    assert.throws(() => store.identify(email), /profile pepper is missing/u);
    assert.equal(existsSync(path), false);
  });
});

it("swaps only the changed profile's login row, clears its failures and reports whether the swap landed", () => {
  withVerifiers((store, machine) => {
    const otherId = "00000000-0000-4000-8000-000000000002";
    store.save(otherId, "other@example.invalid", "other synthetic password");
    for (let attempt = 0; attempt < 5; attempt++) store.recordFailure(profileId, 1_000);
    const rows = () => ProfileVerifierDocumentSchema.parse(JSON.parse(readFileSync(join(machine, "profile-verifiers.json"), "utf8"))).profiles;
    const other = rows().find(entry => entry.profileId === otherId);
    const saved = rows().find(entry => entry.profileId === profileId);
    assert.ok(saved);
    assert.equal(saved.consecutiveFailures, 5);
    const staleEmail = "stale@example.invalid";
    const change = store.prepareLoginChange(profileId, staleEmail, "replacement synthetic password", "password");
    assert.equal(change.landed(), false);
    change.swap();
    assert.equal(change.landed(), true);
    const changed = rows().find(entry => entry.profileId === profileId);
    assert.equal(changed?.emailKey, saved.emailKey);
    assert.deepEqual(store.identify(email), { profileId });
    assert.equal(store.identify(staleEmail), "unknown");
    assert.equal(changed?.consecutiveFailures, 0);
    assert.equal(changed?.lockedUntilMs, undefined);
    assert.deepEqual(rows().find(entry => entry.profileId === otherId), other);
    assert.equal(store.passwordMatches(profileId, "replacement synthetic password"), true);
    assert.equal(store.passwordMatches(profileId, password), false);
    store.recordFailure(profileId, 2_000);
    assert.equal(change.landed(), true);
  });
});
