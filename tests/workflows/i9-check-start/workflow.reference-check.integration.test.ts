import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { referenceCheckLines } from "../../support/helpers/backend/reference-check-lines.js";
import { REFERENCE_CHECK_ID, ReferenceReviewSchema } from "../../../src/models/processing/workbooks/reference-fields.js";
import { afterAll, afterEach, beforeAll, describe, it } from "vitest";
import { z } from "zod";
import { parseRunWorkbookReference } from "../../../src/models/dashboard/workbooks.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { I9CheckStartResultSchema } from "../../../src/models/workflows/i9-check/batch.js";
import { I9IdentitySchema } from "../../../src/models/workflows/i9-check/check.js";
import { createI9CheckStartWorld } from "../../support/helpers/backend/i9-check-start-world.js";
import { createOperatorProjection, createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/operator.js";
import { readRunDetail } from "../../../src/backend/runs/queries/run-detail.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { PersonLookupResultSchema } from "../../../src/models/workflows/person-lookup/result.js";
import { descriptorSetHash, READABLE_WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";

const world = createI9CheckStartWorld();
const logClosures = new Map<typeof world, (() => void)[]>();
async function cleanup(owner: typeof world) {
  const closeLogs = logClosures.get(owner) ?? [];
  logClosures.delete(owner);
  try { for (const close of closeLogs) close(); }
  finally { await owner.cleanup(); }
}
afterEach(() => cleanup(world));
const ChildResultSchema = z.looseObject({ identity: I9IdentitySchema });
const ROW_ONLY_NAME = "Zebedee Quillfeather";
const ROSTER = { name: "Fall roster", sheet: "Hires", fields: ["eid", "fullName", "dob"],
  rows: [["10000001", "Avery Example", "2001-02-03"], ["10000002", ROW_ONLY_NAME, "2001-02-03"]] };
const BADGES = { name: "Badge list", sheet: "Issued", fields: ["eid"], rows: [["10000001"]] };

async function fixture(options: Parameters<typeof world.fixture>[0] = {}, owner = world) {
  const f = await owner.fixture({ ...options, singlePdf: true });
  const logs = bindFixtureLogFiles(f.database, f.harness.authority.profile);
  const timeline = { ...f.database.authority.timelineEvents, ...logs.reader };
  logClosures.set(owner, [...(logClosures.get(owner) ?? []), logs.close]);
  const execute = () => f.canonical.execute(f.run, new AbortController().signal);
  const approvePdf = async () => {
    await execute();
    const approved = f.database.authority.ocrReviews.latest(f.approveNext());
    assert.equal(approved?.records.length, 4);
  };
  const checkPeople = async () => {
    const result = await execute();
    return result.run;
  };
  const runToEnd = async () => {
    await approvePdf();
    return checkPeople();
  };
  const people = () => f.database.authority.runs.listChildren(f.run.envelope.runId).filter(child => child.envelope.workflow === "i9-check");
  const events = (run: RunRecord) => timeline.page({ runId: run.envelope.runId, limit: 1_000 });
  const checkLines = (run: RunRecord) => referenceCheckLines(events(run));
  const nodeSpans = (run: RunRecord, nodeId: string) => events(run).flatMap(event => event.payload.kind === "span" && event.payload.event.t === "span.ended"
    && event.payload.event.spanPath.includes(`/${nodeId}#`) ? [[event.payload.event.outcome, "notRunReason" in event.payload.event ? event.payload.event.notRunReason : undefined]] : []);
  const linesByPerson = () => Object.fromEntries(people().map(child => {
    const { identity } = ChildResultSchema.parse(f.database.authority.runResults.get(child.envelope.runId)?.result.value);
    assert.ok(identity.status === "found", JSON.stringify(identity));
    return [identity.eid, checkLines(child)] as const;
  }));
  const savedResults = () => f.database.authority.workbooks.list().filter(workbook => workbook.libraryId.startsWith("workflow:")).length;
  const card = async (run: RunRecord) => {
    const { stateRoot } = f.admission;
    const reader = testRunService(f.database, f.clock);
    const descriptors = { resolve: (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };
    const projection = createOperatorProjection({ database: f.database, timeline, stateRoot, clock: f.clock, reader, appVersion: "0.1.0",
      descriptorSetHash: descriptorSetHash([run.envelope.contractFingerprint]), ledger: createTransactionHistory(f.database.authority), descriptors });
    projection.ingestFromTimeline();
    const { gate } = await readRunDetail(createOperatorRunDetail({ database: f.database, timeline, stateRoot, projection, runReader: reader,
      canonical: { database: f.database, reader, descriptors } }), run.envelope.runId, new AbortController().signal);
    assert.ok(gate.state === "open" && gate.decision !== undefined);
    return gate.decision;
  };
  return { ...f, execute, approvePdf, checkPeople, runToEnd, people, events, checkLines, nodeSpans, linesByPerson, savedResults, card };
}

describe("I-9 Check reference spreadsheet check", () => {
  describe("with only the required roster picked", () => {
    const owner = createI9CheckStartWorld();
    let f: Awaited<ReturnType<typeof fixture>>;
    beforeAll(async () => {
      f = await fixture({}, owner);
      await f.approvePdf();
      assert.deepEqual(f.people(), []);
    });
    afterAll(() => cleanup(owner));

    it("skips the reference check in every person child", async () => {
      await f.checkPeople();
      assert.equal(f.people().length, 2);
      for (const child of f.people()) {
        assert.equal(child.input.workbookReferences, undefined);
        assert.deepEqual(f.nodeSpans(child, "reference-fields-start"), [["skipped", "condition-false"]]);
        assert.deepEqual(f.checkLines(child), []);
      }
      assert.equal(I9CheckStartResultSchema.parse(f.database.authority.runResults.get(f.run.envelope.runId)?.result.value).personCount, 2);
    });
  });

  describe("with additional reference spreadsheets", () => {
    const owner = createI9CheckStartWorld();
    let f: Awaited<ReturnType<typeof fixture>>;
    beforeAll(async () => {
      f = await fixture({ checks: [ROSTER, BADGES] }, owner);
      await f.approvePdf();
      assert.deepEqual(f.people(), []);
    });
    afterAll(() => cleanup(owner));

    it("i9-check/reference-check — reads once after the delegated lookup, compares earlier fields and waits for the differing name", async () => {
      await f.checkPeople();
      const parked = f.people().find(child => child.lifecycle.state === "parked-gate");
      assert.ok(parked?.lifecycle.state === "parked-gate");
      assert.equal(parked.lifecycle.gateId, "reference-field-review-reference-person-lookup");
      const { title, spreadsheetDifferences } = await f.card(parked);
      assert.deepEqual(
        { title, spreadsheetDifferences },
        { title: "Legal name differs from the spreadsheet",
          spreadsheetDifferences: [{ source: "Fall roster › Hires, row 3", rows: [{ label: "Legal name", run: "Example, Blair", spreadsheet: ROW_ONLY_NAME }] }] },
      );
      const lookups = f.database.authority.runs.listChildren(parked.envelope.runId);
      assert.equal(lookups.length, 1);
      assert.equal(lookups[0]?.envelope.workflow, "person-lookup");
      assert.equal(lookups[0]?.input.workbookReferences, undefined);
      assert.deepEqual(f.fieldReads.filter(read => read.runId === parked.envelope.runId), [{ runId: parked.envelope.runId, key: "10000002" }]);
      assert.equal(f.savedResults(), 0);
      assert.equal(f.canonical.kernel.execute({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(),
        requestedBy: "local-operator", source: "dashboard", family: "gate", type: "resolve-gate",
        target: { runId: parked.envelope.runId, gateId: parked.lifecycle.gateId, expectedVersion: parked.version },
        payload: { result: { schemaHash: deriveSchemaHash(ReferenceReviewSchema, "output"), value: { decision: "continue" } } },
      }).state, "applied");
      const settled = (await f.execute()).run;
      assert.ok(settled?.lifecycle.state === "terminal" && settled.lifecycle.outcome === "done");
      assert.equal(f.fieldReads.length, 2);
      for (const child of f.people()) {
        const typeIds = (child.input.workbookReferences ?? []).map(bound => parseRunWorkbookReference(bound).request.typeId);
        assert.deepEqual(typeIds, [REFERENCE_CHECK_ID, REFERENCE_CHECK_ID], "a person child gets the extra picks, never the required roster");
        assert.equal(child.lifecycle.state === "terminal" && child.lifecycle.outcome, "done");
      }
      for (const document of f.database.authority.runs.listChildren(f.run.envelope.runId).filter(child => child.envelope.workflow === "ocr")) {
        assert.equal(document.input.workbookReferences, undefined, "OCR declares no second check");
      }
      assert.deepEqual(f.linesByPerson(), {
        "10000001": ["Hires, row 2: Legal name matches", "Hires, row 2: Date of Birth matches", "Hires, row 2: Employee ID matches", "Issued, row 2: Employee ID matches"],
        "10000002": ["Not in Issued", "Hires, row 3: Date of Birth matches", "Hires, row 3: Employee ID matches", "Hires, row 3: Legal name differs"],
      });
      const output = I9CheckStartResultSchema.parse(f.database.authority.runResults.get(f.run.envelope.runId)?.result.value);
      assert.deepEqual(output.tracker.rows.map(row => [row.ucpathEmplId, row.action]), [["10000001", "Keep"], ["10000002", "Keep"]]);
      assert.equal(f.savedResults(), 1);
      assert.equal(JSON.stringify(f.people().map(child => f.events(child))).includes(ROW_ONLY_NAME), false);
    });
  });

  it("compares the earlier DOB at lookup and stops a dry run at the later Action History separation date", async () => {
    const f = await fixture({ dryRun: true, checks: [{ ...ROSTER, fields: ["eid", "dob", "separationDate"],
      rows: [["10000001", "2001-02-03", "2024-01-01"], ["10000002", "2001-02-03", "2024-01-02"]] }] });
    await f.runToEnd();
    const parked = f.people().find(child => child.lifecycle.state === "parked-gate");
    assert.ok(parked?.lifecycle.state === "parked-gate");
    assert.equal(parked.lifecycle.gateId, "reference-field-review-retention-row");
    const { title, spreadsheetDifferences } = await f.card(parked);
    assert.deepEqual(
      { title, spreadsheetDifferences },
      { title: "Separation Date differs from the spreadsheet",
        spreadsheetDifferences: [{ source: "Fall roster › Hires, row 3", rows: [{ label: "Separation Date", run: "2024-01-01", spreadsheet: "2024-01-02" }] }] },
    );
    assert.deepEqual(f.checkLines(parked), ["Hires, row 3: Date of Birth matches", "Hires, row 3: Employee ID matches", "Hires, row 3: Separation Date differs"]);
    assert.deepEqual(f.fieldReads.filter(read => read.runId === parked.envelope.runId), [{ runId: parked.envelope.runId, key: "10000002" }]);
    assert.equal(f.savedResults(), 0);
  });

  it.each([["none", "not-found"], ["multiple", "multiple-matches"]] as const)(
    "finishes when the delegated lookup returns %s and logs that there was no key",
    async (nameSearch, outcome) => {
      const f = await fixture({ nameSearch, checks: [ROSTER] });
      const settled = await f.runToEnd();
      assert.ok(settled?.lifecycle.state === "terminal" && settled.lifecycle.outcome === "done");
      assert.equal(f.people().length, 2);
      for (const child of f.people()) {
        assert.ok(child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done");
        const [lookup] = f.database.authority.runs.listChildren(child.envelope.runId);
        assert.ok(lookup?.envelope.workflow === "person-lookup");
        const result = PersonLookupResultSchema.parse(f.database.authority.runResults.get(lookup.envelope.runId)?.result.value);
        assert.equal(result.activeStatus.state, outcome);
        assert.deepEqual(f.checkLines(child), ["Reference not checked: no Employee ID"]);
        assert.deepEqual(f.database.authority.gateResults.listByRun(child.envelope.runId), []);
      }
      assert.deepEqual(f.fieldReads, []);
      const documents = f.database.authority.runs.listChildren(f.run.envelope.runId).filter(run => run.envelope.workflow === "ocr");
      assert.equal(documents.length, 1, "one approved PDF supplies both people to the reference proof");
    },
  );

  it("reports a person UCPath Match does not find as not found instead of invalid check data", async () => {
    const f = await fixture({ nameSearch: "none", personMatch: "none", checks: [ROSTER] });
    const settled = await f.runToEnd();
    assert.ok(settled?.lifecycle.state === "terminal" && settled.lifecycle.outcome === "done", JSON.stringify(settled?.lifecycle));
    assert.equal(f.people().length, 2);
    for (const child of f.people()) {
      assert.ok(child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done", JSON.stringify(child.lifecycle));
      const { identity } = ChildResultSchema.parse(f.database.authority.runResults.get(child.envelope.runId)?.result.value);
      assert.deepEqual(identity, { status: "not-found", candidateCount: 0 });
    }
  });

  it("continues a dry run with missing rows", async () => {
    const f = await fixture({ dryRun: true, checks: [BADGES] });
    await f.runToEnd();
    assert.deepEqual(f.linesByPerson(), { "10000001": ["Issued, row 2: Employee ID matches"], "10000002": ["Not in Issued"] });
    assert.equal(f.savedResults(), 0);
  });
});
