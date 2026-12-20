import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { createProfileSession } from "../../../../src/backend/profiles/profile-session.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { ProfileRegistryDocumentSchema, type ProfileRegistryDocument } from "../../../../src/models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { createSyntheticProfileSession, finishProfileOnboarding, readyProfileOnboarding, withFixtureUcpath } from "../fixture-onboarding.js";

type Fields = { firstName: string; lastName: string; email: string; password: string; createdAt: string };

function persistRegistry(machine: RuntimeAdmission, document: ProfileRegistryDocument) {
  const path = join(machine.stateRoot, "machine", "profiles.json");
  const control = join(dirname(machine.stateRoot), "control", "profile-registry.json");
  const witness = z.looseObject({ digest: z.string() }).parse(JSON.parse(readFileSync(control, "utf8")));
  const bytes = canonicalJsonStringify(ProfileRegistryDocumentSchema.parse(document));
  writeFileSync(path, bytes);
  writeFileSync(control, canonicalJsonStringify({ ...witness, digest: createHash("sha256").update(bytes).digest("hex") }));
}

export async function seedHistoricalProfile(machine: RuntimeAdmission, fields: Fields, stage: "pending" | "ready" | "publishing") {
  const prior = machine.readProfileRegistry();
  assert.equal(prior.activeProfileId, null);
  const session = createSyntheticProfileSession({ admission: machine, machineRoot: machine.stateRoot });
  persistRegistry(machine, { ...prior, profiles: [] });
  try {
    const draft = session.signUp(withFixtureUcpath(fields));
    assert.equal(draft.state, "onboarding");
    if (stage === "publishing") {
      const ready = await readyProfileOnboarding(session, draft);
      assert.ok(ready.state === "onboarding" && ready.step === "ready");
      await session.closeOnboarding();
      const pending = machine.machine.readProfileOperations().find(row => row.operationId === draft.operationId);
      assert.ok(pending?.kind === "sign-up" && pending.onboarding);
      machine.machine.publishProfileOperation({ ...pending, phase: "publishing", onboarding: { ...pending.onboarding,
        finish: { finishId: randomUUID(), finishedAt: pending.createdAt } } });
    } else if (stage === "ready") {
      const active = await finishProfileOnboarding(session, draft);
      assert.equal(active.state, "active");
      assert.equal(active.profileId, draft.profileId);
    }
    return draft;
  } finally {
    await session.close();
    const current = machine.readProfileRegistry();
    persistRegistry(machine, { ...current, profiles: [...prior.profiles, ...current.profiles] });
  }
}

export async function fixturePerson(machine: RuntimeAdmission, session: ReturnType<typeof createProfileSession>, fields: Fields) {
  if (machine.readProfileRegistry().profiles.length === 0) return finishProfileOnboarding(session, session.signUp(withFixtureUcpath(fields)));
  const draft = await seedHistoricalProfile(machine, fields, "ready");
  const active = session.resumeSignedInProfile({ at: fields.createdAt });
  assert.equal(active.state, "active");
  assert.equal(active.profileId, draft.profileId);
  return active;
}
