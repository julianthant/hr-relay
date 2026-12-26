import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { createAssistantActivityQuery } from "../../../src/backend/assistant/activity.js";
import { AssistantToolRefusal, referenceSchema, type AssistantReadTool } from "../../../src/backend/assistant/plugins/plugin.js";
import { peoplePlugin } from "../../../src/backend/assistant/plugins/people/index.js";
import { createAssistantPlugins } from "../../../src/backend/assistant/plugins/registry.js";
import { assistantWorkflowFacts } from "../../../src/backend/assistant/plugins/workflows/facts.js";
import { composeAssistant } from "../../../src/backend/app/composition/dashboard/assistant.js";
import { AssistantCommandAttributionSchema, CommandResultSchema, type CommandRequest } from "../../../src/rules/commands/commands.js";
import { bindWorkflowDelegationTargets } from "../../../src/workflow-kit/workflow.js";
import { DESCRIPTORS, READABLE_WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { assistantProposalDigest } from "../../../src/models/dashboard/assistant.js";
import { projectWorkbookCompatibility, WorkbookLibraryEntrySchema } from "../../../src/models/dashboard/workbook-library.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../../src/models/workflows/ocr/roster.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint } from "../../../src/models/config/settings.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { OcrSourceUploadSchema } from "../../../src/models/ocr/review.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import type { manualClock } from "../../../src/rules/time/clock.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { emergencyContactWorkflow } from "../../../src/workflows/emergency-contact/workflow.js";
import { type createBoundProfileFixture, openBoundDatabaseFixture } from "./admission-fixture.js";
import type { createSettingsAuthorityTestWorld } from "./backend/settings-authority-world.js";
import { assistantM1HistoryFixture } from "./assistant-m1-history-fixture.js";
import { typedProposalFixture } from "./assistant-typed-proposals.js";
import { EXECUTOR_EID, personLookupQueuedRun } from "./phase1f-executor-harness.js";

import type { AssistantScenario } from "./assistant-scenario.js";
import { DAY, MODEL, type scenarioProvider } from "./assistant-scenario-provider.js";
export const SCENARIO_PERSON = { eid: EXECUTOR_EID, name: "Synthetic Scenario Person" } as const;
function scenarioRoster(at: string, saved: boolean): ReturnType<NonNullable<Parameters<typeof composeAssistant>[0]["workbooks"]>> {
  const name = "Synthetic roster", libraryId = "scenario-roster", sheet = { id: "people", name: "People" };
  const entry = WorkbookLibraryEntrySchema.parse({ libraryId, version: 1, name, updatedAt: at, rowCount: 1, worksheets: [sheet],
    metadata: { typeId: OCR_ROSTER_TYPE_ID, sharePoint: null },
    type: { id: OCR_ROSTER_TYPE_ID, name: "OCR roster", keyFieldId: "eid", fields: OCR_ROSTER_FIELDS, defaultWorkbookId: null },
    state: { libraryId, revision: 1, removed: false, pinned: false, tags: [], origin: { kind: "local" } } });
  const acceptedCommandId = randomUUID();
  return { catalog: () => [entry], compatibility: workflows => projectWorkbookCompatibility(workflows, [{ libraryId, version: entry.version,
    origin: entry.state.origin, removed: false, sheets: [{ ...sheet, mappings: OCR_ROSTER_FIELDS.map((fieldId, column) => ({ fieldId, column, basis: "manual" })) }] }],
  saved ? [{ workflowId: "emergency-contact", revision: 1, acceptedCommandId, usedAt: at, sources: [{ libraryId, sheetId: sheet.id }] }] : []) };
}

export async function scenarioStorage(scenario: AssistantScenario, profile: Awaited<ReturnType<typeof createBoundProfileFixture>>, clock: ReturnType<typeof manualClock>, at: string) {
  const { admission } = profile;
  const activityDb = scenario.activity === undefined && scenario.chain !== true ? undefined
    : (await openBoundDatabaseFixture("assistant-activity-scenario", clock, { profileFixture: async () => profile })).database;
  let epoch = 7;
  activityDb?.bindAssistantEpoch(() => epoch);
  const memoryStore = activityDb === undefined ? assistantM1HistoryFixture({ now: at, acceptedAt: at, profileId: admission.profileBinding.profileId }) : undefined;
  const store = activityDb === undefined ? memoryStore : { history: activityDb.authority.assistantHistory, proposals: () => activityDb.authority.assistantProposals,
    profileId: () => activityDb.getMeta().profileId, epoch: () => epoch };
  return { activityDb, memoryStore, store, advanceEpoch: () => { epoch++; } };
}

type Storage = Awaited<ReturnType<typeof scenarioStorage>>;
type Store = NonNullable<Storage["store"]>;
type Provider = Awaited<ReturnType<typeof scenarioProvider>>;
function scenarioPdfDescriptor() {
  const descriptor = compileWorkflow({ ...emergencyContactWorkflow,
    requiredWorkbookFields: [], workbookReference: undefined, workbookCheck: undefined }).descriptor;
  const others = READABLE_WORKFLOW_MODULES.map(module => module.descriptor).filter(entry => entry.id !== descriptor.id);
  bindWorkflowDelegationTargets([descriptor, ...others]);
  return descriptor;
}

export async function scenarioState(scenario: AssistantScenario, world: ReturnType<typeof createSettingsAuthorityTestWorld>, store: Store, at: string) {
  const owner = () => ({ profileId: store.profileId(), epoch: store.epoch() });
  const proposals = typedProposalFixture(store, at), nativeProposals = store.proposals();
  const proposalStore = scenario.legacyPdfRows === true ? { ...nativeProposals, issue(snapshot: Parameters<typeof nativeProposals.issue>[0]) {
    const rows = snapshot.rows.map(row => {
      if (row.operation.kind !== "workflow-start" || row.operation.attachmentId === undefined) return row;
      const { attachmentId: _attachmentId, ...operation } = row.operation;
      return { ...row, operation };
    });
    const legacy = { ...snapshot, rows };
    return nativeProposals.issue({ ...legacy, renderedDigest: FingerprintSchema.parse(assistantProposalDigest(legacy)) });
  } } : nativeProposals;
  for (const earlier of scenario.guard?.previous ?? []) proposals.separation(...earlier);
  const settings = scenario.turns.some(turn => turn.approvalMode === "full-access") ? await world.fixture() : undefined;
  const saveFullAccess = (enabled: boolean) => {
    assert.ok(settings);
    const patch = { "preferences.assistantFullAccess": { set: enabled } };
    assert.equal(settings.execute({ family: "settings", type: "apply-settings", commandId: randomUUID(), requestedAt: at, requestedBy: "local-operator",
      source: "settings-surface", target: { expectedRevision: settings.database.authority.settingsCurrent.get()?.revision ?? 1 },
      payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } }).state, "applied");
  };
  const controls: { revokeAtEffect: boolean; unknownStart: boolean; stopDryRun: boolean; failLookup?: string; duringLookup?: () => Promise<void>;
    duringRun?: () => Promise<void>;
    refusedPdfDigest?: string; pdfMatches: number; refusePdfOccurrence: number } = {
    revokeAtEffect: false, unknownStart: false, stopDryRun: false, pdfMatches: 0, refusePdfOccurrence: 1,
  };
  const chainLookups: string[] = [];
  const pdfUploads: string[] = [];
  const hasPdfs = scenario.turns.some(turn => turn.pdfs !== undefined);
  const pdfDescriptor = hasPdfs ? scenarioPdfDescriptor() : undefined;
  const pdfPlan = z.object({ submissions: z.array(z.object({ document: z.object({ sha256: z.string() }) })) });
  const authority = { assistantProposals: proposalStore, assistantHistory: store.history,
    startPlans: { get: (id: string) => { const planned = proposals.ports.plannedInputs(id); return planned === undefined ? undefined : { plannedAt: planned.capturedAt, planned: planned.runs }; } },
    settingsCurrent: settings?.database.authority.settingsCurrent, commands: settings?.database.authority.commands, commandAudits: settings?.database.authority.commandAudits,
    runtimeConfig: settings?.database.authority.runtimeConfig ?? { get: () => ({ configSnapshotId: "scenario", configFingerprint: "scenario" }) },
    configSnapshots: settings?.database.authority.configSnapshots ?? { get: () => ({ fingerprint: "scenario", config: { browser: { headless: true } } }) } };
  const retainedRuns = new Map<string, z.infer<typeof RunRecordSchema>>();
  return { scenario, store, at, owner, proposals, proposalStore, settings, saveFullAccess, controls, chainLookups, pdfUploads,
    hasPdfs, pdfDescriptor, pdfPlan, authority, retainedRuns };
}

