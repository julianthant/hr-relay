import { separationsDescriptor, separationsIdentityCheckModule } from "../../../support/helpers/registered-workflows.js";
import { buildRunSection, type RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail.js";
import { jobRowFromCells } from "../../../support/helpers/ucpath-job-rows.js";
import { timelineCheckpointReference } from "../../../../src/models/events/timeline.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { checkpointLookupKey, RunCheckpointRecordSchema, type RunCheckpointRecord } from "../../../../src/models/workflow/checkpoint.js";
import { MatchIdentityOutputSchema } from "../../../../src/models/workflows/separations/match-identity.js";
import { deriveStableUuid } from "../../../../src/rules/identity/identifiers.js";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { IdentityApprovalResultSchema, type IdentityEvidencePacket, buildIdentityEvidencePacket, deriveIdentityEvidenceDigest, noSeparationWritePlan } from "../../../../src/rules/separations/index.js";
import { SeparationsCanonicalInput } from "../../../../src/workflows/separations/workflow.js";
import { taskImplFingerprint } from "../../../../src/workflow-kit/fingerprints.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { queuedEventOf, runRecordOf, uuidOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";

export const checkpointEvents = new WeakMap<DashboardWorld, Map<string, unknown>>();
export const RUN_ID = uuidOf(1);
export const NOW = "2026-08-12T18:00:00.000Z";
export const EID = "10833507";
export const IDENTITY_DESCRIPTOR = separationsIdentityCheckModule.descriptor;
export const RESULT_SCHEMA_HASH = deriveSchemaHash(IdentityApprovalResultSchema, "output");

export const PARKED_GATE_LIFECYCLE = {
  state: "parked-gate",
  gateId: "identity-approval",
  parkedAt: NOW,
  resumeAt: "approval",
} as const;

export const GATE_NODES = [{
  nodeId: "identity-approval",
  label: "Identity Approval",
  dependsOn: ["comparison"],
  resultSchemaHash: RESULT_SCHEMA_HASH,
}];

export function packetOf(overrides: Readonly<{
  differentName?: boolean;
  searchEid?: string;
  searchedEmployeeId?: string;
  eid?: string;
  documentName?: string;
  ucpathName?: string;
  source?: "name-resolved" | "document-eid" | "operator-entered";
}> = {}): IdentityEvidencePacket {
  const source = overrides.source ?? "name-resolved";
  const eid = overrides.eid ?? EID;
  const ucpathName = overrides.ucpathName ?? "Exampleperson, Identity Middle";
  const rows = [jobRowFromCells([
    "0", "07/01/2025", "Active", "SDCMP", "40012345", "000414",
    "Housing Dining Hospitality", "004920", "STDT 3", "", "0.500000", "Student",
  ], 0)];
  return buildIdentityEvidencePacket({
    documentNumber: "4510",
    documentName: overrides.documentName ?? (overrides.differentName === true ? "Exampleperson, Maria" : "Exampleperson, Identity Middle"),
    documentEidText: source === "document-eid" ? eid : "the separation document carried no EID",
    emplIdSource: source,
    documentEidConflicts: false,
    ...(overrides.searchedEmployeeId === undefined ? {} : { searchedEmployeeId: EidSchema.parse(overrides.searchedEmployeeId) }),
    jobSummary: {
      pageStateId: "ucpath.workforce-job-summary.detail-ready",
      emplId: eid as never,
      displayedName: ucpathName,
      jobRows: rows,
      rowCount: rows.length,
      renderContext: { entry: "auto-detail", searchResultRows: 0, employmentInstances: "already-complete" },
      observedAt: NOW as never,
    },
    nameSelection: {
      status: "resolved",
      selected: {
        emplId: (overrides.searchEid ?? eid) as never,
        name: overrides.differentName === true && overrides.searchedEmployeeId === undefined ? "Exampleperson, Maria" : ucpathName,
        department: "Housing Dining Hospitality",
        jobTitle: "STDT 3",
        employeeStatus: "active",
        hrStatus: 'Active', startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "",
        hdh: true,
      },
      candidateEids: [(overrides.searchEid ?? eid) as never],
    },
    plan: noSeparationWritePlan("this fixture composes no separation write plan"),
  });
}

export function checkpointOf(packet: IdentityEvidencePacket, nodeId = "comparison", descriptor: AnyWorkflowDescriptor = IDENTITY_DESCRIPTOR): RunCheckpointRecord {
  const task = descriptorRuntimeNodes(descriptor)
    .find((node) => node.kind === "task" && String(node.id) === nodeId);
  if (task === undefined || task.kind !== "task") throw new Error(`identity checkpoint task ${nodeId} is absent`);
  const value = MatchIdentityOutputSchema.parse({
    packet,
    approvalRequired: packet.emplIdSource === "name-resolved" || packet.emplIdSource === "operator-entered",
    evidenceDigest: deriveIdentityEvidenceDigest(packet),
  });
  return RunCheckpointRecordSchema.parse({
    workflowId: descriptor.id,
    itemId: runRecordOf({ seed: 1 }).envelope.itemId,
    nodeId,
    attempt: 1,
    claimGeneration: 1,
    runId: RUN_ID,
    output: { schemaHash: deriveSchemaHash(task.uses.output, "output"), value },
    descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: taskImplFingerprint(task.uses),
    provenance: [],
    writtenAt: NOW,
  });
}

export function putCheckpoint(w: DashboardWorld, input: unknown): { record: RunCheckpointRecord; eventId: string } {
  const record = RunCheckpointRecordSchema.parse(input);
  const run = w.authority.getRun(RUN_ID);
  if (run === undefined) throw new Error("identity checkpoint fixture run was not seeded");
  w.authority.putCheckpoint(record);
  const eventId = deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(
    record.workflowId,
    record.itemId,
    record.nodeId,
    record.attempt,
    record.claimGeneration,
  ));
  const events = checkpointEvents.get(w);
  if (events === undefined) throw new Error("identity checkpoint timeline fixture was not initialized");
  events.set(eventId, {
    payload: {
      kind: "checkpoint-recorded",
      runId: record.runId,
      workflow: record.workflowId,
      attempt: record.attempt,
      claimGeneration: record.claimGeneration,
      checkpoint: timelineCheckpointReference(record),
    },
  });
  return { record, eventId };
}

