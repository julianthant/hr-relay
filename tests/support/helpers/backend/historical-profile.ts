import assert from "node:assert/strict";
import { admittedProfile, storeFor, writeOperation } from "../../../../src/backend/profiles/session-authority.js";
import { close, closeOnboarding, createSessionContext, type SessionContext } from "../../../../src/backend/profiles/session-context.js";
import { issueOnboardingSession } from "../../../../src/backend/profiles/session-drafts.js";
import { completeOnboarding, confirmOnboardingDuo, readOnboarding, startOnboardingDuo } from "../../../../src/backend/profiles/session-sign-up.js";
import type { createProfileSession } from "../../../../src/backend/profiles/profile-session.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { initializeCanonicalCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import { initialDocument } from "../../../../src/backend/storage/configuration/credential-store.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema } from "../../../../src/models/config/protected-settings.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { finishProfileOnboarding, syntheticOnboardingDuo, withFixtureUcpath } from "../fixture-onboarding.js";

type Fields = { firstName: string; lastName: string; email: string; password: string; createdAt: string };

function historicalDraft(ctx: SessionContext, fields: Fields) {
  const { firstName, lastName, email, password } = fields;
  const { emailKey, salt, passwordVerifier } = ctx.verifiers.derive(email, password);
  const operation = ctx.admission.machine.beginProfileSignUp({ firstName, lastName, emailKey, relay: { email, salt, passwordVerifier },
    createdAt: IsoInstantSchema.parse(fields.createdAt), commandFingerprint: "a".repeat(64) });
  ctx.registry.ensureRoot(operation.profileId);
  const profile = admittedProfile(ctx, operation.profileId), initial = initialDocument();
  const revision = initial.record.revision;
  initializeCanonicalCredentials(ctx.admission, profile, operation, { revision, value: initial });
  const ready = { ...operation, credentials: { ...operation.credentials, phase: "ready" as const, protectedRevision: revision } };
  writeOperation(ctx, ready);
  const store = storeFor(ctx, operation.profileId, profile);
  const draft = { ...ready, expectedRevision: store.read().revision };
  writeOperation(ctx, draft);
  const { commandId, commandFingerprint, expectedRevision, writeId, createdAt } = draft;
  const applied = store.apply(ProtectedSettingsApplyInputSchema.parse({ commandId, commandFingerprint, expectedRevision, writeId,
    updatedAt: createdAt, protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH,
    entries: { ucpathUserId: { set: email }, ucpathPassword: { set: password } } }));
  assert.equal(applied.state, "applied");
  return issueOnboardingSession(ctx, draft);
}

export async function seedHistoricalProfile(machine: RuntimeAdmission, fields: Fields, stage: "pending" | "ready") {
  const ctx = createSessionContext({ admission: machine, machineRoot: machine.stateRoot, onboardingDuo: syntheticOnboardingDuo() });
  try {
    const draft = historicalDraft(ctx, fields);
    assert.equal(draft.state, "onboarding");
    if (stage === "ready") {
      const active = await finishProfileOnboarding({ startOnboardingDuo: startOnboardingDuo.bind(null, ctx),
        confirmOnboardingDuo: confirmOnboardingDuo.bind(null, ctx), readOnboarding: readOnboarding.bind(null, ctx),
        completeOnboarding: completeOnboarding.bind(null, ctx) }, draft);
      assert.equal(active.state, "active");
      assert.equal(active.profileId, draft.profileId);
    }
    return draft;
  } finally {
    await closeOnboarding(ctx);
    close(ctx);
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