type State = Awaited<ReturnType<typeof scenarioState>>;
function peopleTools({ controls, chainLookups }: State) {
  const personRun = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
  const personQuery = z.strictObject({ query: z.string().min(1) });
  const readPerson: AssistantReadTool = {
    kind: "read", tier: "read", name: "read_person", description: "Look up the person referenced in the operator's request.",
    parameters: personQuery, output: z.strictObject({ person: referenceSchema("P") }),
    privacy: [{ path: "person", origin: "repository-authored" }],
    async invoke(input, context) {
      const { query } = personQuery.parse(input);
      if (context.references.expandArgument(query, ["E"]) !== SCENARIO_PERSON.eid) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
      const person = context.references.issue("P", personRun.envelope.runId, SCENARIO_PERSON.name, { expand: SCENARIO_PERSON.eid, version: personRun.version });
      return { person };
    },
  };
  const findPeople: AssistantReadTool = { ...readPerson, name: "find_people", privacy: [],
    output: z.strictObject({ people: z.array(z.strictObject({ person: referenceSchema("P") })), more: z.boolean(), morePeople: z.boolean() }),
    async invoke(input, context) {
      const { query } = personQuery.parse(input);
      chainLookups.push(query);
      if (controls.duringLookup !== undefined) await controls.duringLookup();
      if (query === controls.failLookup) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
      const person = context.references.issue("P", personRun.envelope.runId, SCENARIO_PERSON.name, { expand: SCENARIO_PERSON.eid, version: personRun.version });
      return { people: [{ person }], more: false, morePeople: false };
    },
  };
  return { readPerson, findPeople, personRun };
}

