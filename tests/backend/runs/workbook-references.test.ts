import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { batchReferenceRows, isBatchReferenceWorkflow } from "../../../src/backend/runs/workbook-references.js";
import { liveBatchCandidates, resolveReference } from "../../../src/backend/runs/workbook-resolution.js";
import type { AuthorityRepositories } from "../../../src/backend/storage/sqlite/authority-repositories.js";
import { WorksheetRowChoiceSchema } from "../../../src/models/processing/workbooks/reference-choice.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { TimelineEventRecordSchema, type TimelineEventRecord } from "../../../src/models/events/timeline.js";
import { workbookRowReviewFixture } from "../../support/fixtures/backend/workbook-row-review.js";
import { NOW, UUID_1 } from "../../support/fixtures/phase1c-contract-fixtures.js";

vi.mock("../../../src/models/trust/gate-decision-entries.js", async importOriginal => {
  const { gateDecisionEntries } = await importOriginal<typeof import("../../../src/models/trust/gate-decision-entries.js")>();
  const source = gateDecisionEntries.find(entry => entry.workflowId === "ocr" && entry.gateId === "worksheet-row-choice");
  assert.ok(source);
  return { gateDecisionEntries: [...gateDecisionEntries, { ...source, workflowId: "synthetic-row-review" }] };
});

function fixture() {
  const { run, book } = workbookRowReviewFixture();
  const events: TimelineEventRecord[] = [];
  let version = book.version;
  const ports = {
    runs: { get: () => run },
    deletedRuns: { get: () => undefined },
    workbooks: { read: () => ({ ...book, version }), libraryState: () => ({ removed: false }) },
    timelineEvents: { withReadSnapshot: <T>(read: () => T) => read(), highWaterMark: () => events.length, page: () => events,
      append: (event: unknown) => {
        const record = TimelineEventRecordSchema.parse({ ...(event as object), cursor: events.length + 1 });
        events.push(record);
        return { state: "appended", record };
      } },
  };
  const repositories = new Proxy({} as AuthorityRepositories, { get(_target, key) {
    if (!Object.hasOwn(ports, key)) throw new Error(`Unexpected repository ${String(key)}`);
    return ports[key as keyof typeof ports];
  } });
  return { repositories, run, events, changeVersion: () => { version++; } };
}

it("shows and resolves rows for a synthetic registered workflow and refuses a stale revision", () => {
  const { repositories, run, events } = fixture();
  assert.equal(isBatchReferenceWorkflow(run.envelope.workflow), true);
  assert.equal(isBatchReferenceWorkflow("unregistered-row-review"), false);
  const captured = structuredClone(run.input.workbookReferences);
  const data = batchReferenceRows(repositories, run, false);
  assert.ok(data);
  const pending = data.pending[0];
  const live = liveBatchCandidates(repositories, data, pending.candidates);
  assert.equal(live.state, "current");
  assert.deepEqual(live.numbered.map(item => item.wire.rowId), ["0", "1"]);
  const anchor = data.sources[0];
  const command = CommandRequestSchema.parse({ commandId: UUID_1, family: "run", type: "resolve-workbook-reference-row",
    source: "run-detail", requestedBy: "local-operator", requestedAt: NOW, target: { runId: run.envelope.runId,
      expectedVersion: run.version, libraryId: anchor.value.snapshot.libraryId, typeId: data.typeId,
      referenceDigest: anchor.digest, key: pending.key, workbookVersion: anchor.value.snapshot.version, gateId: data.gateId },
    payload: { sheetId: "people", rowId: "1" } });
  assert.ok(command.type === "resolve-workbook-reference-row");
  assert.throws(() => resolveReference(repositories, { ...command, target: { ...command.target, typeId: "other-roster" } }, NOW), /retained worksheet reference changed/u);
  assert.throws(() => resolveReference(repositories, { ...command, target: { ...command.target, referenceDigest: FingerprintSchema.parse("f".repeat(64)) } }, NOW), /retained worksheet reference changed/u);
  assert.throws(() => resolveReference(repositories, { ...command, payload: { ...command.payload, rowId: "0" } }, NOW), /name cells are invalid/u);
  assert.equal(events.length, 0);
  const selected = resolveReference(repositories, command, NOW);
  assert.ok("value" in selected);
  assert.equal(WorksheetRowChoiceSchema.parse(selected.value).rows[0]?.rowId, "1");
  assert.equal(events.length, 1);
  assert.deepEqual(run.input.workbookReferences, captured);

  const stale = fixture();
  stale.changeVersion();
  assert.equal(liveBatchCandidates(stale.repositories, data, pending.candidates).state, "unavailable");
  assert.throws(() => resolveReference(stale.repositories, command, NOW), /spreadsheet changed after the run captured it/u);
  assert.equal(stale.events.length, 0);
});
