import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { createChatGptAccountService } from "../../../src/backend/accounts/chatgpt-account-service.js";
import { createAssistantActivityQuery } from "../../../src/backend/assistant/activity.js";
import { AssistantToolRefusal, referenceSchema, type AssistantPlugin, type AssistantReadTool } from "../../../src/backend/assistant/plugins/plugin.js";
import { peoplePlugin } from "../../../src/backend/assistant/plugins/people/index.js";
import { ASSISTANT_TOOL_NAMESPACE, createAssistantPlugins } from "../../../src/backend/assistant/plugins/registry.js";
import type { failurePatternsPlugin } from "../../../src/backend/assistant/plugins/failure-patterns/index.js";
import type { ProposalCheckFailure } from "../../../src/backend/assistant/proposal-guard.js";
import { assistantWorkflowFacts } from "../../../src/backend/assistant/plugins/workflows/facts.js";
import { composeAssistant } from "../../../src/backend/app/composition/dashboard/assistant.js";
import { AssistantCommandAttributionSchema, CommandResultSchema, type CommandRequest } from "../../../src/rules/commands/commands.js";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { createChatGptCredentialRepository } from "../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { AssistantInferenceRequestSchema, AssistantM1RespondEnvelopeSchema, assistantProposalDigest, type AssistantM1Request, type AssistantM1RespondEnvelope, type AssistantSessionClaim, type AssistantSessionOutcome } from "../../../src/models/dashboard/assistant.js";
import { projectWorkbookCompatibility, WorkbookLibraryEntrySchema } from "../../../src/models/dashboard/workbook-library.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../../src/models/workflows/ocr/roster.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint } from "../../../src/models/config/settings.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { OcrSourceUploadSchema } from "../../../src/models/ocr/review.js";
import { FingerprintSchema, IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import type { JsonValue } from "../../../src/rules/validation/canonical-json.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { emergencyContactWorkflow } from "../../../src/workflows/emergency-contact/workflow.js";
import { createBoundProfileFixture, openBoundDatabaseFixture } from "./admission-fixture.js";
import { createSettingsAuthorityTestWorld } from "./backend/settings-authority-world.js";
import { assistantM1HistoryFixture } from "./assistant-m1-history-fixture.js";
import { typedProposalFixture } from "./assistant-typed-proposals.js";
import { completedResponseStream, partialTextStream } from "./chatgpt-response-stream.js";
import { EXECUTOR_EID, personLookupQueuedRun } from "./phase1f-executor-harness.js";

const MODEL = "gpt-6.1-sol";
const DAY = "2026-10-12";
export const SCENARIO_PERSON = { eid: EXECUTOR_EID, name: "Synthetic Scenario Person" } as const;

const ProviderBody = AssistantInferenceRequestSchema.safeExtend({
  store: z.literal(false), stream: z.literal(true), parallel_tool_calls: z.literal(false), include: z.tuple([z.literal("reasoning.encrypted_content")]),
});
type ProviderBody = z.infer<typeof ProviderBody>;
type ProviderStep = string | { readonly tool: string; readonly args: JsonValue } | null;
type Budget = Readonly<{ largestRequest: number; total: number }>;
type Measurement = Budget & { readonly contributors: readonly Readonly<{ label: string; tokens: number }>[] };

interface TurnObservation {
  readonly envelope: AssistantM1RespondEnvelope;
  readonly requests: readonly ProviderBody[];
  readonly measurement: Measurement;
  readonly activity: ReturnType<typeof createAssistantActivityQuery>["read"] | undefined;
  readonly proposalStarts: number;
  readonly chainLookups: readonly string[];
  readonly chainStepStates: readonly string[] | undefined;
  readonly pdfUploads: readonly string[];
  readonly sessionStarts: number;
  readonly sessionClaim: Readonly<{ claim: AssistantSessionClaim; outcome: AssistantSessionOutcome }> | undefined;
}

export interface AssistantScenario {
  readonly name: string;
  readonly budget: Budget;
  readonly activity?: { readonly earlierRefusals: number };
  readonly chain?: boolean;
  readonly exactLookupRuns?: number;
  readonly legacyPdfRows?: boolean;
  readonly failurePatterns?: Parameters<typeof failurePatternsPlugin>[0];
  readonly plugins?: readonly AssistantPlugin[];
  readonly guard?: Readonly<{
    previous?: readonly Readonly<Parameters<ReturnType<typeof typedProposalFixture>["separation"]>>[];
    failure?: ReturnType<typeof typedProposalFixture>["knobs"]["failure"];
  }>;
  readonly pdfRoster?: "saved" | "missing";
  readonly turns: readonly Readonly<{
    message: string;
    provider: readonly ProviderStep[];
    uploads?: readonly Readonly<{ name: string; mediaType: string; bytes(): Promise<Uint8Array> }>[];
    repeatSend?: boolean;
    changePlan?: boolean;
    separationBeforeTurn?: Readonly<Parameters<ReturnType<typeof typedProposalFixture>["separation"]>>;
    approvalMode?: AssistantM1Request["approvalMode"];
    fullAccess?: boolean;
    revokeAtEffect?: boolean;
    failLookup?: string;
    unknownStart?: boolean;
    advanceEpoch?: boolean;
    stopDryRun?: boolean;
    pdfs?: readonly string[];
    refusePdf?: string;
    refusePdfOccurrence?: number;
    previewTitle?: string;
    preflightFailure?: ProposalCheckFailure;
    check(observation: TurnObservation): void;
  }>[];
}

function scenarioRoster(at: string, saved: boolean): ReturnType<NonNullable<Parameters<typeof composeAssistant>[0]["workbooks"]>> {
  const name = "Synthetic roster", libraryId = "scenario-roster", versionId = "scenario-version", sheet = { id: "people", name: "People" };
  const entry = WorkbookLibraryEntrySchema.parse({ libraryId, version: 1, name, updatedAt: at, rowCount: 1, worksheets: [sheet],
    metadata: { typeId: OCR_ROSTER_TYPE_ID, sharePoint: null },
    type: { id: OCR_ROSTER_TYPE_ID, name: "OCR roster", keyFieldId: "eid", fields: OCR_ROSTER_FIELDS, defaultWorkbookId: null },
    state: { libraryId, revision: 1, selectedVersionId: versionId, removed: false, pinned: false, tags: [], origin: { kind: "local" },
      versions: [{ id: versionId, name: "Reviewed", snapshotId: "synthetic-roster-snapshot", version: 1, savedAt: at, source: "operator" }] } });
  const acceptedCommandId = randomUUID();
  return { catalog: () => [entry], compatibility: workflows => projectWorkbookCompatibility(workflows, [{ libraryId, version: entry.version,
    origin: entry.state.origin, removed: false, sheets: [{ ...sheet, mappings: OCR_ROSTER_FIELDS.map((fieldId, column) => ({ fieldId, column, basis: "manual" })) }] }],
  saved ? [{ workflowId: "emergency-contact", revision: 1, acceptedCommandId, usedAt: at, sources: [{ libraryId, sheetId: sheet.id }] }] : []) };
}

function providerStream(step: ProviderStep, requestNumber: number): string {
  if (step === null) return partialTextStream("Incomplete synthetic reply");
  const item = typeof step === "string"
    ? { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: step }] }
    : { type: "function_call", namespace: ASSISTANT_TOOL_NAMESPACE, name: step.tool, arguments: JSON.stringify(step.args), call_id: `call-${requestNumber}`, status: "completed" };
  return completedResponseStream([item], MODEL, `response-${requestNumber}`, { input_tokens: 4, output_tokens: 2, total_tokens: 6 });
}