function requestedDryRun({ proposalStore }: State, command: CommandRequest, attribution: unknown) {
  const ownerAttribution = AssistantCommandAttributionSchema.parse(attribution);
  assert.equal(ownerAttribution.kind, "assistant");
  const { binding } = ownerAttribution;
  const proposal = binding.kind === "proposal" ? proposalStore.read(binding.proposalId)?.snapshot : undefined;
  return binding.kind === "proposal" ? proposal?.chainSteps?.find(step => step.rowIds.includes(binding.rowId))?.dryRun ?? proposal?.dryRun
    : proposalStore.sessions.byCommand(command.commandId)?.claim.dryRun;
}

async function submitScenario(state: State, activityDb: Storage["activityDb"], command: CommandRequest, attribution: unknown) {
  const { proposals, scenario, retainedRuns, at, controls } = state;
  proposals.submitted.push({ command, attribution });
  if (controls.unknownStart && command.family === "start")
    return Promise.resolve(CommandResultSchema.parse({ state: "pending", commandId: command.commandId }));
  const dryRun = requestedDryRun(state, command, attribution);
  const run = command.family === "start" ? proposals.run(dryRun) : undefined;
  if (run !== undefined && controls.duringRun !== undefined) {
    retainedRuns.set(run.envelope.runId, run);
    await controls.duringRun();
  }
  if (activityDb !== undefined && run !== undefined) retainedRuns.set(run.envelope.runId,
    RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, enqueuedAt: at }, createdAt: at, updatedAt: at,
      ...(scenario.chain !== true || controls.stopDryRun ? {} : { lifecycle: { state: "terminal", outcome: "done", endedAt: at },
        version: 2, claimGeneration: 1, completion: { schemaVersion: 1, kind: "done", expectedVersion: 1,
          authorizedAt: at, claim: { workerId: "scenario-worker", claimGeneration: 1 }, resultDigest: "a".repeat(64) } }) }));
  const runId = run?.envelope.runId ?? (command.family === "run" ? command.target.runId : undefined);
  return Promise.resolve(CommandResultSchema.parse({ state: "applied", commandId: command.commandId, affectedTargets: [
    ...(command.family === "start" ? [{ family: "start", ...command.target }] : []), ...(runId === undefined ? [] : [{ family: "run", runId }]),
  ] }));
}

function scenarioStarts(state: State, activityDb: Storage["activityDb"], composed: () => ReturnType<typeof composeAssistant>) {
  const { proposals, pdfDescriptor, scenario, store, at, pdfUploads, controls, pdfPlan, retainedRuns, saveFullAccess } = state;
  return { ...proposals.ports, ...(pdfDescriptor === undefined ? {} : {
    descriptors: { resolve: (id: string) => id === pdfDescriptor.id ? pdfDescriptor : proposals.ports.descriptors.resolve(id) },
  }), ...(pdfDescriptor === undefined && scenario.pdfRoster === undefined ? {} : {
    attachment: (conversationId: string, id: string) => store.history.attachment(conversationId, id, at),
    ocrSources: () => ({ async upload({ bytes, fileName, mediaType }: Parameters<ReturnType<typeof proposals.ports.ocrSources>["upload"]>[0]) {
      pdfUploads.push(new TextDecoder().decode(bytes));
      return OcrSourceUploadSchema.parse({ artifact: { id: randomUUID(), sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength, mediaType },
        fileName, uploadedAt: at, uploadedBy: "local-operator" });
    } }),
    plans: { plan: (...args: Parameters<typeof proposals.ports.plans.plan>) => {
      if (controls.refusedPdfDigest !== undefined && pdfPlan.safeParse(args[0]).data?.submissions.some(entry => entry.document.sha256 === controls.refusedPdfDigest)
        && ++controls.pdfMatches === controls.refusePdfOccurrence)
        throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
      return proposals.ports.plans.plan(...args);
    } },
  }), runs: { read(id: string) {
    const completed = scenario.chain === true ? retainedRuns.get(id) : undefined;
    return completed === undefined ? proposals.ports.runs.read(id) : { state: "present" as const, run: completed, disposition: "live" as const };
  } }, submit(command: CommandRequest, attribution: unknown) {
    if (controls.revokeAtEffect) saveFullAccess(false);
    composed().assertEffect(command.commandId, command);
    return submitScenario(state, activityDb, command, attribution);
  } };
}