export function depsOf(
  w: DashboardWorld,
  gateNodes: readonly unknown[] | null = GATE_NODES,
  { includeCanonical = true, descriptor = IDENTITY_DESCRIPTOR, attemptingWriteIntents = [] }: {
    includeCanonical?: boolean;
    descriptor?: AnyWorkflowDescriptor;
    attemptingWriteIntents?: readonly unknown[];
  } = {},
): RunDetailQueryDeps {
  const timelineEvents = {
    ...w.timeline,
    get: (eventId: string) => checkpointEvents.get(w)?.get(eventId),
  };
  const canonical = {
    reader: w.runReader,
    descriptors: {
      resolve: (workflowId: string) => String(descriptor.id) === workflowId ? descriptor : undefined,
    },
    database: {
      withAuthorityReadSnapshot: <Result>(read: () => Result) => read(),
      authority: {
        configSnapshots: w.database.authority.configSnapshots,
        runs: { listChildren: () => [], get: () => w.authority.getRun(RUN_ID) },
        deletedRuns: { get: () => undefined },
        writeIntents: { listAttemptingByItem: () => attemptingWriteIntents, listByRun: () => [], listByBusinessKey: () => [] },
        gateResults: { listByRun: () => [] },
        runCheckpoints: {
          listByItem: () => [],
          latest: (workflowId: string, itemId: string, nodeId: string) =>
            w.authority.latestCheckpoint(workflowId, itemId, nodeId),
          listByAttempt: (workflowId: string, itemId: string, nodeId: string, attempt: number) => {
            const stored = w.authority.latestCheckpoint(workflowId, itemId, nodeId);
            return stored?.attempt === attempt ? [stored] : [];
          },
        },
        timelineEvents,
      },
    },
  };
  return { runReader: w.runReader,
    stateRoot: w.stateRoot, timeline:w.timeline,
    projection: w.projection,
    authority: w.authority,
    ...(includeCanonical ? { canonical: canonical as never } : {}),
    descriptors: {
      resolve: () => gateNodes === null ? undefined : { details: [], gateNodes: gateNodes as never },
    },
  };
}

const SEPARATIONS_INPUT = { documentNumber: "4510", timekeeperName: "Synthetic Timekeeper", timekeeperInitials: "ST", searchTimeoutMs: 15000 };

export function seed(w: DashboardWorld, input?: Readonly<{ lifecycle?: unknown; version?: number; descriptor?: AnyWorkflowDescriptor }>): void {
  const descriptor = input?.descriptor ?? IDENTITY_DESCRIPTOR;
  queuedEventOf(w, {
    seed: 1,
    workflow: String(descriptor.id),
    claimGeneration: 1,
    version: input?.version ?? 4,
    lifecycle: input?.lifecycle ?? PARKED_GATE_LIFECYCLE,
  });
  const seeded = w.authority.getRun(RUN_ID);
  if (seeded === undefined) throw new Error("identity gate fixture run was not seeded");
  w.authority.put(RunRecordSchema.parse({
    ...seeded,
    envelope: {
      ...seeded.envelope,
      descriptorVersion: descriptor.version,
      contractFingerprint: descriptor.contractFingerprint,
    },
    ...(descriptor === separationsDescriptor ? { input: { ...seeded.input, parsed: { ...seeded.input.parsed, value: SEPARATIONS_INPUT,
      protectedBindings: [{ kind: "protected-store", inputPath: "timekeeperName", name: "timekeeperName", valueId: uuidOf(90) }],
      schemaHash: deriveSchemaHash(SeparationsCanonicalInput, "output") } } } : {}),
  }));
}

export function gateSection(w: DashboardWorld, deps = depsOf(w)) {
  const response = buildRunSection(deps, RUN_ID, "identity-gate");
  if (response.section !== "identity-gate") throw new Error("wrong section");
  return response.payload;
}
