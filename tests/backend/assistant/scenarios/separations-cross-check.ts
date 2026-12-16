import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { renderSeparationsCrossCheck } from "../../../../src/backend/assistant/separations-cross-check-reply.js";
import { runSeparationsCrossCheck, type CrossCheckPorts, type CrossCheckResult, type CrossCheckRow } from "../../../../src/backend/assistant/separations-cross-check.js";
import { AssistantReplyPartsSchema } from "../../../../src/models/dashboard/assistant.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";

const rows: CrossCheckRow[] = Array.from({ length: 45 }, (_, index) => ({ position: `worksheet 1 data row ${String(index + 1)}`,
  dateKey: "2026-09-01", fields: { eid: String(10_990_100 + index), name: `Fixtureworker, Sample ${String(index + 1)}`, date: "2026-09-01" } }));

function startCrossCheck() {
  const records = new Map<string, RunRecord>(), results = new Map<string, CrossCheckResult>();
  const listeners = new Map<string, () => void>(), waves: string[][] = [], cancelled: string[] = [], progress: number[] = [];
  const controller = new AbortController(), stopReason = Symbol("operator-stop");
  let highWater = 0;
  const runs: CrossCheckPorts["runs"] = {
    read: id => records.get(id), result: id => results.get(id) ?? null,
    observe(id, listener) { listeners.set(id, listener); return () => { listeners.delete(id); }; },
    async cancel(run) {
      const id = run.envelope.runId;
      cancelled.push(id);
      records.set(id, { ...run, version: PositiveIntSchema.parse(run.version + 1), lifecycle: { state: "terminal", outcome: "cancelled", endedAt: run.updatedAt } });
      listeners.get(id)?.();
      return true;
    },
  };
  const batch = runSeparationsCrossCheck({ rows, runs, signal: controller.signal, operatorStopped: () => controller.signal.reason === stopReason,
    assertOwner() {}, progress: completed => progress.push(completed),
    async start(entries) {
      const admitted = entries.map(emplId => {
        const base = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: false }));
        const run = RunRecordSchema.parse({ ...base, envelope: { ...base.envelope, workflow: "ucpath-check" },
          input: { ...base.input, parsed: { ...base.input.parsed, value: { emplId, checkKind: "job-row" } } } });
        records.set(run.envelope.runId, run);
        return run;
      });
      highWater = Math.max(highWater, [...records.values()].filter(run => run.lifecycle.state !== "terminal").length);
      waves.push(admitted.map(run => run.envelope.runId));
      return admitted;
    },
  });
  function complete(id: string, index: number) {
    const run = records.get(id), row = rows[index]; assert.ok(run && row);
    const result: CrossCheckResult = index === 1 ? { state: "not-found" } : index === 3 ? { state: "multiple-matches" } : { state: "found",
      fields: { ...row.fields, name: index === 2 ? "Fixtureworker, Updated" : row.fields.name,
        date: index === 0 ? "09/02/2026" : "09/01/2026" } };
    if (index !== 6) results.set(id, result);
    records.set(id, { ...run, version: PositiveIntSchema.parse(run.version + 1), lifecycle: { state: "terminal", outcome: "done", endedAt: run.updatedAt } });
    listeners.get(id)?.();
  }
  return { records, listeners, waves, cancelled, progress, controller, stopReason, batch, complete, highWater: () => highWater };
}

export async function assertCrossCheckScenario(stop: boolean) {
  const { records, listeners, waves, cancelled, progress, controller, stopReason, batch, complete, highWater } = startCrossCheck();
  for (const [wave, size] of [20, 20, 5].entries()) {
    await vi.waitFor(() => assert.equal(listeners.size, size));
    const ids = waves[wave]; assert.equal(ids.length, size);
    if (stop) {
      ids.slice(0, 5).forEach(complete);
      await vi.waitFor(() => assert.equal(progress.at(-1), 5));
      controller.abort(stopReason);
      break;
    }
    ids.slice(0, -1).forEach((id, index) => complete(id, wave * 20 + index));
    await vi.waitFor(() => assert.equal(listeners.size, 1), { interval: 10 });
    assert.equal(waves.length, wave + 1);
    complete(ids[size - 1], wave * 20 + size - 1);
  }
  const result = await batch, report = renderSeparationsCrossCheck(result, rows.length), parts = AssistantReplyPartsSchema.parse(report.parts);
  assert.equal(highWater(), 20);
  assert.deepEqual(waves.map(wave => wave.length), stop ? [20] : [20, 20, 5]);
  assert.equal(records.size, stop ? 20 : 45);
  assert.deepEqual(cancelled, stop ? waves[0].slice(5) : []);
  assert.equal(listeners.size, 0);
  assert.match(report.modelText, stop ? /^Stopped\. Checked 4 of 45 rows/u : /^Checked 43 of 45 rows/u);
  assert.equal(report.modelText.includes(rows[0].fields.eid), false);
  assert.doesNotMatch(report.modelText, /Fixtureworker|09\/02\/2026/u);
  const reportRows = parts.filter(part => part.kind === "bullets").flatMap(part => part.items);
  assert.equal(reportRows.length, 3);
  assert.deepEqual(reportRows.flatMap(row => row.filter(part => part.kind === "value")), [
    { kind: "value", previous: "2026-09-01", value: "09/02/2026" }, { kind: "value", previous: "Fixtureworker, Sample 3", value: "Fixtureworker, Updated" },
  ]);
  assert.match(JSON.stringify(parts), /1 not found in UCPath/u);
  if (!stop) assert.match(JSON.stringify(parts), /Verified UCPath results were unavailable for 1 row/u);
  assert.doesNotMatch(JSON.stringify(parts), /Fixtureworker, Sample 5/u);
}
