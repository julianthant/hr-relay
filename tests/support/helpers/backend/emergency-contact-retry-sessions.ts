import { OcrReviewRefusedError } from "../../../../src/backend/processing/ocr/review-authority.js";
import { OcrReviewRecordSchema } from "../../../../src/models/ocr/review-record.js";
import { OcrApprovedSnapshotSchema } from "../../../../src/models/ocr/review.js";
import { createApprovedOcrRecordReader } from "../../../../src/backend/runs/lifecycle/approved-ocr-records.js";
import type { SpanEmitter } from "../../../../src/backend/logs/span-emitter.js";
import type { TestClock } from "../../../../src/rules/time/clock.js";
import assert from "node:assert/strict";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { createDeterministicContactPersistence } from "../../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { UCPATH_CONTACT_DISPLAYED_NAME, UcpathContactPageSnapshotSchema } from "../../../../src/models/ui/ucpath-emergency-contact.js";
import { SearchPersonOrgOutputSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { bindWorkflowDelegationTargets } from "../../../../src/workflow-kit/workflow.js";
import { composeWorkflowModule, compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { UcpathReadEmergencyContacts } from "../../../../src/models/systems/ucpath/read-emergency-contacts.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineWorkflowStore } from "../../../../src/workflow-kit/task-registry.js";
import { readEmergencyContactResultTask } from "../../../../src/workflows/emergency-contact/tasks/read-result.js";
import { emergencyContactMemberWorkflow } from "../../../../src/workflows/emergency-contact-member/workflow.js";
import fixture from "../../fixtures/ui/ucpath/emergency-contact.fixture.json" with { type: "json" };
import { healthyCrmDriver, sessionFactoryHarness } from "../phase1f-executor-harness.js";
import { onbaseModule } from "../registered-workflows.js";
import { onbaseFilingFixture } from "./onbase-filing-fixture.js";
import type { MemberStageSeed } from "./emergency-contact-retry-workspace.js";

export const contactSaveMember = compileWorkflow(emergencyContactMemberWorkflow);
const heldFilingMember = compileWorkflow({ ...emergencyContactMemberWorkflow, version: 1,
  steps: emergencyContactMemberWorkflow.steps.map(([group, entries]) => [group, entries.map(entry =>
    entry.kind === "delegate" && entry.id === "onbase-filing"
      ? { ...entry, join: "all", policy: { onChildFailed: "block-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "hidden-unless-failed" } } : entry)]),
  result: { ...emergencyContactMemberWorkflow.result, references: emergencyContactMemberWorkflow.result.references.filter(entry => entry.id !== "onbase-filing") } });
bindWorkflowDelegationTargets([heldFilingMember.descriptor, onbaseModule.descriptor]);
export const facts = ["Example, Avery", "Example, Blake"].map((employeeName, index) => ({ employeeName, contactName: `Original Contact ${String(index)}`, correctedContactName: `Released Contact ${String(index)}` }));
export type RetryOptions = Readonly<{ memberDefinition?: typeof contactSaveMember; dryRun?: boolean; failures?: number; filingFailures?: number; failApprovedRecordOnce?: boolean; onFencedSave?: () => void; secondMemberAlreadyPresent?: boolean; rosterSheets?: "conflicting" }>;

function retryControl(options: RetryOptions, seed?: MemberStageSeed) {
  return { failuresRemaining: seed?.failuresRemaining ?? options.failures ?? 1, unknownAfterSave: false, failAfterSave: seed?.failAfterSave ?? options.secondMemberAlreadyPresent === true, failAccounting: false, changeApprovedSnapshot: false, snapshotReads: seed?.snapshotReads ?? 0, changeApprovedRecord: false, recordReads: seed?.recordReads ?? 0 };
}

type Control = ReturnType<typeof retryControl> & { earlierWriteIntentId?: string; earlierRunDeleted?: boolean };

function stopForEarlierRun(control: Control) {
  if (control.earlierRunDeleted === true) {
    throw new TaskError(UcpathReadEmergencyContacts.id, "EARLIER_RUN_DELETED", "The earlier run was deleted.");
  }
  if (control.earlierWriteIntentId !== undefined) {
    throw new TaskError(UcpathReadEmergencyContacts.id, "EARLIER_SAVE_UNRESOLVED", "An earlier save is unresolved.", { earlierWriteIntentId: control.earlierWriteIntentId });
  }
}

function contactDriver(options: RetryOptions, control: Control,
  persistence: Map<string, ReturnType<typeof createDeterministicContactPersistence>>,
  now: () => string): ReturnType<typeof createDeterministicUcpathPersonOrgDriver> {
  const base = createDeterministicUcpathPersonOrgDriver();
  let activeEid: string | undefined;
  let active: ReturnType<typeof createDeterministicUcpathPersonOrgDriver> | undefined;
  function forSubject(input: { emplId: string; expectedName: string }) {
    if (active !== undefined && activeEid === input.emplId) return active;
    activeEid = input.emplId;
    let backend = persistence.get(input.emplId);
    if (backend === undefined) {
      backend = createDeterministicContactPersistence(UcpathContactPageSnapshotSchema.parse({ ...fixture.page, displayedEid: input.emplId, displayedName: input.expectedName }), now);
      persistence.set(input.emplId, backend);
    }
    const session = backend.session();
    active = createDeterministicUcpathPersonOrgDriver(undefined, undefined, session.port, session.save);
    return active;
  }
  return { ...base,
    async searchPersonOrg(input) {
      assert.equal(input.kind, "by-name"); assert.ok("name" in input);
      const index = facts.findIndex(fact => fact.employeeName === input.name); assert.ok(index >= 0);
      const candidate = { emplId: String(10800000 + index), name: input.name, department: "Housing Dining Hospitality", jobTitle: "Fixture employee", employeeStatus: "active", hdh: true,
        hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
      return SearchPersonOrgOutputSchema.parse({ results: [candidate], selection: { status: "resolved", selected: candidate, candidateEids: [candidate.emplId] } });
    },
    async readEmergencyContacts(input) {
      stopForEarlierRun(control);
      return forSubject(input).readEmergencyContacts(input);
    },
    async stageEmergencyContact(input, plan) {
      if (input.emplId === "10800001" && control.failuresRemaining > 0) {
        control.failuresRemaining -= 1;
        throw new Error("fixture-second-member-prepare-refused");
      }
      return forSubject(input).stageEmergencyContact(input, plan);
    },
    async saveEmergencyContact(input, capability) {
      options.onFencedSave?.();
      const result = await forSubject(input).saveEmergencyContact(input, capability);
      if (control.unknownAfterSave) throw new Error("fixture-save-response-lost");
      return result;
    },
    read: id => id === UCPATH_CONTACT_DISPLAYED_NAME && active !== undefined ? active.read(id) : base.read(id),
  };
}

function approvalReads(options: RetryOptions, control: Control, seed?: MemberStageSeed) {
  let approvedReadFailed = seed?.approvedReadFailed === true;
  const approvedReader = (context: Parameters<typeof createApprovedOcrRecordReader>[0]): ReturnType<typeof createApprovedOcrRecordReader> => {
    const reader = createApprovedOcrRecordReader(context);
    return { ...reader, readRecord: query => {
      const record = reader.readRecord(query);
      control.recordReads += 1;
      if (options.failApprovedRecordOnce === true && !approvedReadFailed && record.assertedEid === "10800001") {
        approvedReadFailed = true;
        throw new OcrReviewRefusedError();
      }
      return control.changeApprovedRecord ? OcrReviewRecordSchema.parse({ ...record, assertedEid: "10800002" }) : record;
    }, readSnapshot: approval => {
      const snapshot = reader.readSnapshot(approval);
      control.snapshotReads += 1;
      return control.changeApprovedSnapshot ? OcrApprovedSnapshotSchema.parse({ ...snapshot,
        selectedRecordIds: snapshot.selectedRecordIds.slice(0, 1), records: snapshot.records.slice(0, 1) }) : snapshot;
    } };
  };
  return { approvedReader, approvedReadFailed: () => approvedReadFailed };
}

export function pieces(options: RetryOptions, filing: Awaited<ReturnType<typeof onbaseFilingFixture>>, seed?: MemberStageSeed) {
  const control: Control = retryControl(options, seed);
  const hooks: { onSpan?: (event: Parameters<SpanEmitter["emit"]>[0]) => void; onTransactionSettled?: () => void } = {};
  let ticks = seed?.ticks ?? Date.parse(fixture.page.observedAt);
  const now = () => new Date(++ticks).toISOString();
  const persistence = new Map<string, ReturnType<typeof createDeterministicContactPersistence>>();
  for (const contact of seed?.contacts ?? []) {
    const backend = createDeterministicContactPersistence(contact.persisted, now);
    for (const submission of contact.submissions) backend.submissions.push(UcpathContactPageSnapshotSchema.parse(submission));
    persistence.set(contact.emplId, backend);
  }
  const clock: { current?: TestClock } = {};
  const sessions = sessionFactoryHarness({ onbase: filing.session(() => { assert.ok(clock.current); return clock.current; }), ucpath: () => contactDriver(options, control, persistence, now),
  crm: () => ({ ...healthyCrmDriver(), async searchOnboardingRecords() { return []; } }) });
  const member = composeWorkflowModule(options.memberDefinition ?? ((options.filingFailures ?? 0) > 0 ? heldFilingMember : contactSaveMember), taskStoreRegistry.stores);
  const reads = approvalReads(options, control, seed);
  const accountingStore = defineWorkflowStore("emergency-contact", { readResult: defineTask(readEmergencyContactResultTask.contract, {
    sessions: [], async run(args) {
      if (control.failAccounting) return args.ctx.fail("OCR_REVIEW_REFUSED", "Synthetic parent accounting failure.");
      return readEmergencyContactResultTask.impl.run(args);
    },
  }) });
  return { control, hooks, persistence, sessions, ...reads, accountingStore, member, now, tickCount: () => ticks, filing, clock };
}
