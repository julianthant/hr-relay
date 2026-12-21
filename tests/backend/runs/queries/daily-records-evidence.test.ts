import { expect, it } from "vitest";
import { dailyRecordRows } from "../../../../src/backend/runs/queries/daily-records-evidence.js";
import { dailyRecordsEvidenceFixture } from "../../../support/fixtures/daily-records-evidence.js";

it("retains separate proof-backed, already-present and unknown actions in the same attempt", () => {
  const { run, evidence } = dailyRecordsEvidenceFixture(false);
  const rows = dailyRecordRows(run, evidence);
  expect(rows.map(row => [row.outcome, row.document, row.action?.completion])).toEqual([
    ["verified-submission", "80001", "upload-verify"], ["observed-existing", "80002", "upload-verify"], ["unknown", null, undefined],
  ]);
  expect(rows.every(row => row.runId === run.envelope.runId && row.person === null)).toBe(true);
});

it("keeps a preview and a successful run without write evidence out of verified submissions", () => {
  const { run, evidence } = dailyRecordsEvidenceFixture(true);
  expect(dailyRecordRows(run, evidence).map(row => row.outcome)).toEqual(["unknown", "observed-existing", "unknown", "preview"]);
  const live = dailyRecordsEvidenceFixture(false);
  expect(dailyRecordRows(live.run, { ...live.evidence, receipt: undefined }).map(row => row.outcome)).toEqual(["completed"]);
});
