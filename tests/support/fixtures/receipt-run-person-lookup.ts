import { currentBuildId } from "../../../src/backend/runtime/build-id.js";
import { jsonLeafPaths } from "../../../src/backend/runs/provenance/task-provenance.js";
import { JsonValueSchema } from "../../../src/rules/validation/canonical-json.js";
import { resolvePersonLookupIdentity, derivePersonLookupOutcome } from "../../../src/rules/matching/person-lookup.js";
import type { ActiveRuntimeConfigRecord } from "../../../src/models/config/runtime-generation.js";
import { PersonLookupInput } from "../../../src/models/workflows/person-lookup/input.js";
import { ReadResolvedIdentity } from "../../../src/models/workflows/person-lookup/read-resolved-identity.js";
import { CrmSearchOnboardingRecords } from "../../../src/models/systems/crm/search-onboarding-records.js";
import { CrmVerifyOnboardingRecord } from "../../../src/models/systems/crm/verify-onboarding-record.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { ReadActiveStatus } from "../../../src/models/workflows/person-lookup/read-active-status.js";
import { SearchPersonOrg } from "../../../src/models/systems/ucpath/search-person-org.js";
import { RunCheckpointRecordSchema } from "../../../src/models/workflow/checkpoint.js";
import type { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { PersonLookupCanonicalInput } from "../../../src/workflows/person-lookup/workflow.js";
import { personLookupDescriptor } from "../helpers/registered-workflows.js";
import type { WorkerId } from "../../../src/rules/identity/ids.js";
import { IMPL_FINGERPRINT, INGRESS_SCHEMA_HASH, provenance } from "./receipt-run-provenance.js";

export const EXIT_RUN_ID = "4ebf7275-0158-49af-a78f-1f37948efb27";
export const EXIT_TRACE_ID = "pl-000619-4ebf";
const EXIT_ITEM_ID = "10873698-0000-4000-8000-000000000001";
export const EXIT_EID = "10873698";
export const EXIT_CRM_RECORD_ID = "a1ZVr000004Xoq9MAC";

const ENQUEUED_AT = "2026-08-04T00:06:19.000Z";
const SEARCH_OBSERVED_AT = "2026-08-04T00:06:41.500Z";
const ATTEMPT_2_AT = "2026-08-04T00:11:00.000Z";
const CROSS_VERIFY_OBSERVED_AT = "2026-08-04T00:11:12.800Z";
const ACTIVE_STATUS_AT = "2026-08-04T00:11:13.000Z";

const SELECTED_CANDIDATE = Object.freeze({
  emplId: EXIT_EID,
  name: "Sampleworker, Casefixture",
  department: "Housing Dining Hospitality",
  jobTitle: "Dining Assistant",
  employeeStatus: "active",
  hrStatus: "Active",
  startDate: "",
  effectiveDate: "",
  terminationDate: "",
  terminationReason: "",
  hdh: true,
});

const SEARCH_OUTPUT = Object.freeze({
  results: [SELECTED_CANDIDATE],
  selection: {
    status: "resolved",
    selected: SELECTED_CANDIDATE,
    candidateEids: [EXIT_EID],
  },
});

function checkpoint(
  input: Readonly<{
    nodeId: string;
    attempt: number;
    claimGeneration: number;
    schema: Parameters<typeof deriveSchemaHash>[0];
    value: unknown;
    provenance: readonly unknown[];
    writtenAt: string;
  }>,
): unknown {
  return RunCheckpointRecordSchema.parse({
    workflowId: personLookupDescriptor.id,
    itemId: EXIT_ITEM_ID,
    nodeId: input.nodeId,
    attempt: input.attempt,
    claimGeneration: input.claimGeneration,
    runId: EXIT_RUN_ID,
    output: {
      schemaHash: deriveSchemaHash(input.schema, "output"),
      value: input.value,
    },
    descriptorVersion: personLookupDescriptor.version,
    contractFingerprint: personLookupDescriptor.contractFingerprint,
    implFingerprint: IMPL_FINGERPRINT,
    provenance: input.provenance,
    writtenAt: input.writtenAt,
  });
}

function enqueueExitRun(
  database: AuthorityDatabase,
  dryRun: boolean,
  active: ActiveRuntimeConfigRecord,
) {
  database.authority.runs.enqueue({
    envelope: {
      runId: EXIT_RUN_ID,
      workflow: personLookupDescriptor.id,
      itemId: EXIT_ITEM_ID,
      traceId: EXIT_TRACE_ID,
      descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint, buildId: currentBuildId(),
      resolvedInstance: { ucpath: "prod", crm: "prod" },
      configFingerprint: active.configFingerprint,
      configSnapshotId: active.configSnapshotId,
      shape: "single",
      priority: "interactive",
      dryRun: dryRun,
      attempt: 1,
      enqueuedAt: ENQUEUED_AT,
    },
    input: {
      raw: { emplId: EXIT_EID },
      parsed: {
        protectedBindings: [],
        schemaHash: deriveSchemaHash(PersonLookupCanonicalInput, "output"),
        value: { mode: "search", crmCheck: true, emplId: EXIT_EID, keepNonHdh: false, includeCrmDates: false },
      },
      ingressSchemaHash: INGRESS_SCHEMA_HASH,
    },
    lifecycle: { state: "queued" },
    claimGeneration: 0,
    version: 1,
    createdAt: ENQUEUED_AT,
    updatedAt: ENQUEUED_AT,
  });
}

function startExitRun(database: AuthorityDatabase, workerId: WorkerId) {
  const firstClaim = database.authority.runs.claimNext({
    workflow: personLookupDescriptor.id,
    workerId,
    now: ENQUEUED_AT,
  });
  if (firstClaim.state !== "claimed")
    throw new Error("exit run attempt 1 was not claimed");
  const firstToken = {
    workerId,
    claimGeneration: firstClaim.run.claimGeneration,
  };
  let firstRun = firstClaim.run;
  for (const state of ["validating", "running"] as const) {
    const transition = database.authority.runs.transition({
      runId: EXIT_RUN_ID,
      expectedVersion: firstRun.version,
      claim: firstToken,
      lifecycle: {
        state,
        workerId,
        claimedAt: ENQUEUED_AT,
        heartbeatAt: ENQUEUED_AT,
        ...(state === "running" ? { currentNodeId: "searching" } : {}),
      },
      now: ENQUEUED_AT,
    });
    if (transition.state !== "applied")
      throw new Error("exit run attempt 1 did not advance");
    firstRun = transition.run;
  }
  return { firstRun, firstToken };
}

function storeSearchCheckpoint(database: AuthorityDatabase, claimGeneration: number) {
  const searching = checkpoint({
    nodeId: "searching",
    attempt: 1,
    claimGeneration: claimGeneration,
    schema: SearchPersonOrg.output,
    value: SEARCH_OUTPUT,
    provenance: provenance(
      [
        "results",
        "selection.status",
        "selection.selected.emplId",
        "selection.selected.name",
        "selection.selected.department",
        "selection.selected.jobTitle",
        "selection.selected.employeeStatus",
        "selection.selected.hdh",
        "selection.candidateEids",
      ],
      "live",
      SEARCH_OBSERVED_AT,
    ),
    writtenAt: SEARCH_OBSERVED_AT,
  });
  database.authority.runCheckpoints.insert(searching);
}

function reclaimExitRun(database: AuthorityDatabase, first: ReturnType<typeof startExitRun>) {
  const { firstRun, firstToken } = first;
  const { workerId } = firstToken;
  const requeued = database.authority.runs.requeue({
    runId: EXIT_RUN_ID,
    expectedVersion: firstRun.version,
    claim: firstToken,
    cause: "recovery",
    now: ATTEMPT_2_AT,
  });
  if (requeued.state !== "applied")
    throw new Error("exit run did not requeue for its next claim");
  const claimed = database.authority.runs.claimNext({
    workflow: personLookupDescriptor.id,
    workerId,
    now: ATTEMPT_2_AT,
  });
  if (claimed.state !== "claimed")
    throw new Error(`exit run was not claimed: ${claimed.state}`);
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const claimFields = {
    workerId,
    claimedAt: ATTEMPT_2_AT,
    heartbeatAt: ATTEMPT_2_AT,
  };

  const validating = database.authority.runs.transition({
    runId: EXIT_RUN_ID,
    expectedVersion: claimed.run.version,
    claim,
    lifecycle: { state: "validating", ...claimFields },
    now: ATTEMPT_2_AT,
  });
  if (validating.state !== "applied")
    throw new Error("exit run did not enter validating");
  const running = database.authority.runs.transition({
    runId: EXIT_RUN_ID,
    expectedVersion: validating.run.version,
    claim,
    lifecycle: {
      state: "running",
      ...claimFields,
      currentNodeId: "active-status",
    },
    now: ATTEMPT_2_AT,
  });
  if (running.state !== "applied")
    throw new Error("exit run did not enter running");
  return { run: running.run, claim };
}

export function seedExitRunClaims(database: AuthorityDatabase, dryRun: boolean) {
  const active = database.authority.runtimeConfig.get();
  if (active === undefined) throw new Error("exit fixture requires admitted current settings");
  const slot = database.authority.workerSlots.list(personLookupDescriptor.id).find(record => record.poolIndex === 1 && record.retiredAt === null);
  if (slot === undefined) throw new Error("exit fixture requires an admitted worker");
  enqueueExitRun(database, dryRun, active);
  const first = startExitRun(database, slot.workerId);
  storeSearchCheckpoint(database, first.firstToken.claimGeneration);
  return reclaimExitRun(database, first);
}

export function storeExitRunCheckpoints(database: AuthorityDatabase, claimGeneration: number) {
  const canonical = PersonLookupInput.parse({ emplId: EXIT_EID });
  const searched = SearchPersonOrg.output.parse(SEARCH_OUTPUT);
  const discovery = CrmSearchOnboardingRecords.output.parse({ state: "checked", records: [{ recordId: EXIT_CRM_RECORD_ID, recordUrl: "https://example.invalid/record", emplId: EXIT_EID, name: "Sampleworker, Casefixture", department: "Housing Dining Hospitality", firstDayOfService: "07/15/2026", dateSigned: "" }] });
  const initialIdentity = resolvePersonLookupIdentity({ input: canonical, person: searched });
  const resolvedIdentity = resolvePersonLookupIdentity({ input: canonical, person: searched, crm: discovery });
  const identityCheckpointInputs = [
    ["search-identity", ReadResolvedIdentity.output, initialIdentity],
    ["crm-identity", ReadResolvedIdentity.output, resolvedIdentity],
    ["crm-selected-record", CrmVerifyOnboardingRecord.output, discovery],
  ] as const;
  const identityCheckpoints = identityCheckpointInputs.map(([nodeId, schema, value]) => checkpoint({ nodeId, attempt: 1, claimGeneration: claimGeneration,
    schema: schema as Parameters<typeof deriveSchemaHash>[0], value, provenance: provenance(jsonLeafPaths(JsonValueSchema.parse(value)), nodeId === "crm-selected-record" ? "live" : "derived", CROSS_VERIFY_OBSERVED_AT), writtenAt: CROSS_VERIFY_OBSERVED_AT }));
  for (const record of identityCheckpoints) database.authority.runCheckpoints.insert(record);
  const crossVerify = checkpoint({
    nodeId: "cross-verify",
    attempt: 1,
    claimGeneration: claimGeneration,
    schema: CrmSearchOnboardingRecords.output,
    value: discovery,
    provenance: provenance(["state", "records"], "live", CROSS_VERIFY_OBSERVED_AT),
    writtenAt: CROSS_VERIFY_OBSERVED_AT,
  });
  const activeStatus = checkpoint({
    nodeId: "active-status",
    attempt: 1,
    claimGeneration: claimGeneration,
    schema: ReadActiveStatus.output,
    value: derivePersonLookupOutcome({ input: canonical, identity: resolvedIdentity }),
    provenance: provenance(
      jsonLeafPaths(JsonValueSchema.parse(derivePersonLookupOutcome({ input: canonical, identity: resolvedIdentity }))),
      "derived",
      ACTIVE_STATUS_AT,
    ),
    writtenAt: ACTIVE_STATUS_AT,
  });
  for (const record of [crossVerify, activeStatus]) {
    database.authority.runCheckpoints.insert(record);
  }
  return { identityCheckpoints, activeStatus };
}
