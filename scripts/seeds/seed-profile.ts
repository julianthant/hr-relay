import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ProfileOnboardingDuoProvider } from "../../src/backend/profiles/onboarding-duo.js";
import { createProfileSession } from "../../src/backend/profiles/profile-session.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { createCredentialStore } from "../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema } from "../../src/models/config/protected-settings.js";
import { capturedInstantClock, systemClock } from "../../src/rules/time/clock.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { docsDemo } from "../../src/backend/app/config/demo-profile.js";

/** No browser or network participates in the local key ceremony. */
export const demoDuo: ProfileOnboardingDuoProvider = {
  async showBrowser(owner) { owner.assertCurrent(); },
  async openPortal(owner) { owner.assertCurrent(); },
  async closeBrowser() { return { state: "closed" }; },
  async stop() {},
  async cancel() { return { state: "closed" }; },
  async start(_attempt, bind) {
    const capability = await bind({ contextId: randomBytes(16).toString("hex"), tabId: 1,
      origin: "https://fixture.duosecurity.com", rpId: "duosecurity.com" });
    const credentialId = randomBytes(32).toString("base64url");
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    await capability.persistPending({ credentialId, createdAt: systemClock.now().toISOString(), transport: "usb", isResidentCredential: false,
      privateKeyPkcs8: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      publicKeySpki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") });
    await capability.recordCeremony({ credentialId, requestId: randomUUID() });
  },
};

export async function signUpSeedProfile(machine: RuntimeAdmission, at: string): Promise<string> {
  const session = createProfileSession({ admission: machine, machineRoot: machine.stateRoot,
    onboardingDuo: demoDuo, activity: { hasUnquiescedWork: () => false } });
  try {
    await session.recoverOnboarding();
    const fields = { firstName: docsDemo.firstName, lastName: docsDemo.lastName, email: docsDemo.email,
      createdAt: at, password: randomUUID(), ucpathUsername: `relay-demo-${randomUUID()}@ucsd.edu`, ucpathPassword: randomUUID() };
    const draft = session.signUp(fields);
    if (draft.state !== "onboarding") throw new Error("docs-demo-signup-refused");
    const started = await session.startOnboardingDuo(draft.token, draft.operationId, "key");
    const attempt = started.methods.key.attemptId;
    if (attempt === undefined) throw new Error("docs-demo-duo-attempt-missing");
    session.confirmOnboardingDuo(draft.token, draft.operationId, "key", attempt);
    const active = await session.completeOnboarding(draft.token, draft.operationId);
    if (active.state !== "active") throw new Error("docs-demo-signup-incomplete");
    return active.profileId;
  } finally {
    await session.closeOnboarding();
    session.close();
  }
}

export function withSeedDatabase(admission: RuntimeAdmission, seed: Readonly<{ now: Date; epoch: number }>,
  populate: (database: AuthorityDatabase) => void): void {
  const at = seed.now.toISOString();
  const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
  const current = credentials.read();
  // Sign-up validates an institutional-format placeholder. The demo need not retain it after enrollment.
  if (current.entries.ucpathUserId !== undefined || current.entries.ucpathPassword !== undefined) {
    const result = credentials.apply(ProtectedSettingsApplyInputSchema.parse({ commandId: randomUUID(), writeId: randomUUID(), updatedAt: at,
      commandFingerprint: sha256Hex("docs-demo-clear-signup-placeholder"), expectedRevision: current.revision,
      protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, entries: { ucpathUserId: { clear: true }, ucpathPassword: { clear: true } } }));
    if (result.state !== "applied") throw new Error("docs-demo-fixture-login-clear-failed");
  }
  const database = AuthorityDatabase.open(admission, { path: join(admission.stateRoot, "state.db"),
    busyTimeoutMs: 1000, migrationOwner: "docs-demo" }, capturedInstantClock(at), undefined, undefined, undefined, credentials);
  try {
    database.bindAssistantEpoch(() => seed.epoch);
    populate(database);
  } finally { database.close(); }
}