const tokens = (bytes: number): number => Math.ceil(bytes / 4);

function measure(requests: readonly { raw: string; body: ProviderBody }[]): Measurement {
  let largestRequest = 0, total = 0;
  const bytesByContributor = new Map<string, number>();
  const add = (label: string, component: unknown) => {
    bytesByContributor.set(label, (bytesByContributor.get(label) ?? 0) + Buffer.byteLength(JSON.stringify(component), "utf8"));
  };
  for (const { raw, body } of requests) {
    const requestTokens = tokens(Buffer.byteLength(raw, "utf8"));
    largestRequest = Math.max(largestRequest, requestTokens);
    total += requestTokens;
    for (const toolNamespace of body.tools) add("tool namespace", toolNamespace);
    for (const item of body.input) {
      if (!("type" in item) && item.role === "developer") add("fixed prompt", item);
      if ("type" in item && item.type === "function_call_output") add(`tool result ${item.namespace}.${item.name} (${item.call_id})`, item);
    }
  }
  const contributors = [...bytesByContributor].sort(([, left], [, right]) => right - left).slice(0, 3)
    .map(([label, bytes]) => ({ label, tokens: tokens(bytes) }));
  return { largestRequest, total, contributors };
}

export function assertScenarioBudget(name: string, budget: Budget, measured: Measurement): void {
  const exceeded = (["largestRequest", "total"] as const).filter(limit => measured[limit] > budget[limit]);
  if (exceeded.length === 0) return;
  const contributors = measured.contributors.map(({ label, tokens: count }) => `${label} (${count})`).join(", ");
  throw new Error(`${name} exceeded ${exceeded.join(" and ")}: largest request ${measured.largestRequest} (budget ${budget.largestRequest}), `
    + `scenario total ${measured.total} (budget ${budget.total}). Largest contributors in estimated tokens: ${contributors}`);
}

