import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/operator.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import { assignmentDetailsToCells } from "../../fixtures/ucpath-person-org.js";
import type { PersonOrgDetail } from "../../../../src/backend/systems/ucpath/driver/person-org-detail.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { deriveTerminalFailureDigest, terminalEvidenceResult } from "../../../../src/models/run/result.js";
import { PersonLookupResultSchema } from "../../../../src/models/workflows/person-lookup/result.js";
import type { RunId } from "../../../../src/rules/identity/ids.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import assert from "node:assert/strict";
import { bindFixtureLogFiles } from "../storage/captured-logs.js";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { descriptorSetHash, SERVER_REGISTRY } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createWorkbookLibraryAdapter } from "../../../../src/backend/processing/providers/workbook-library-adapter.js";
import { createRunWorkbookService } from "../../../../src/backend/runs/workbooks.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import type { WorkbookActiveSelectionSchema } from "../../../../src/models/dashboard/workbook-library.js";
import { REFERENCE_CHECK_ID } from "../../../../src/models/processing/workbooks/reference-fields.js";
import type { StepOmissions } from "../../../../src/models/workflow/step-omission.js";
import type { UcpathPersonOrgDriver } from "../../../../src/models/ui/ucpath-person-org.js";
import { SearchPersonOrgOutputSchema, UcpathCandidateSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { i9Search } from "../../fixtures/i9-check.js";
import { PREFERENCES_SNAPSHOT } from "../../fixtures/phase1c-contract-fixtures.js";
import { type AuthorityHarness, sessionFactoryHarness } from "../phase1f-executor-harness.js";
import { createDeterministicCrmOnboardingDriver } from "../../../../src/backend/systems/crm/driver/fake.js";
import { ReadOnboardingDatesOutputSchema } from "../../../../src/models/systems/crm/read-onboarding-dates.js";
import { CrmDiscoveredRecordSchema, CrmDiscoveryOutputSchema } from "../../../../src/models/systems/crm/search-onboarding-records.js";
import { personLookupModule } from "../registered-workflows.js";
import { boundProfileAdmission } from "../synthetic-database-admission.js";
import { canonicalChildExecution } from "./canonical-child-execution.js";
import { createRunExecutorTestWorld } from "./run-executor-world.js";
import { unexpectedWorkbookSync } from "./workbook-sync.js";

export const REFERENCE_PERSON = UcpathCandidateSchema.parse({ emplId: "10000001", name: "Example, Avery", department: "Housing Dining Hospitality", jobTitle: "Assistant",
  employeeStatus: "active", hdh: true, hrStatus: "Active", startDate: "06/15/2026", effectiveDate: "07/01/2026", terminationDate: "", terminationReason: "" });

const CRM_RECORD = CrmDiscoveredRecordSchema.parse({ recordId: "ONB-1", recordUrl: "https://act-crm.my.site.com/hr/ONB_ViewOnboarding?id=ONB-1", emplId: REFERENCE_PERSON.emplId,
  name: REFERENCE_PERSON.name, department: REFERENCE_PERSON.department, firstDayOfService: "07/01/2026", dateSigned: "06/25/2026" });

export function assertCrmReopenFailure(authority: AuthorityRepositories, runId: RunId, reopen: "throw" | "wrong" = "throw") {
  const failures = authority.failures.listByRun(runId);
  assert.deepEqual(failures.map(entry => entry.code), [reopen === "wrong" ? "PERSON_LOOKUP_CRM_RECORD_IDENTITY_DRIFT" : "PERSON_LOOKUP_CRM_CHECK_FAILED"]);
  const [failure] = failures;
  assert.ok(failure);
  const stored = authority.runResults.get(runId);
  assert.ok(stored);
  const terminal = terminalEvidenceResult(stored);
  assert.ok(terminal?.kind === "failed-evidence");
  assert.equal(terminal.authorization.runId, runId);
  assert.equal(terminal.authorization.failureId, failure.failureId);
  assert.equal(terminal.failureDigest, deriveTerminalFailureDigest(failure));
  assert.equal(PersonLookupResultSchema.safeParse(stored.result.value).success, false);
  return failure.failureId;
}

export function assertSelectedRecordCheckFailed(authority: AuthorityRepositories, { workflow, itemId, runId }: RunRecord["envelope"]) {
  const checkpoint = authority.runCheckpoints.listByItem(workflow, itemId).find(row => row.runId === runId && row.nodeId === "crm-selected-record");
  const verification = CrmDiscoveryOutputSchema.parse(checkpoint?.output.value);
  assert.ok(verification.state === "check-failed");
  assert.equal(verification.code, "PERSON_LOOKUP_CRM_CHECK_FAILED");
}

function personSessions(reopen?: "throw" | "wrong") {
  const searches: string[] = [];
  const crmQueries: Readonly<{ name?: string; eid?: string }>[] = [];
  const sessions = sessionFactoryHarness({ crm: () => ({ ...createDeterministicCrmOnboardingDriver({ discovery: [CRM_RECORD],
    record: { state: "found", record: { recordId: CRM_RECORD.recordId, emplId: CRM_RECORD.emplId, fullName: CRM_RECORD.name, rawStage: "Completed" } },
    dates: ReadOnboardingDatesOutputSchema.parse({ emplId: REFERENCE_PERSON.emplId, state: "read", employmentDate: "2026-07-01", oathDate: "2026-06-25", reason: "" }) }),
    async verifyOnboardingRecord(request: typeof CRM_RECORD) {
      if (reopen === "throw") throw new Error("Reopen unavailable");
      return reopen === "wrong" ? { ...request, recordId: "ONB-2" } : request;
    },
    async searchOnboardingRecords(query: Readonly<{ name?: string; eid?: string }>) {
      crmQueries.push(query);
      return [CRM_RECORD].filter(record => query.eid === undefined ? record.name === query.name : record.emplId === query.eid);
    } }), ucpath: (): UcpathPersonOrgDriver => ({ ...createDeterministicUcpathPersonOrgDriver(),
    async searchPersonOrg(input) {
      searches.push(input.kind);
      if (reopen !== undefined) return SearchPersonOrgOutputSchema.parse({ results: [],
        selection: { status: "not-found", selected: null, candidateEids: [], searchName: REFERENCE_PERSON.name } });
      return i9Search([REFERENCE_PERSON].filter(person => input.kind === "by-name" ? person.name === input.name : person.emplId === input.emplId)); },
    async searchPersonMatch(input) {
      const confirmed = [REFERENCE_PERSON].filter(person => person.name === `${input.lastName}, ${input.firstName}`).map(({ emplId, name }) => ({ emplId, name }));
      return { hits: confirmed, confirmed, dropped: [] };
    },
  }) });
  return { sessions, crmQueries, searches };
}

export function createPersonLookupReferenceWorld() {
  const world = createRunExecutorTestWorld();
  return { cleanup: world.cleanup, async fixture(reopen?: "throw" | "wrong") {
    const { sessions, crmQueries, searches } = personSessions(reopen);
    const { descriptor } = personLookupModule, harness = await world.executorHarness({ descriptor, sessions });
    const { database, path, clock } = harness.authority, admission = boundProfileAdmission(path);
    const settings = readSettings(database.authority), resolved = resolveConfigWithProvenance(settings.settings, hostConfigFacts({}), clock,
      { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot });
    const snapshot = ConfigSnapshotRecordSchema.parse({ ...PREFERENCES_SNAPSHOT, configSnapshotId: randomUUID(), revision: settings.revision,
      fingerprint: resolved.fingerprint, config: resolved.config, provenance: resolved.provenance, capturedAt: clock.now().toISOString(), capturedBy: "local-operator" });
    database.authority.configSnapshots.insert(snapshot);
    database.authority.runtimeConfig.activate({ settingsRevision: settings.revision, settingsFingerprint: settings.settingsFingerprint,
      configSnapshotId: snapshot.configSnapshotId, configFingerprint: snapshot.fingerprint, activatedAt: snapshot.capturedAt });
    const library = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: unexpectedWorkbookSync });
    const runWorkbooks = createRunWorkbookService({ database, clock });
    const canonical = canonicalChildExecution({ ...harness.deps, taskNotes: createNoteTimelineWriter({ repository:
      database.authority.timelineEvents, clock }) }, database, path, { resolve: id => SERVER_REGISTRY[id]?.descriptor, options: { workbooks: library,
      resources: (_reader, run) => ({ providers: { configSnapshots: database.authority.configSnapshots, idFactory: { next: randomUUID },
        adapters: { "workbooks.library": createWorkbookLibraryAdapter({ repository: database.authority.workbooks, runId: run.envelope.runId, clock,
          references: { runId: run.envelope.runId, write: () => { throw new Error("Person Lookup must not write a reference"); },
            readFields: command => runWorkbooks.readReferenceFields(run, command) } }) } } }) } });

    const spreadsheet = (name: string, sheetName: string, fields: readonly string[], rows: readonly (readonly (string | number)[])[]): z.infer<typeof WorkbookActiveSelectionSchema> => {
      const saved = library.create({ name, themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: sheetName, width: fields.length, hidden: [], headerRow: 1,
        columnBindings: fields.map((fieldId, index) => ({ id: `column-${String(index)}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
        rows: [{ id: "header", cells: fields.map(value => ({ value })) }, ...rows.map((cells, index) => ({ id: `row-${String(index)}`, cells: cells.map(value => ({ value })) }))] }] });
      return { entry: 1, typeId: REFERENCE_CHECK_ID, libraryId: saved.libraryId, sheetId: "sheet", expectedVersion: library.read(saved.libraryId).version };
    };
    const run = async (input: unknown, picks: readonly z.infer<typeof WorkbookActiveSelectionSchema>[], selectedStepKeys?: readonly string[], stepOmissions?: StepOmissions) => {
      using logs = bindFixtureLogFiles(database, harness.authority.profile);
      const started = canonical.start(descriptor, input, { dryRun: false, ...(picks.length === 0 ? {} : { workbookReferences: picks }),
        ...(selectedStepKeys === undefined ? {} : { selectedStepKeys }), ...(stepOmissions === undefined ? {} : { stepOmissions }) });
      const { run: settled, outcomes } = await canonical.execute(started, new AbortController().signal);
      assert.ok(settled);
      const events = logs.reader.page({ runId: started.envelope.runId });
      return { run: settled, outcomes, events };
    };
    return { harness, database, descriptor, spreadsheet, run, canonical, crmQueries, searches };
  } };
}

export function personDetail(person: z.output<typeof UcpathCandidateSchema>): PersonOrgDetail {
  return { observedEid: person.emplId, displayedName: person.name, employmentInstances: "already-complete",
    instances: [{
      dates: { startDate: person.startDate, terminationDate: person.terminationDate, terminationReason: person.terminationReason },
      cells: [[...assignmentDetailsToCells({ emplRecord: "0", effectiveDate: person.effectiveDate, hrStatus: person.hrStatus,
        businessUnit: "SDCMP", positionNumber: "40000000", deptId: "000412", department: person.department,
        jobCode: "004921", jobCodeDescription: person.jobTitle, expectedJobEndDate: "", fte: "0.50", emplClass: "Student" })]],
    }] };
}

export function assertFailedReopenQueue({ database, clock, profile, stateRoot }: AuthorityHarness, runId: RunId) {
  const { descriptor } = personLookupModule;
  const reader = testRunService(database, clock);
  createReceiptService({ database, runReader: reader, descriptors: [descriptor] }).ensureReceipt(runId);
  using logs = bindFixtureLogFiles(database, profile, true);
  const projection = createOperatorProjection({
    database, reader, clock, stateRoot, appVersion: "0.1.0", timeline: { ...database.authority.timelineEvents, ...logs.reader },
    descriptorSetHash: descriptorSetHash([descriptor.contractFingerprint]), ledger: createTransactionHistory(database.authority),
    descriptors: { resolve: id => id === descriptor.id ? descriptor : undefined },
  });
  projection.ingestFromTimeline();
  const row = projection.queueSurface(runId);
  assert.ok(row);
  assert.equal(row.status, "failed");
  assert.deepEqual(row.liveMessage, { state: "present", value: "CRM check failed." });
  assert.equal(row.outcome, undefined);
  assert.equal(row.subtitle.state, "absent");
}

export function assertSharedFormRecovery(
  authority: AuthorityRepositories, { workflow, itemId, runId }: RunRecord["envelope"], records: readonly (typeof CRM_RECORD)[], eid: string,
) {
  const terminal = authority.runResults.get(runId);
  assert.ok(terminal);
  const checkpoints = authority.runCheckpoints.listByItem(workflow, itemId).filter(row => row.runId === runId);
  assert.deepEqual(checkpoints.find(row => row.nodeId === "crm-results")?.output.value, { records });
  assert.ok(checkpoints.some(row => row.nodeId === "crm-only-recovery"));
  assert.equal(terminal.dependencies.find(row => row.nodeId === "crm-selected-record")?.state, "not-run");
  const { activeStatus } = PersonLookupResultSchema.parse(terminal.result.value);
  assert.equal(activeStatus.state, "active");
  assert.equal(activeStatus.ucpathSelection, "resolved");
  assert.equal(activeStatus.details.crm, "Found");
  assert.equal(activeStatus.details.eid, eid);
  assert.equal(activeStatus.details.startDate, null);
}
