import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, lstatSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { docsDemoRegistryBinding } from "../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { docsDemo, docsDemoTemporaryRoot, docsDemoWorkspace, hasDocsDemoMarker } from "../../src/backend/app/config/demo-profile.js";
import { useCopySigninFixtureWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../src/backend/app/registries/workflow-registry.js";
import type { ProfileOnboardingDuoProvider } from "../../src/backend/profiles/onboarding-duo.js";
import { createProfileSession } from "../../src/backend/profiles/profile-session.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { noSymlinkAncestry, statDirectory, withOperationProof } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { createCredentialStore } from "../../src/backend/storage/configuration/credential-store.js";
import { seedIsolatedHistory } from "../../src/backend/storage/maintenance/isolated-history-import.js";
import { hasUnprovedSourceClosure } from "../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { COPY_HISTORY_SEED_BUILD } from "../../src/backend/storage/sqlite/isolated-history-store.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema } from "../../src/models/config/protected-settings.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { SavedWorkbookSchema } from "../../src/models/dashboard/workbooks.js";
import { ONBOARDING_INPUT_EXAMPLE } from "../../src/models/workflows/onboarding/input.js";
import { deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { assertCopySigninFixture } from "./copy-signin.js";
import { demoPeople, demoPersonName, demoPlan } from "./demo-runs.js";
import { planCopySeed } from "./seed-copy.js";

export const demoCopy = "development";
export const demoPorts = runtimeProfiles[demoCopy];

export { docsDemoWorkspace as demoWorkspace };

function initializeWorkspace(workspace: string): void {
  const parent = dirname(workspace);
  if (lstatSync(parent, { throwIfNoEntry: false }) === undefined) mkdirSync(parent, { mode: 0o700 });
  noSymlinkAncestry(parent, new Map());
  statDirectory(parent, "docs demo", 0o700);
  if (lstatSync(workspace, { throwIfNoEntry: false }) !== undefined) return;
  mkdirSync(workspace, { mode: 0o700 });
  writeFileSync(join(workspace, docsDemo.marker), docsDemo.markerValue, { mode: 0o600, flag: "wx" });
}

export function bindDemoWorkspace(workspace: string): void {
  if (workspace !== docsDemoWorkspace()) throw new Error("docs-demo-workspace-refused");
  noSymlinkAncestry(workspace, new Map());
  statDirectory(workspace, "docs demo workspace", 0o700);
  assertCopySigninFixture(demoCopy, workspace, docsDemoTemporaryRoot());
  if (!hasDocsDemoMarker(workspace)) throw new Error("docs-demo-marker-missing");
  useCopySigninFixtureWorkspace(workspace);
}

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

async function createDemoIdentity(machine: RuntimeAdmission, at: string): Promise<string> {
  if (machine.readProfileRegistry().profiles.length > 0) {
    const existing = docsDemoRegistryBinding(machine);
    if (existing === undefined) throw new Error("docs-demo-profile-invalid");
    return existing.profileId;
  }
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

export function demoRunInput(workflowId: string, state: string): unknown {
  if (workflowId === "person-lookup") return { name: demoPersonName(state) };
  if (workflowId !== "onboarding") return undefined;
  const email = demoPeople[1][2];
  const { row } = ONBOARDING_INPUT_EXAMPLE.roster;
  return { ...ONBOARDING_INPUT_EXAMPLE, email, roster: { state: "resolved", row: {
    binding: { ...row.binding, rowKey: { ...row.binding.rowKey, email } }, references: { ...row.references, legalName: "Casey Example" },
  } } };
}

const bookColumns = [
  ["Sample Work Study Roster.xlsx", "Award status", ["Verified", "Pending review", "Verified", "Not awarded"]],
  ["Sample Onboarding Tracker.xlsx", "Next step", ["Review complete", "Review hiring plan", "Verify I-9", "Send offer"]],
  ["Sample Separations Log.xlsx", "Separation status", ["Filed", "Waiting on timecard", "Filed", "Needs review"]],
  ["Sample Emergency Contacts.xlsx", "Form status", ["Updated", "Scan to review", "Updated", "Missing phone"]],
] as const;
const bookRows = bookColumns.map(([name, column, states]) => ({ name, values: [["Name", "EID", "Email", column],
  ...demoPeople.map((person, index) => [...person, states[index % states.length]])] }));

function seedWorkbooks(repository: AuthorityDatabase["authority"]["workbooks"], at: string): void {
  for (const { name, values } of bookRows) {
    const libraryId = deriveStableUuid("relay-docs-demo", name);
    if (repository.read(libraryId) !== undefined) continue;
    const workbook = { name, libraryId, themes: [], hasFormulas: false,
      sheets: [{ id: "roster", name: "Roster", hidden: [], width: values[0].length, headerRow: 1,
        rows: values.map((values, index) => ({ id: `row-${index + 1}`, cells: values.map(value => ({ value })) })) }] };
    repository.create(SavedWorkbookSchema.parse({ libraryId, version: 1, createdAt: at, savedAt: at, workbook }));
  }
}

function seedChat(history: AuthorityDatabase["authority"]["assistantHistory"], at: string): void {
  const conversationId = deriveStableUuid("relay-docs-demo", "assistant");
  const title = "Review today’s sample queue";
  history.reclaimExpired(at);
  const messages = [
    { role: "operator" as const, text: "What needs attention in today’s sample queue?" },
    { role: "assistant" as const, text: "Casey Example’s onboarding run is waiting for a review of the hiring plan. Open the run from Queue to see the steps already completed." },
    { role: "operator" as const, text: "Where can I check the Work Study roster?" },
    { role: "assistant" as const, text: "Open Sample Work Study Roster in Spreadsheets. Sam Sample and Alex Fixture are marked verified, and Casey Example is pending review." },
  ].map((message, index) => ({ ...message, messageId: deriveStableUuid(conversationId, String(index)) }));
  const saved = history.apply({ operation: "import", conversationId, title, draft: "", composer: "", notice: null,
    total: messages.length, start: 1, messages }, at);
  if (saved.state !== "saved") throw new Error("docs-demo-chat-not-saved");
  if (history.list(at).selectedId !== conversationId) history.apply({ operation: "select", conversationId, expectedRevision: saved.revision }, at);
}

function seedLocalStore(admission: RuntimeAdmission, at: string): void {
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
    busyTimeoutMs: 1000, migrationOwner: "docs-demo" }, systemClock, undefined, undefined, undefined, credentials);
  try {
    seedWorkbooks(database.authority.workbooks, at);
    seedChat(database.authority.assistantHistory, at);
  } finally { database.close(); }
}

export async function seedDemoProfile(): Promise<void> {
  const lifetime = await acquireRuntimeLifetimeLock(demoPorts.lockPort);
  let retain = false;
  try {
    const workspace = docsDemoWorkspace();
    initializeWorkspace(workspace);
    bindDemoWorkspace(workspace);
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    try {
      const now = systemClock.now(), at = now.toISOString();
      const profileId = await createDemoIdentity(machine, at);
      const admission = machine.admitProfile(profileId);
      try {
        withOperationProof(() => seedLocalStore(admission, at));
        await withOperationProof(() => seedIsolatedHistory(admission, demoCopy, {
          fromDay: searchPartitionDay(new Date(now.getTime() - 89 * 86_400_000)),
          build: existing => demoPlan(planCopySeed({ now, existing, modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
            profileId, buildId: COPY_HISTORY_SEED_BUILD, inputFor: demoRunInput })),
        }));
      } finally { admission.release(); }
    } finally { machine.release(); }
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    throw error;
  } finally { if (!retain) await lifetime.close(); }
}
