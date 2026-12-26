import { randomUUID } from "node:crypto";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { OATH_PROFILE, OATH_TARGET, OATH_WITNESS, approvedOathRecord } from "../../fixtures/oath-signature.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { healthyCrmDriver, sessionFactoryHarness } from "../phase1f-executor-harness.js";
import { createRunExecutorTestWorld } from "./run-executor-world.js";
import { canonicalChildExecution } from "./canonical-child-execution.js";
import { testRunLifecycle } from "../../fixtures/run-lifecycle-fixtures.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { oathSignatureWorkflow } from "../../../../src/workflows/oath-signature/workflow.js";
import { UCPATH_OATH_DISPLAYED_EID } from "../../../../src/models/ui/ucpath-oath-signature.js";
import { CRM_ONBOARDING_DISPLAYED_EID, CrmSubjectBindingSchema } from "../../../../src/models/ui/crm-onboarding.js";
import { OathProfileSchema, type OathTarget } from "../../../../src/models/systems/ucpath/oath-signature.js";
import { CrmOathWitnessSchema, CrmReadOathWitness, type CrmOathWitness } from "../../../../src/models/systems/crm/read-oath-witness.js";
import type { z } from "zod";
import { JsonValueSchema } from "../../../../src/rules/validation/canonical-json.js";
import { OcrApprovalReadResultSchema } from "../../../../src/models/processing/ocr/approved-snapshot.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { assertMintedMutationCapability } from "../../../../src/workflow-kit/mutation-capability.js";
import { OathSignatureInputSchema } from "../../../../src/models/workflows/oath-signature/input.js";
import { OathRefusalError } from "../../../../src/models/workflows/oath-signature/refusal.js";
import { requestOathRecheck } from "./oath-signature-recovery.js";

export const oathCompiled = compileWorkflow(oathSignatureWorkflow);
export type OathWorldOptions = {
  dates?: string[];
  externalDates?: string[];
  failRead?: boolean;
  witness?: CrmOathWitness;
  failSave?: "before" | "after" | "wrong-date";
  wrongEmployee?: boolean;
  employmentName?: string;
  unknownEmployment?: boolean;
  dryRun?: boolean;
  input?: unknown;
  refuseApproval?: boolean;
  cancelBeforeSave?: boolean;
  servicenow?: () => import("../../../../src/backend/systems/servicenow/driver-declaration.js").ServicenowDriver;
};

function fakeOathDriver(events: string[], options: OathWorldOptions, now: () => string, beforeSave: () => void) {
  let profile = OathProfileSchema.parse({ ...OATH_PROFILE, dates: options.dates ?? [], explicitEmpty: (options.dates?.length ?? 0) === 0 });
  let prepared: OathTarget | undefined;
  const base = createDeterministicUcpathPersonOrgDriver();
  const snapshot = () => OathProfileSchema.parse({ ...profile, observedAt: now(), ...(options.wrongEmployee === true ? { emplId: "10000002" } : {}) });
  return {
    ...base,
    async searchPersonOrg() {
      events.push("employment");
      const result = await base.searchPersonOrg({ kind: "by-eid", emplId: OATH_TARGET.emplId });
      const selected = result.selection.selected;
      if (selected === null) throw new Error("Oath fixture requires one employee");
      const person = { ...selected, name: options.employmentName ?? OATH_TARGET.expectedName,
        employeeStatus: options.unknownEmployment === true ? "unknown" as const : selected.employeeStatus };
      return { ...result, results: [person], selection: { status: "resolved" as const, selected: person, candidateEids: [person.emplId] } };
    },
    async read(id: Parameters<typeof base.read>[0]) {
      return id === UCPATH_OATH_DISPLAYED_EID ? snapshot().emplId : base.read(id);
    },
    async readOathProfile() {
      events.push("profile-read");
      prepared = undefined;
      if (options.failRead === true) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
      if (options.externalDates !== undefined) {
        profile = OathProfileSchema.parse({ ...profile, dates: options.externalDates, explicitEmpty: options.externalDates.length === 0 });
      }
      return snapshot();
    },
    async stageOathSignature(input: OathTarget) {
      events.push("prepare");
      prepared = input;
      beforeSave();
      return OathProfileSchema.parse({ ...snapshot(), observation: "staged", dates: [input.signatureDate], explicitEmpty: false });
    },
    async saveOathSignature(input: OathTarget, capability: Parameters<typeof base.saveOathSignature>[1]) {
      assertMintedMutationCapability(capability);
      if (prepared?.signatureDate !== input.signatureDate) throw new Error("Oath fixture requires exact preparation");
      events.push("save");
      if (options.failSave === "before") throw new Error("Synthetic lost Save response");
      profile = OathProfileSchema.parse({ ...snapshot(), dates: [options.failSave === "wrong-date" ? "2026-11-02" : input.signatureDate], explicitEmpty: false });
      if (options.failSave === "after") throw new Error("Synthetic Save response lost after persistence");
      return snapshot();
    },
  };
}

