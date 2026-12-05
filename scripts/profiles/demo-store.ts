import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, lstatSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { docsDemoRegistryBinding } from "../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { docsDemo, docsDemoTemporaryRoot, docsDemoWorkspace, hasDocsDemoMarker } from "../../src/backend/app/config/demo-profile.js";
import { useCopySigninFixtureWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../src/backend/app/registries/workflow-registry.js";
import { assistantProposalParts, dryRunStopStep } from "../../src/backend/assistant/typed-proposals.js";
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
import { AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantM1Settlement, type AssistantProposalSnapshot } from "../../src/models/dashboard/assistant.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { WorkbookLibraryOriginSchema } from "../../src/models/dashboard/workbook-library.js";
import { SavedWorkbookSchema } from "../../src/models/dashboard/workbooks.js";
import { ONBOARDING_INPUT_EXAMPLE } from "../../src/models/workflows/onboarding/input.js";
import { deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../src/rules/validation/canonical-json.js";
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
    binding: { ...row.binding, rowKey: { ...row.binding.rowKey, email } }, references: { ...row.references, legalName: demoPeople[1][0] },
  } } };
}

type Authority = AuthorityDatabase["authority"];
type Seed = Readonly<{ now: Date; profileId: string; epoch: number }>;
const demoId = (...parts: string[]) => deriveStableUuid("relay-docs-demo", parts.join("/"));

// Name, last column, its values by row, the operator's tags, pinned, and hours since the last save.
const books = [
  ["Sample Work Study Roster.xlsx", "Award status", ["Verified", "Pending review", "Verified", "Not awarded"], ["Work Study", "Fall 2026"], true, 2],
  ["Sample Onboarding Tracker.xlsx", "Next step", ["Review complete", "Review hiring plan", "Verify I-9", "Send offer"], ["Onboarding"], true, 26],
  ["Sample Person Lookup Results.xlsx", "HR status", ["Active", "Active", "Inactive", "Active"], [], false, 5],
  ["Sample Separations Log.xlsx", "Separation status", ["Filed", "Waiting on timecard", "Filed", "Needs review"], ["Separations"], false, 74],
  ["Sample Emergency Contacts.xlsx", "Form status", ["Updated", "Scan to review", "Updated", "Missing phone"], ["Emergency Contact"], false, 196],
  ["Sample Hiring Plan.xlsx", "Plan status", ["Approved", "Draft", "Approved", "Waiting on budget"], ["Onboarding", "Fall 2026"], false, 410],
  ["Sample Timekeeper Contacts.xlsx", "Timecard group", ["Group A", "Group B"], [], false, 1130],
] as const;
const [rosterBook, , lookupBook] = books;
const bookState = (states: readonly string[], index: number) => states[index % states.length];

/** The lookup results workbook reads as the output of the seeded Person Lookup run that succeeded. */
function lookupOrigin({ now, profileId }: Seed) {
  const run = planCopySeed({ now, existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities, profileId,
    buildId: COPY_HISTORY_SEED_BUILD }).runs.find(row => row.workflow.id === "person-lookup" && row.state === "succeeded");
  if (run === undefined) throw new Error("docs-demo-lookup-run-missing");
  const { runId, enqueuedAt } = run.run.envelope;
  return WorkbookLibraryOriginSchema.parse({ kind: "workflow", runId, partitionDay: searchPartitionDay(new Date(enqueuedAt)), workflowId: run.workflow.id,
    workflowLabel: run.workflow.label, rowCount: demoPeople.length, rowSubject: "person" });
}

/** Leaves the library holding exactly this seed's workbooks and returns the roster's id for the chat's link. */
function seedWorkbooks(repository: Authority["workbooks"], seed: Seed): string {
  const at = seed.now.toISOString(), current = new Map<string, string>();
  for (const [name, column, states, tags, pinned, hours] of books) {
    const values = [["Name", "EID", "Email", column], ...demoPeople.map((person, index) => [...person, bookState(states, index)])];
    const origin = name === lookupBook[0] ? lookupOrigin(seed) : { kind: "local" as const };
    // A workbook's contents and source run are fixed once it is created, so the id names them and a changed one is a new workbook.
    const libraryId = demoId(name, sha256Hex(canonicalJsonStringify({ values, tags, pinned, origin })));
    current.set(name, libraryId);
    if (repository.read(libraryId) === undefined) {
      const savedAt = new Date(seed.now.getTime() - hours * 3_600_000).toISOString();
      const workbook = { name, libraryId, themes: [], hasFormulas: false,
        sheets: [{ id: "roster", name: "Roster", hidden: [], width: values[0]?.length, headerRow: 1,
          rows: values.map((cells, index) => ({ id: `row-${index + 1}`, cells: cells.map(value => ({ value })) })) }] };
      repository.create(SavedWorkbookSchema.parse({ libraryId, version: 1, createdAt: savedAt, savedAt, workbook }), origin);
    }
    // The repository replays an action it already holds, so a seed stopped between these writes finishes on the next run.
    const changes = [...(pinned ? [{ kind: "pin" as const }] : []), ...(tags.length === 0 ? [] : [{ kind: "set-tags" as const, tags: [...tags] }])];
    changes.forEach((change, index) => repository.libraryAction(libraryId,
      { operationId: demoId(libraryId, change.kind), expectedRevision: index + 1, expectedVersion: 1, change }, at));
  }
  const kept = new Set(current.values());
  for (const { libraryId, version, state } of repository.catalog()) {
    if (!kept.has(libraryId)) repository.libraryAction(libraryId,
      { operationId: demoId(libraryId, "remove"), expectedRevision: state.revision, expectedVersion: version, change: { kind: "remove" } }, at);
  }
  const roster = current.get(rosterBook[0]);
  if (roster === undefined) throw new Error("docs-demo-roster-missing");
  return roster;
}