export async function runAssistantScenario(scenario: AssistantScenario): Promise<Measurement> {
  const profile = await createBoundProfileFixture();
  const world = createSettingsAuthorityTestWorld();
  try {
    const clock = manualClock(new Date(`${DAY}T12:00:00.000Z`)), at = clock.now().toISOString();
    const { admission, stateRoot } = profile;
    const credentials = createChatGptCredentialRepository({ admission, stateRoot });
    // Seed the test account directly so the scenario never opens an OAuth callback socket.
    await credentials.withLock(async transaction => transaction.replace({
      schemaVersion: 1, revision: 1, hostId: `urn:uuid:${randomUUID()}`, clientId: "oaiapp_fixture",
      registration: { subject: "synthetic-subject", name: "Synthetic", email: "synthetic@example.com" },
      session: { accessToken: "fixture-access", refreshToken: null, idToken: "fixture-id", expiresAt: IsoInstantSchema.parse(`${DAY}T13:00:00.000Z`),
        earliestRefreshAt: null, scopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"], usePlan: true, usage: "available" },
    }, null));

    const requests: { raw: string; body: ProviderBody }[] = [];
    let pending: ProviderStep[] = [], transportError: unknown;
    const account = createChatGptAccountService({ admission, stateRoot, clock, async fetch(url, init) {
      try {
        if (url === "https://api.openai.com/v1/models") {
          return Response.json({ models: [{ slug: MODEL, display_name: "Synthetic", visibility: "list" }] });
        }
        assert.equal(url, "https://api.openai.com/v1/responses", "unexpected synthetic provider URL");
        assert.equal(init?.method, "POST");
        const raw = init?.body;
        assert.ok(typeof raw === "string", "provider request must have a JSON body");
        requests.push({ raw, body: ProviderBody.parse(JSON.parse(raw)) });
        const step = pending.shift();
        assert.ok(step !== undefined, "provider received a request without an answer in the turn script");
        return new Response(providerStream(step, requests.length), { headers: { "content-type": "text/event-stream" } });
      } catch (error) {
        transportError = error;
        throw error;
      }
    } });
    try {
      const activityDb = scenario.activity === undefined && scenario.chain !== true ? undefined
        : (await openBoundDatabaseFixture("assistant-activity-scenario", clock, undefined, undefined, undefined, undefined, async () => profile)).database;
      let epoch = 7;
      activityDb?.bindAssistantEpoch(() => epoch);
      const memoryStore = activityDb === undefined ? assistantM1HistoryFixture({ now: at, acceptedAt: at, profileId: admission.profileBinding.profileId }) : undefined;
      const store = activityDb === undefined ? memoryStore : { history: activityDb.authority.assistantHistory, proposals: () => activityDb.authority.assistantProposals,
        profileId: () => activityDb.getMeta().profileId, epoch: () => epoch };
      try {
        assert.ok(store);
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
        let revokeAtEffect = false, unknownStart = false, stopDryRun = false;
        let failLookup: string | undefined, refusedPdfDigest: string | undefined;
        let pdfMatches = 0, refusePdfOccurrence = 1;
        const chainLookups: string[] = [];
        const pdfUploads: string[] = [];
        const hasPdfs = scenario.turns.some(turn => turn.pdfs !== undefined);
        const pdfDescriptor = hasPdfs ? compileWorkflow({ ...emergencyContactWorkflow,
          requiredWorkbookFields: [], workbookReference: undefined, workbookCheck: undefined }).descriptor : undefined;
        const pdfPlan = z.object({ submissions: z.array(z.object({ document: z.object({ sha256: z.string() }) })) });
        const personRun = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
        const personQuery = z.strictObject({ query: z.string().min(1) });
        const readPerson: AssistantReadTool = {
          kind: "read", tier: "read", name: "read_person", description: "Look up the person referenced in the operator's request.",
          parameters: personQuery, output: z.strictObject({ person: referenceSchema("P") }),
          privacy: [{ path: "person", origin: "repository-authored" }],
          async invoke(input, context) {
            const { query } = personQuery.parse(input);
            if (context.references.expandArgument(query, ["E"]) !== SCENARIO_PERSON.eid) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
            const person = context.references.issue("P", personRun.envelope.runId, SCENARIO_PERSON.name, SCENARIO_PERSON.eid, personRun.version);
            return { person };
          },
        };
        const findPeople: AssistantReadTool = { ...readPerson, name: "find_people", privacy: [],
          output: z.strictObject({ people: z.array(z.strictObject({ person: referenceSchema("P") })), more: z.boolean(), morePeople: z.boolean() }),
          async invoke(input, context) {
            const { query } = personQuery.parse(input);
            chainLookups.push(query);
            if (query === failLookup) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
            const person = context.references.issue("P", personRun.envelope.runId, SCENARIO_PERSON.name, SCENARIO_PERSON.eid, personRun.version);
            return { people: [{ person }], more: false, morePeople: false };
          },
        };
        // The Full access scenarios join the assistant fixture to a real Settings command store.
        const authority = { assistantProposals: proposalStore, assistantHistory: store.history,
          startPlans: { get: (id: string) => { const planned = proposals.ports.plannedInputs(id); return planned === undefined ? undefined : { plannedAt: planned.capturedAt, planned: planned.runs }; } },
          settingsCurrent: settings?.database.authority.settingsCurrent, commands: settings?.database.authority.commands, commandAudits: settings?.database.authority.commandAudits,
          runtimeConfig: settings?.database.authority.runtimeConfig ?? { get: () => ({ configSnapshotId: "scenario", configFingerprint: "scenario" }) },
          configSnapshots: settings?.database.authority.configSnapshots ?? { get: () => ({ fingerprint: "scenario", config: { browser: { headless: true } } }) } };
        const retainedRuns = new Map<string, z.infer<typeof RunRecordSchema>>();
        const starts = { ...proposals.ports, ...(pdfDescriptor === undefined ? {} : {
          descriptors: { resolve: (id: string) => id === pdfDescriptor.id ? pdfDescriptor : proposals.ports.descriptors.resolve(id) },
        }), ...(pdfDescriptor === undefined && scenario.pdfRoster === undefined ? {} : {
          attachment: (conversationId: string, id: string) => store.history.attachment(conversationId, id, at),
          ocrSources: () => ({ async upload({ bytes, fileName, mediaType }: Parameters<ReturnType<typeof proposals.ports.ocrSources>["upload"]>[0]) {
            pdfUploads.push(new TextDecoder().decode(bytes));
            return OcrSourceUploadSchema.parse({ artifact: { id: randomUUID(), sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength, mediaType },
              fileName, uploadedAt: at, uploadedBy: "local-operator" });
          } }),
          plans: { plan: (...args: Parameters<typeof proposals.ports.plans.plan>) => {
            if (refusedPdfDigest !== undefined && pdfPlan.safeParse(args[0]).data?.submissions.some(entry => entry.document.sha256 === refusedPdfDigest)
              && ++pdfMatches === refusePdfOccurrence)
              throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
            return proposals.ports.plans.plan(...args);
          } },
        }), runs: { read(id: string) {
          const completed = scenario.chain === true ? retainedRuns.get(id) : undefined;
          return completed === undefined ? proposals.ports.runs.read(id) : { state: "present" as const, run: completed, disposition: "live" as const };
        } }, submit(command: CommandRequest, attribution: unknown) {
          if (revokeAtEffect) saveFullAccess(false);
          composed.assertEffect(command.commandId, command);
          proposals.submitted.push({ command, attribution });
          if (unknownStart && command.family === "start")
            return Promise.resolve(CommandResultSchema.parse({ state: "pending", commandId: command.commandId }));
          const ownerAttribution = AssistantCommandAttributionSchema.parse(attribution);
          assert.equal(ownerAttribution.kind, "assistant");
          const { binding } = ownerAttribution;
          const proposal = binding.kind === "proposal" ? proposalStore.read(binding.proposalId)?.snapshot : undefined;
          const dryRun = binding.kind === "proposal" ? proposal?.chainSteps?.find(step => step.rowIds.includes(binding.rowId))?.dryRun ?? proposal?.dryRun
            : proposalStore.sessions.byCommand(command.commandId)?.claim.dryRun;
          const run = command.family === "start" ? proposals.run(dryRun) : undefined;
          if (activityDb !== undefined && run !== undefined) retainedRuns.set(run.envelope.runId,
            RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, enqueuedAt: at }, createdAt: at, updatedAt: at,
              ...(scenario.chain !== true || stopDryRun ? {} : { lifecycle: { state: "terminal", outcome: "done", endedAt: at },
                version: 2, claimGeneration: 1, completion: { schemaVersion: 1, kind: "done", expectedVersion: 1,
                  authorizedAt: at, claim: { workerId: "scenario-worker", claimGeneration: 1 }, resultDigest: "a".repeat(64) } }) }));
          const runId = run?.envelope.runId ?? (command.family === "run" ? command.target.runId : undefined);
          return Promise.resolve(CommandResultSchema.parse({ state: "applied", commandId: command.commandId, affectedTargets: [
            ...(command.family === "start" ? [{ family: "start", ...command.target }] : []), ...(runId === undefined ? [] : [{ family: "run", runId }]),
          ] }));
        } };
        const unused = () => { throw new Error("unexpected Activity scenario tool read"); };
        const chainPeople = scenario.exactLookupRuns === undefined ? { domain: "people", tools: [findPeople] } : peoplePlugin({ search: unused,
          findLookupRuns(eid) {
            assert.equal(eid, SCENARIO_PERSON.eid);
            return Array.from({ length: scenario.exactLookupRuns ?? 0 }, () => ({ runId: randomUUID(), version: 1, day: DAY, status: "queued", label: "Synthetic lookup" }));
          } }, id => id);
        const includesSeparations = settings !== undefined || scenario.guard !== undefined || scenario.failurePatterns !== undefined || scenario.chain === true;
        const facts = () => assistantWorkflowFacts(DESCRIPTORS.filter(descriptor => descriptor.id === "person-lookup"
          || includesSeparations && descriptor.id === "separations" || (hasPdfs || scenario.pdfRoster !== undefined) && descriptor.id === "emergency-contact"));
        const activity = activityDb === undefined ? undefined : createAssistantActivityQuery({ clock, assertCurrent() {}, workflowLabel: () => "Person Lookup",
          database: { getMeta: () => activityDb.getMeta(), withAuthorityReadSnapshot: work => activityDb.withAuthorityReadSnapshot(work),
            authority: { ...activityDb.authority, runs: { ...activityDb.authority.runs, get: id => retainedRuns.get(id) } } } });
        const roster = scenario.pdfRoster === undefined ? undefined : scenarioRoster(at, scenario.pdfRoster === "saved");
        const composed: ReturnType<typeof composeAssistant> = composeAssistant({ database: { authority, withAuthorityReadSnapshot: (work: () => unknown) => work(),
          withAuthorityTransaction: (work: (repositories: unknown) => unknown) => activityDb === undefined ? work(authority) : activityDb.withAuthorityTransaction(() => work(authority)) } as unknown as Parameters<typeof composeAssistant>[0]["database"], starts,
          ...(scenario.chain && activityDb !== undefined ? { chainStore: activityDb.authority.assistantChains } : {}),
          ...(roster === undefined ? {} : { workbooks: () => roster }),
          onRunChange(runId) {
            assert.ok(stopDryRun);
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
        const service = composed.assistant;
        const conversationId = randomUUID(), signal = new AbortController().signal;
        assert.equal(service.history({ operation: "create", conversationId, title: scenario.name }).state, "saved");
        const respond = (request: Pick<AssistantM1Request, "expectedRevision" | "messageId" | "message" | "approvalMode" | "attachments">) =>
          service.respond({ ...request, conversationId }, signal);
        const privateValues = new Set<string>([SCENARIO_PERSON.name, SCENARIO_PERSON.eid, personRun.envelope.runId]);

        const earlierRefusals = scenario.activity?.earlierRefusals ?? 0;
        for (let index = 0, revision = 1, refusedChat = ""; index < earlierRefusals; index++) {
          const now = new Date(Date.parse(`${DAY}T11:50:00.000Z`) + index * 1000).toISOString();
          if (index % 70 === 0) {
            refusedChat = randomUUID();
            assert.equal(store.history.apply({ operation: "create", conversationId: refusedChat, title: "Earlier requests" }, now).state, "saved");
            revision = 1;
          }
          const attempt = store.history.accept({ conversationId: refusedChat, messageId: randomUUID(), expectedRevision: revision,
            text: "Earlier request", modelText: "Earlier request", subjectRef: null, attachments: [], proposalAnswer: null, now });
          assert.ok(attempt.state === "accepted");
          const settled = store.history.settle(attempt, { delivery: "refused", code: "ASSISTANT_LIMIT",
            usage: { state: "measured", callCount: 1, inputTokens: 4, outputTokens: 2, totalTokens: 6 } }, now);
          assert.ok(settled !== undefined);
          revision = settled;
        }

        for (const turn of scenario.turns) {
          if (turn.advanceEpoch === true) epoch++;
          const view = service.conversation(conversationId);
          assert.ok(view);
          if (turn.changePlan) proposals.knobs.configFingerprint = "f".repeat(64);
          proposals.knobs.failure = turn.preflightFailure ?? scenario.guard?.failure;
          proposals.knobs.previewTitle = turn.previewTitle;
          if (turn.separationBeforeTurn !== undefined) proposals.separation(...turn.separationBeforeTurn);
          if (turn.fullAccess !== undefined) saveFullAccess(turn.fullAccess);
          revokeAtEffect = turn.revokeAtEffect ?? false;
          failLookup = turn.failLookup;
          unknownStart = turn.unknownStart === true;
          stopDryRun = turn.stopDryRun === true;
          refusedPdfDigest = turn.refusePdf === undefined ? undefined : createHash("sha256").update(turn.refusePdf).digest("hex");
          pdfMatches = 0;
          refusePdfOccurrence = turn.refusePdfOccurrence ?? 1;
          const attachmentIds: string[] = [];
          for (const pdf of turn.pdfs ?? []) {
            const staged = await service.stage({ conversationId, contentType: "application/pdf", name: "form.pdf",
              read: () => Promise.resolve(new TextEncoder().encode(pdf)) }, signal);
            assert.ok(staged.state === "staged");
            attachmentIds.push(staged.attachment.id);
            privateValues.add(staged.attachment.id);
          }
          pending = [...turn.provider];
          const firstRequest = requests.length;
          for (const { mediaType, name, bytes } of turn.uploads ?? []) {
            const staged = await service.stage({ conversationId, contentType: mediaType, name, read: bytes }, signal);
            assert.equal(staged.state, "staged", JSON.stringify(staged));
            attachmentIds.push(staged.attachment.id);
          }
          const request = {
            expectedRevision: view.revision, messageId: randomUUID(), message: turn.message, approvalMode: turn.approvalMode,
            ...(attachmentIds.length === 0 ? {} : { attachments: attachmentIds }),
          };
          const envelope = AssistantM1RespondEnvelopeSchema.parse(await respond(request));
          if (turn.repeatSend) {
            const effects = proposals.submitted.length;
            assert.equal((await respond(request)).kind, "delivery");
            assert.equal(proposals.submitted.length, effects);
          }
          if (transportError !== undefined) throw new Error("Synthetic provider transport failed", { cause: transportError });
          assert.equal(pending.length, 0, `${scenario.name} has unused provider answers for a turn`);
          if (envelope.kind === "result" && envelope.result.state === "answered") {
            for (const part of envelope.result.reply.parts) if (part.kind === "session") privateValues.add(part.runId);
          }
          const sessionCommands = proposals.submitted.filter(({ command }) => proposalStore.sessions.byCommand(command.commandId) !== undefined);
          const lastSession = sessionCommands.at(-1);
          const turnRequests = requests.slice(firstRequest);
          turn.check({ envelope, requests: turnRequests.map(({ body }) => body), measurement: measure(turnRequests), activity: service.activity,
            chainLookups: [...chainLookups], chainStepStates: composed.chains?.latest(conversationId)?.steps.map(step => step.state), pdfUploads: [...pdfUploads],
            proposalStarts: proposals.submitted.length - sessionCommands.length,
            sessionStarts: sessionCommands.length, sessionClaim: lastSession === undefined ? undefined : proposalStore.sessions.byCommand(lastSession.command.commandId) });
        }

        for (const [index, { raw }] of requests.entries()) {
          for (const value of privateValues) assert.equal(raw.includes(value), false, `${scenario.name} request ${index + 1} exposed fixture data`);
        }
        return measure(requests);
      } finally { memoryStore?.database.close(); activityDb?.close(); }
    } finally { await account.close(); }
  } finally { await world.cleanup(); await profile.close(); }
}
