import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { ProfileOnboardingDuoProvider } from "../../src/backend/profiles/onboarding-duo.js";
import type { ProfileRuntimeStorage } from "../../src/backend/profiles/profile-runtime.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema } from "../../src/models/config/protected-settings.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";

type SelectedContext = ReturnType<ProfileRuntimeStorage["selectedContext"]>;
type LoginChange = Readonly<{ set: string } | { clear: true }>;

const principal = `relay-bench-${randomUUID()}`;
const now = () => systemClock.now().toISOString();

export const seededDuoProvider: ProfileOnboardingDuoProvider = {
  async showBrowser(owner) { owner.assertCurrent(); },
  async openPortal(owner) { owner.assertCurrent(); },
  async closeBrowser() { return { state: "closed" }; },
  async stop() {},
  async cancel() { return { state: "closed" }; },
  async start(_attempt, bind) {
    const capability = await bind({ contextId: randomBytes(16).toString("hex"), tabId: 1,
      origin: "https://fixture.duosecurity.com", rpId: "duosecurity.com", verifiedUniversityPrincipal: principal });
    const credentialId = randomBytes(32).toString("base64url");
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    await capability.persistPending({ credentialId, createdAt: now(), transport: "usb", isResidentCredential: false,
      privateKeyPkcs8: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      publicKeySpki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") });
    await capability.recordCeremony({ credentialId, requestId: randomUUID() });
  },
};

function changeLogin({ credentials }: SelectedContext, ucpathUserId: LoginChange, ucpathPassword: LoginChange): void {
  const applied = credentials.apply(ProtectedSettingsApplyInputSchema.parse({ commandId: randomUUID(), writeId: randomUUID(), updatedAt: now(),
    commandFingerprint: sha256Hex(randomUUID()), expectedRevision: credentials.read().revision,
    protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, entries: { ucpathUserId, ucpathPassword } }));
  if (applied.state !== "applied") throw new Error("seeded-store-duo-login-change-refused");
}

export async function seedReadyDuo(storage: ProfileRuntimeStorage, token: string): Promise<void> {
  const { session } = storage, context = storage.selectedContext(token);
  changeLogin(context, { set: `${principal}@ucsd.edu` }, { set: randomUUID() });
  const { operationId } = session.beginDuoReenrol(token);
  const { methods } = await session.startDuoReenrol(token, operationId, "key");
  const { attemptId } = methods.key;
  if (attemptId === undefined) throw new Error("seeded-store-duo-attempt-missing");
  session.confirmDuoReenrol({ token, operationId, method: "key", attemptId });
  await session.commitDuoReenrol(token, operationId);
  changeLogin(context, { clear: true }, { clear: true });
}