const plain = (text: string) => ({ kind: "plain" as const, text });
const usage = { state: "measured" as const, inputTokens: 0, outputTokens: 0, totalTokens: 0, callCount: 0 };

/** One saved chat: an answer that reads the roster workbook, then a dry-run start waiting for the operator's yes. */
function seedChat({ assistantHistory: history, assistantProposals: proposals }: Authority, { now, profileId }: Seed, roster: string): void {
  // The chat links the roster, so its id follows the roster's.
  const at = now.toISOString(), conversationId = demoId("assistant-proposal", roster), id = (part: string) => deriveStableUuid(conversationId, part);
  history.reclaimExpired(at);
  // The proposal is the last write, so a chat that has it is complete. Any other chat is an earlier seed's or one a stopped seed left half-written.
  const complete = proposals.read(id("proposal")) !== undefined;
  for (const chat of history.list(at).chats) {
    if (chat.id === conversationId && complete) continue;
    history.apply({ operation: "clear", conversationId: chat.id, expectedRevision: chat.revision }, at);
  }
  if (complete) return;
  const created = history.apply({ operation: "create", conversationId, title: "Review today’s sample queue" }, at);
  if (created.state !== "saved") throw new Error("docs-demo-chat-not-saved");
  let revision = created.revision;
  type Reply = Pick<NonNullable<AssistantM1Settlement["reply"]>, "kind" | "parts" | "actionId">;
  const turn = (key: string, text: string, reply: (accepted: { revision: number; messageId: string }) => Reply) => {
    const messageId = id(`${key}-ask`);
    const accepted = history.accept({ conversationId, expectedRevision: revision, messageId, text, modelText: text, subjectRef: null,
      attachments: [], proposalAnswer: null, now: at });
    if (accepted.state !== "accepted") throw new Error("docs-demo-chat-not-saved");
    const settled = history.settle(accepted, { delivery: "answered", usage,
      reply: { id: id(`${key}-reply`), modelText: "Sample reply.", ...reply({ revision: accepted.revision, messageId }) } }, at);
    if (settled === undefined) throw new Error("docs-demo-chat-not-saved");
    revision = settled;
  };
  const pending = demoPeople.filter((_, index) => bookState(rosterBook[2], index) === "Pending review");
  turn("roster", "Who on the Work Study roster is still pending review?", () => ({ kind: "answer", parts: [
    { kind: "text", runs: [plain(`${String(pending.length)} people on `),
      { kind: "link", label: "Sample Work Study Roster", target: { kind: "workbook", libraryId: roster } }, plain(" are pending review:")] },
    { kind: "bullets", items: pending.map(([name, eid]) => [{ kind: "value", value: name }, plain(" · EID "), { kind: "value", value: eid }]) }] }));
  const descriptor = WORKFLOW_MODULES.find(module => module.descriptor.id === "separations")?.descriptor;
  if (descriptor === undefined) throw new Error("docs-demo-workflow-missing");
  const [person] = demoPeople[4], documentNumber = "4510", step = dryRunStopStep(descriptor);
  let issued: AssistantProposalSnapshot | undefined;
  turn("start", `Start a Separations dry run for ${person}, document ${documentNumber}.`, ({ revision: rendered, messageId }) => {
    const base = { id: id("proposal"), profileId, conversationId, revision: rendered, renderedMessageId: id("start-reply"), sourceMessageId: messageId,
      label: `Start ${descriptor.label}`, dryRun: true, createdAt: at,
      options: { browserMode: "headless" as const, captureBrowserScreenshots: false, priority: "interactive" as const },
      rows: [{ id: id("proposal-row"), ordinal: 1, title: person, display: { kind: "document" as const, documentNumber },
        operation: { kind: "workflow-start" as const, workflowId: descriptor.id, submission: { documentNumber }, reviewed: sha256Hex("relay-docs-demo-proposal") } }] };
    issued = AssistantProposalSnapshotSchema.parse({ ...base, renderedDigest: assistantProposalDigest(base) });
    return { kind: "proposal", actionId: issued.id, parts: assistantProposalParts({ label: issued.label, dryRun: issued.dryRun, options: issued.options,
      rows: issued.rows, effect: step === undefined ? "Stops before the commit." : `Stops before the commit: ${step}.` }) };
  });
  if (issued !== undefined) proposals.issue(issued);
}

/** The demo's workbooks and saved chat. A refresh replaces what an earlier seed left. */
export function seedDemoContent(authority: Authority, seed: Seed): void {
  seedChat(authority, seed, seedWorkbooks(authority.workbooks, seed));
}

function seedLocalStore(admission: RuntimeAdmission, seed: Seed): void {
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
    busyTimeoutMs: 1000, migrationOwner: "docs-demo" }, systemClock, undefined, undefined, undefined, credentials);
  try {
    database.bindAssistantEpoch(() => seed.epoch);
    seedDemoContent(database.authority, seed);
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
        withOperationProof(() => seedLocalStore(admission, { now, profileId, epoch: machine.readProfileRegistry().sessionGeneration }));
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
