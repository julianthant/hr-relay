import { createBoundProfileCredentialStore } from "./synthetic-database-admission.js";
import type { ProfileOnboardingDuoProvider } from "../../../src/backend/profiles/onboarding-duo.js";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { historicalPorts } from "./backend/historical-draft.js";
import { createProfileSession } from "../../../src/backend/profiles/profile-session.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";

export function syntheticOnboardingDuo(verifiedUniversityPrincipal?: string): ProfileOnboardingDuoProvider {
  return {
    async showBrowser(owner) { owner.assertCurrent(); },
    async openPortal(owner) { owner.assertCurrent(); },
    async stop() {},
    async closeBrowser() { return { state: "closed" }; },
    async start(_attempt, bind, _reportFailure) {
      const capability = await bind({ contextId: randomBytes(16).toString("hex"), tabId: 1,
        origin: "https://fixture.duosecurity.com", rpId: "duosecurity.com",
        ...(verifiedUniversityPrincipal === undefined ? {} : { verifiedUniversityPrincipal }) });
      const credentialId = randomBytes(32).toString("base64url"), pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      await capability.persistPending({ credentialId,
        privateKeyPkcs8: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
        publicKeySpki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        transport: "usb", isResidentCredential: false, createdAt: new Date().toISOString() });
      await capability.recordCeremony({ credentialId, requestId: randomUUID() });
    },
    async cancel() { return { state: "closed" }; },
  };
}

export function createSyntheticProfileSession(input: Parameters<typeof createProfileSession>[0]) {
  const { session, settlement } = historicalPorts({ ...input, onboardingDuo: input.onboardingDuo ?? syntheticOnboardingDuo() }, createBoundProfileCredentialStore);
  return { ...session, settlement,
    async close() { await session.closeOnboarding(); session.close(); },
  };
}

export async function readyProfileOnboarding(session: Pick<ReturnType<typeof createProfileSession>, "startOnboardingDuo" | "confirmOnboardingDuo" | "readOnboarding">,
  draft: ReturnType<ReturnType<typeof createSyntheticProfileSession>["signUp"]>) {
  if (draft.state !== "onboarding") return draft;
  const started = await session.startOnboardingDuo(draft.token, draft.operationId, "key");
  const attemptId = started.methods.key.attemptId;
  if (attemptId === undefined) throw new Error("fixture onboarding attempt missing");
  session.confirmOnboardingDuo({ token: draft.token, operationId: draft.operationId, method: "key", attemptId });
  return session.readOnboarding(draft.token, draft.operationId);
}

export async function finishProfileOnboarding(session: Pick<ReturnType<typeof createProfileSession>, "startOnboardingDuo" | "confirmOnboardingDuo" | "completeOnboarding" | "readOnboarding">,
  draft: ReturnType<ReturnType<typeof createSyntheticProfileSession>["signUp"]>) {
  if (draft.state !== "onboarding") return draft;
  const ready = await readyProfileOnboarding(session, draft);
  if (ready.state !== "onboarding" || ready.step !== "ready") throw new Error("fixture onboarding did not become ready");
  return session.completeOnboarding(draft.token, draft.operationId);
}

export function withFixtureUcpath<T extends { email: string; password: string }>(fields: T) {
  const { email, password, ...setup } = fields;
  return { ...setup, ucpathUsername: email, ucpathPassword: password };
}

export const BOUND_FIXTURE_SIGN_IN = Object.freeze({
  email: "fixture@ucsd.edu", password: "disposable-fixture-password",
});

export function signInBoundProfileFixture(machine: RuntimeAdmission): void {
  const session = createProfileSession({ admission: machine, machineRoot: machine.stateRoot,
    activity: { hasUnquiescedWork: () => false } });
  try {
    const result = session.openInstallationPerson({ at: "2026-10-21T12:00:00.000Z" });
    if (result.state !== "active") throw new Error("fixture-sign-in-refused");
  } finally { session.close(); }
}