function scenarioPlugins({ scenario, settings, hasPdfs }: State, findPeople: AssistantReadTool) {
  const unused = () => { throw new Error("unexpected Activity scenario tool read"); };
  const chainPeople = scenario.exactLookupRuns === undefined ? { domain: "people", tools: [findPeople] } : peoplePlugin({ search: unused,
    findLookupRuns(eid) {
      assert.equal(eid, SCENARIO_PERSON.eid);
      return Array.from({ length: scenario.exactLookupRuns ?? 0 }, () => ({ runId: randomUUID(), version: 1, day: DAY, status: "queued", label: "Synthetic lookup" }));
    } }, id => id);
  const includesSeparations = settings !== undefined || scenario.guard !== undefined || scenario.failurePatterns !== undefined || scenario.chain === true;
  const facts = () => assistantWorkflowFacts(DESCRIPTORS.filter(descriptor => descriptor.id === "person-lookup"
    || includesSeparations && descriptor.id === "separations" || (hasPdfs || scenario.pdfRoster !== undefined) && descriptor.id === "emergency-contact"));
  return { chainPeople, facts, unused };
}

export function scenarioAssistant(state: State, activityDb: Storage["activityDb"], account: Provider["account"], clock: ReturnType<typeof manualClock>) {
  const { scenario, controls, authority, owner, retainedRuns, at } = state;
  const { readPerson, findPeople, personRun } = peopleTools(state);
  const starts = scenarioStarts(state, activityDb, () => composed);
  const { chainPeople, facts, unused } = scenarioPlugins(state, findPeople);
  const activity = activityDb === undefined ? undefined : createAssistantActivityQuery({ clock, assertCurrent() {}, workflowLabel: () => "Person Lookup",
    database: { getMeta: () => activityDb.getMeta(), withAuthorityReadSnapshot: work => activityDb.withAuthorityReadSnapshot(work),
      authority: { ...activityDb.authority, runs: { ...activityDb.authority.runs, get: id => retainedRuns.get(id) } } } });
  const roster = scenario.pdfRoster === undefined ? undefined : scenarioRoster(at, scenario.pdfRoster === "saved");
  const composed: ReturnType<typeof composeAssistant> = composeAssistant({ database: { authority, withAuthorityReadSnapshot: (work: () => unknown) => work(),
    withAuthorityTransaction: (work: (repositories: unknown) => unknown) => activityDb === undefined ? work(authority) :
      activityDb.withAuthorityTransaction(() => work(authority)) } as unknown as Parameters<typeof composeAssistant>[0]["database"], starts,
    ...(scenario.chain && activityDb !== undefined ? { chainStore: activityDb.authority.assistantChains } : {}),
    ...(roster === undefined ? {} : { workbooks: () => roster }),
    onRunChange(runId) {
      assert.ok(controls.stopDryRun);
      const stopped = retainedRuns.get(runId);
      assert.ok(stopped?.envelope.dryRun && stopped.lifecycle.state === "queued");
      retainedRuns.set(runId, RunRecordSchema.parse({ ...stopped, version: 2, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: at } }));
      composed.chains?.stopRun(runId);
      return () => undefined;
    },
    readPlugins: () => scenario.chain === true ? [chainPeople]
      : activity === undefined ? [{ domain: "people", tools: [readPerson] }, ...(scenario.plugins ?? [])]
      : createAssistantPlugins({ findLookupRuns: unused, runReferenceLabel: unused, search: unused, runDetail: unused, ucpathCheckResult: unused, notifications: unused,
        workbooks: unused, attachment: unused, settings: unused, settingsRecord: unused, edits: { apply: unused, notification: unused, workbooks: unused },
        appliedEdits: { clock, list: unused }, facts }, activity.readForModel, scenario.failurePatterns),
    service: { account, clock, actorId: "local-operator", owner, activity,
      selectedModel: () => ({ preference: { slug: MODEL, effort: "medium" }, assertCurrent() {} }),
      facts,
      runReferenceLabel: () => "Lookup", debugEvents: { emit() {} } } });
  return { composed, personRun };
}