function rawOathInput(input: unknown) {
  const canonical = OathSignatureInputSchema.parse(input ?? { emplId: OATH_TARGET.emplId });
  const date = canonical.signatureDate?.split("-");
  return date === undefined ? canonical : { ...canonical, signatureDate: `${date[1]}/${date[2]}/${date[0]}` };
}

function oathExecution(
  h: Awaited<ReturnType<ReturnType<typeof createRunExecutorTestWorld>["executorHarness"]>>,
  events: string[],
  options: OathWorldOptions,
  writeSequencer: ReturnType<typeof createWriteSequencer>,
) {
  const { database, clock, path } = h.authority;
  const taskNotes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
  return canonicalChildExecution({ ...h.deps, taskNotes, writeSequencer, providers: {
    configSnapshots: database.authority.configSnapshots, idFactory: { next: randomUUID }, adapters: {
      "ocr.approved-snapshot": { capability: "ocr.approved-snapshot", async invoke(_request, requestOptions) {
        events.push("approval");
        return { response: { state: "produced", value: { schemaHash: deriveSchemaHash(OcrApprovalReadResultSchema, "output"),
          value: JsonValueSchema.parse(options.refuseApproval === true ? { state: "refused", code: "OCR_REVIEW_REFUSED" } : { state: "record", record: approvedOathRecord() }) } },
          evidence: { summary: "Synthetic approved oath signer", capturedAt: IsoInstantSchema.parse(clock.now().toISOString()), providerRequestId: requestOptions.requestId } };
      } },
    },
  } }, database, path, id => id === oathCompiled.descriptor.id ? oathCompiled.descriptor : undefined);
}

export function oathSessions(events: string[], options: OathWorldOptions, controls: { now: () => string; beforeSave: () => void }) {
  const driver = fakeOathDriver(events, options, controls.now, controls.beforeSave);
  return sessionFactoryHarness({
    ...(options.servicenow === undefined ? {} : { servicenow: options.servicenow }),
    ucpath: () => driver,
    crm: () => ({ ...healthyCrmDriver(), async readOathWitness(input: z.output<typeof CrmReadOathWitness.input>) {
      events.push("crm");
      const witness = CrmOathWitnessSchema.parse(options.witness ?? OATH_WITNESS);
      return { binding: CrmSubjectBindingSchema.parse(witness.state === "no-record"
        ? { state: "absent-query", expectedEid: input.emplId, queriedEid: input.emplId }
        : { state: "displayed-record", observationId: CRM_ONBOARDING_DISPLAYED_EID, expectedEid: input.emplId, observedEid: witness.emplId }), output: witness };
    } }),
  });
}

async function runOathCase(world: ReturnType<typeof createRunExecutorTestWorld>, options: OathWorldOptions) {
  const events: string[] = [];
  let now = () => OATH_PROFILE.observedAt;
  let beforeSave = () => {};
  const sessions = oathSessions(events, options, { now: () => now(), beforeSave: () => beforeSave() });
  const h = await world.executorHarness({ descriptor: oathCompiled.descriptor, sessions });
  const { database, clock } = h.authority;
  now = () => IsoInstantSchema.parse(clock.now().toISOString());
  const writeSequencer = createWriteSequencer({ lifecycle: testRunLifecycle(database, clock), stores: h.deps.stores, authority: database,
    sessions: h.manager, emitter: h.deps.emitter, clock, ids: { uuid: randomUUID }, scheduler: h.scheduler, taskDeadlineMs: 60_000,
    operator: "local-operator", log: h.deps.log });
  const execution = oathExecution(h, events, options, writeSequencer);
  const submission = rawOathInput(options.input);
  const queued = execution.start(oathCompiled.descriptor, submission, { dryRun: options.dryRun ?? false });
  if (options.cancelBeforeSave === true) beforeSave = () => {
    const current = database.authority.runs.get(queued.envelope.runId);
    if (current === undefined) throw new Error("Oath cancellation fixture requires its claimed run");
    const response = execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
      requestedAt: clock.now().toISOString(), target: { runId: current.envelope.runId, expectedVersion: current.version } });
    if (response.state !== "applied") throw new Error("Oath cancellation must be admitted");
  };
  const settled = await execution.execute(queued, world.SIGNAL);
  return { ...settled, database, profile: h.authority.profile, execution, events, clock, runId: queued.envelope.runId,
    result: database.authority.runResults.get(queued.envelope.runId), failures: database.authority.failures.listByRun(queued.envelope.runId),
    intents: database.authority.writeIntents.listByRun(queued.envelope.runId), again: async (input?: unknown) => {
      const next = execution.start(oathCompiled.descriptor, input === undefined ? submission : rawOathInput(input), { dryRun: false });
      return execution.execute(next, world.SIGNAL);
      }, recheck: async () => {
        const parked = database.authority.runs.get(queued.envelope.runId);
        if (parked === undefined) throw new Error("Oath fixture requires its parked run");
        requestOathRecheck({ database, clock, parked, descriptor: oathCompiled.descriptor });
        return execution.freshExecutor().execute(parked, world.SIGNAL);
      } };
}

export function createOathSignatureWorld() {
  const world = createRunExecutorTestWorld();
  return { cleanup: world.cleanup, run: (options: OathWorldOptions = {}) => runOathCase(world, options) };
}
