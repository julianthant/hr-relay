import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { contactSaveMember, createEmergencyContactSaveWorld } from "../../../support/helpers/backend/emergency-contact-save-world.js";
import { answerParkedSave } from "../../../support/helpers/backend/parked-save-answer.js";
import { loseCheckAtEntry } from "../../../support/helpers/backend/held-check-renewal.js";
import { recoverInterruptedCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
import { refuseDamagedHistory } from "../../../support/helpers/backend/held-check-replays.js";

const world = createEmergencyContactSaveWorld();
const descriptor = contactSaveMember.descriptor;
type Row = ReturnType<AuthorityRepositories["runStateFacts"]["list"]>[number];
type Damage = Parameters<typeof refuseDamagedHistory>[3][number];
const prerequisites = [
  { nodeId: "reference-fields-start", name: "Compare reference fields" },
  { nodeId: "reference-field-review-start", name: "reference-field-review-start" },
  { nodeId: "reference-fields-map-contact", name: "Compare reference fields" },
  { nodeId: "reference-field-review-map-contact", name: "reference-field-review-map-contact" },
];

afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

function changePair(runId: string, execution: string, change: (start: Row, finish: Row, rows: Row[]) => Row[]): Damage {
  return ({ runStateFacts }) => {
    const rows = runStateFacts.list(runId);
    const pair = rows.filter(row => "execution" in row.fact && row.fact.execution === execution);
    const [start, finish] = pair;
    assert.ok(pair.length === 2 && start?.fact.kind === "step-started" && finish?.fact.kind === "step-finished");
    const changed = change(start, finish, rows);
    return { runStateFacts: { ...runStateFacts, list: id => id === runId ? changed : runStateFacts.list(id) } };
  };
}

function omissionDamage(runId: string, traceId: string, generation: number): Damage[] {
  return prerequisites.flatMap(({ nodeId, name }) => {
    const execution = `${traceId}/${nodeId}#${generation}.1`;
    const mutate = (change: (row: Row) => Row) => changePair(runId, execution, (start, finish, rows) =>
      rows.map(row => row === start || row === finish ? change(row) : row));
    return [
      changePair(runId, execution, (start, finish, rows) => rows.filter(row => row !== start && row !== finish)),
      changePair(runId, execution, (start, _finish, rows) => rows.filter(row => row !== start)),
      changePair(runId, execution, (_start, finish, rows) => rows.filter(row => row !== finish)),
      changePair(runId, execution, (start, finish, rows) => rows.map(row => row === start ? { ...finish, cursor: start.cursor }
        : row === finish ? { ...start, cursor: finish.cursor } : row)),
      changePair(runId, execution, (start, finish, rows) => rows.flatMap(row => row === finish ? [start, finish] : [row])),
      mutate(row => ({ ...row, runId: randomUUID() })),
      mutate(row => "execution" in row.fact ? { ...row, fact: { ...row.fact, attempt: PositiveIntSchema.parse(row.fact.attempt + 1) } } : row),
      mutate(row => "execution" in row.fact ? { ...row, fact: { ...row.fact, execution: execution.replace(`#${generation}.`, `#${generation - 1}.`) } } : row),
      mutate(row => "execution" in row.fact ? { ...row, fact: { ...row.fact, execution: execution + "2" } } : row),
      mutate(row => row.fact.kind === "step-started" ? { ...row, fact: { ...row.fact, name: name + " changed" } } : row),
      mutate(row => ({ ...row, cursor: PositiveIntSchema.parse(1) })),
      mutate(row => "at" in row.fact ? { ...row, fact: { ...row.fact, at: IsoInstantSchema.parse("2000-01-01T00:00:00.000Z") } } : row),
      mutate(row => row.fact.kind === "step-finished"
        ? { ...row, fact: { ...row.fact, at: IsoInstantSchema.parse("2100-01-01T00:00:00.000Z") } } : row),
      ...(["operator-asserted", "condition-false", "required-evidence-unavailable", null] as const).map(notRunReason => mutate(row =>
        row.fact.kind === "step-finished" ? { ...row, fact: { ...row.fact, notRunReason } } : row)),
      mutate(row => row.fact.kind === "step-finished" ? { ...row, fact: { ...row.fact, outcome: "done" } } : row),
    ];
  });
}

it.each(["entry", "replay"] as const)("restores Saved only with the planned ordered omission proof at assertion %s", async boundary => {
  const options: NonNullable<Parameters<typeof world.memberFixture>[0]> = { failure: "save-after", useRunClock: true,
    stepOmissions: [{ step: "reference-check", facts: { referenceResult: "Confirmed" } }] };
  const f = await world.memberFixture(options);
  delete options.failure;
  const { database, execution, clock } = f;
  const { runId, traceId } = f.run.envelope;
  const answer = () => assert.equal(answerParkedSave({ database, kernel: execution.kernel, clock }, runId, "Saved").state, "applied");
  answer();
  const parked = await loseCheckAtEntry(f, { runId, nodeId: "reference-fields-read-contacts", boundary, prerequisites },
    () => execution.execute(f.run, world.SIGNAL));
  answer();
  const queued = database.authority.runs.get(runId);
  assert.ok(queued?.lifecycle.state === "queued");
  assert.equal(execution.lifecycle.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  const paused = database.authority.runs.get(runId);
  assert.ok(paused?.pause?.state === "paused");
  assert.equal(queuedCheckControl(database.authority, paused, descriptor), "resume");
  const { workflow, itemId, attempt } = paused.envelope;
  for (const { nodeId } of prerequisites) {
    assert.deepEqual(database.authority.runCheckpoints.listByAttempt(workflow, itemId, nodeId, attempt), []);
  }
  const changes = omissionDamage(runId, traceId, parked.claimGeneration);
  const beforeRestore = refuseDamagedHistory({ database, clock }, descriptor, runId, changes);
  recoverInterruptedCheck({ ...f, profile: f.authority, beforeRestore }, parked, descriptor, boundary === "entry" ? "cold" : "held");
  assert.equal(f.persistence.submissions.length, 1);
  assert.deepEqual(f.children(), []);
  assert.equal(f.filing.imports(), 0);
});
