import assert from "node:assert/strict";
import { afterAll, afterEach, it, vi } from "vitest";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { parkedSaveOf } from "../../../support/helpers/backend/parked-save-answer.js";
import { changePair, insertSkip, prefixDamage, prerequisites, releases, splitFinish, walkCheck, type InterruptedCheck } from "../../../support/helpers/backend/held-check-boundaries.js";
import { recoverInterruptedCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
import { createOnboardingRunWorld } from "../../../support/helpers/backend/onboarding-run-world.js";
import { CrmReadHireData } from "../../../../src/models/systems/crm/read-hire-data.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";

const onboarding = createOnboardingRunWorld();
afterAll(onboarding.close);
afterEach(async () => {
  vi.restoreAllMocks();
  await onboarding.cleanup();
});

async function parkedHire(asserted = false) {
  const h: Awaited<ReturnType<typeof onboarding.executionFixture>> = await onboarding.executionFixture(false, { match: "unique", selectedRow: true,
    hire: { beforeStage: async () => h.clock.advanceWall(1), submitFailure: new Error("Synthetic lost hire response") } });
  const { database, descriptor: hire } = h;
  const { fields, department, recruitmentNumber, recordUrl, personalEmail } = CrmReadHireData.example;
  const reference = { step: "reference-check", facts: { referenceResult: "Not checked" } };
  const stepOmissions = [reference, ...asserted ? [{ step: "crm-data", facts: { ...fields, department, recruitmentNumber, recordUrl,
    personalEmail, workEmail: null, middleName: null, ssn: null, addressLine2: null, phone: null } }] : []];
  const run = h.start({ ...h.request, selectedStepKeys: hire.timeline.map(step => step.key).filter(key => !stepOmissions.some(item => item.step === key)), stepOmissions });
  const { runId } = run.envelope;
  assert.equal(run.envelope.stepOmissions?.length, stepOmissions.length);
  assert.deepEqual(run.envelope.stepOmissions?.filter(item => item.step === reference.step), [{ ...reference, labels: { referenceResult: "Reference spreadsheet result" } }]);
  assert.deepEqual(descriptorRuntimeNodes(hire).slice(0, 2).map(node => node.id), prerequisites.slice(0, 2).map(node => node.nodeId));
  assert.deepEqual(hire.stepOmissions.find(spec => spec.step === "reference-check")?.produces, {});
  await h.execution.execute(run, new AbortController().signal);
  assert.equal(parkedSaveOf(database, runId).intent.taskId, "ucpath/create-hire");
  return { h, run, database, hire, execution: h.rawExecution, clock: h.clock };
}

const hireCases = releases.flatMap(release => [false, true].map(asserted => ({ release, asserted })));
type Hire = Awaited<ReturnType<typeof parkedHire>>;

function checkStartingPair({ database, run, hire }: Hire, { paused }: InterruptedCheck, count: number) {
  const { runId, traceId } = run.envelope;
  const ports = database.authority;
  const rows = ports.runStateFacts.list(runId);
  const claim = rows.at(-2 * count - 1)?.fact;
  assert.ok(claim);
  assert.equal(claim.kind, "claimed");
  for (const { fact } of rows.slice(-2 * count)) {
    assert.ok(fact.kind === "step-started" || fact.kind === "step-finished");
    assert.equal(fact.at, claim.at);
  }
  assert.equal(queuedCheckControl(ports, paused, hire), "resume");
  assert.equal(queuedCheckControl(ports, { ...paused, envelope: { ...paused.envelope, stepOmissions: [] } }, hire), "held");
  const damagePorts: AuthorityRepositories = { ...ports, runStateFacts: { ...ports.runStateFacts, list: id => id === runId ? rows : ports.runStateFacts.list(id) } };
  for (const damage of prefixDamage(runId, traceId, paused.claimGeneration, count)) {
    assert.equal(queuedCheckControl({ ...ports, ...damage(damagePorts) }, paused, hire), "held");
  }
}

const hireStages = ["crm-source", "hire-plan", "ucpath-source", "hire-subject", "write-plan"];
it.each(hireCases)("restores hire Check on $release at every ordered boundary with asserted CRM $asserted", async ({ release, asserted }) => {
  const f = await parkedHire(asserted);
  const starting = prerequisites.slice(0, 2).map(({ nodeId }, index) => ({ target: nodeId, count: index + 1, sameInstant: true }));
  const boundaries = hireStages.flatMap(stage => ["reference-fields", "reference-field-review"].map(kind => ({
    stage, target: `${kind}-${stage}`, entered: stage === "write-plan" ? "i9-lookup-child" : asserted ? "crm-source" : undefined,
  })));
  if (asserted) boundaries.unshift({ stage: "crm-source", target: "crm-source", entered: "crm-source" });
  await walkCheck(f, { stepped: true, tick: true, choice: "recheck-write", release }, [...starting, ...boundaries], (boundary, result) => {
    f.database.withAuthorityReadSnapshot(() => {
      if ("count" in boundary) checkStartingPair(f, result, boundary.count);
      else checkHire(f, result, boundary, asserted);
    });
    recoverInterruptedCheck({ database: f.database, clock: f.clock, profile: f.h.profile }, result.parked, f.hire, release === "pause" ? "cold" : "held");
    assert.deepEqual(f.h.hire.events.filter(event => event === "commit:hire"), ["commit:hire"]);
    assert.deepEqual(f.h.repository.runOperations(f.run.envelope.runId), []);
  });
});

function checkHire({ run, database, hire }: Hire, { paused, enteredAt }: InterruptedCheck,
  { stage, target }: { stage: string; target: string }, asserted: boolean) {
  const { runId, traceId } = run.envelope;
  const ports = database.authority;
  const { timelineEvents, runStateFacts } = ports;
  const generation = Number(paused.claimGeneration);
  const nodes = descriptorRuntimeNodes(hire);
  const index = nodes.findIndex(node => node.id === target);
  assert.ok(index > 0 && index < nodes.findIndex(node => node.id === paused.envelope.startAt));
  const prefix = nodes.slice(0, index + 1);
  const skipped = prefix.filter(node => node.id.startsWith("reference-"));
  const pairs = prefix.filter(node => skipped.includes(node) || asserted && node.id === "crm-source");
  const rows = runStateFacts.list(runId);
  assert.equal(rows.at(-2 * pairs.length - 1)?.fact.kind, "claimed");
  assert.deepEqual(rows.slice(-2 * pairs.length).map(({ fact }) => {
    assert.ok(fact.kind === "step-started" || fact.kind === "step-finished");
    return [fact.execution, fact.kind === "step-started" ? fact.kind : fact.notRunReason];
  }), pairs.flatMap(({ id }) => {
    const execution = `${traceId}/${id}#${generation}.1`;
    return [[execution, "step-started"], [execution, id === "crm-source" ? "operator-asserted" : "step-omitted"]];
  }));
  const events = timelineEvents.page({ runId, after: 0, limit: 1000 });
  const replays = events.flatMap(event => event.payload.kind === "checkpoint-replayed" && event.payload.claimGeneration === generation
    ? [{ event, id: event.payload.checkpoint.nodeId }] : []);
  assert.deepEqual(replays.map(row => row.id), prefix.filter(node => node.kind === "task" && !skipped.includes(node)).map(node => node.id));
  assert.equal(replays.at(-1)?.id, stage);
  assert.equal(queuedCheckControl(ports, paused, hire), "resume");
  for (const { event, id } of replays) {
    const page: typeof timelineEvents.page = request => timelineEvents.page(request).filter(row => row.eventId !== event.eventId);
    assert.equal(queuedCheckControl({ ...ports, timelineEvents: { ...timelineEvents, page } }, paused, hire), "held", id);
  }
  function moveReplay(id: string, at: ReturnType<typeof IsoInstantSchema.parse>) {
    const event = replays.find(row => row.id === id)?.event;
    assert.ok(event);
    const changed = { ...event, recordedAt: at, occurredAt: at };
    return queuedCheckControl({ ...ports, timelineEvents: { ...timelineEvents,
      page: request => timelineEvents.page(request).map(row => row.eventId === event.eventId ? changed : row),
      get: (key, owner) => key === event.eventId ? changed : timelineEvents.get(key, owner),
    } }, paused, hire);
  }
  function settled(id: string) {
    const [start, end] = rows.flatMap(({ fact }) => "execution" in fact && fact.execution === `${traceId}/${id}#${generation}.1` ? [fact] : []);
    assert.ok(start?.kind === "step-started" && end?.kind === "step-finished" && start.at === end.at);
    return end.at;
  }
  const replay = replays.at(-1)?.event;
  const first = settled(target === stage ? stage : `reference-fields-${stage}`);
  assert.ok(replay && replay.occurredAt < first);
  assert.equal(moveReplay(stage, IsoInstantSchema.parse(new Date(Date.parse(first) + 1).toISOString())), "held");
  function checkAssertion() {
    const crm = replays.find(row => row.id === "crm-source")?.event;
    const at = settled("crm-source");
    assert.ok(crm && crm.occurredAt < at);
    assert.equal(moveReplay("crm-source", settled("reference-field-review-start")), "held");
    assert.equal(moveReplay("crm-source", at), "resume");
    assert.equal(moveReplay("crm-source", IsoInstantSchema.parse(new Date(Date.parse(at) + 1).toISOString())), "held");
    const execution = `${traceId}/crm-source#${generation}.1`;
    if (target !== "crm-source") {
      const missingPair = changePair(runId, execution, (start, finish, facts) => facts.filter(row => row !== start && row !== finish));
      assert.equal(queuedCheckControl({ ...ports, ...missingPair(ports) }, paused, hire), "held");
    }
    const late = changePair(runId, execution, (start, finish, facts) => facts.map(row => (row === start || row === finish) && "execution" in row.fact
      ? { ...row, fact: { ...row.fact, at: IsoInstantSchema.parse("2100-01-01T00:00:00.000Z") } } : row));
    for (const damage of [late, splitFinish(runId, execution), changePair(runId, execution, insertSkip(`${traceId}/extra#${generation}.1`, "condition-false"))]) {
      assert.equal(queuedCheckControl({ ...ports, ...damage(ports) }, paused, hire), "held");
    }
  }
  if (asserted) checkAssertion();
  function checkLookup(replayedAt: string) {
    const prior = settled("reference-field-review-hire-subject");
    const lookup = replays.find(row => row.id === "i9-lookup")?.event;
    assert.ok(enteredAt && lookup);
    assert.ok(prior < enteredAt && enteredAt < lookup.occurredAt && lookup.occurredAt < replayedAt);
    assert.equal(moveReplay("i9-lookup", prior), "held");
    assert.equal(moveReplay("i9-lookup", IsoInstantSchema.parse(enteredAt)), "resume");
    const late = changePair(runId, `${traceId}/reference-field-review-hire-subject#${generation}.1`, (start, finish, facts) =>
      facts.map(row => (row === start || row === finish) && "execution" in row.fact ? { ...row, fact: { ...row.fact, at: lookup.occurredAt } } : row));
    assert.equal(queuedCheckControl({ ...ports, ...late(ports) }, paused, hire), "held");
  }
  if (stage === "write-plan") checkLookup(replay.occurredAt);
  const extra = changePair(runId, `${traceId}/${target}#${generation}.1`, insertSkip(`${traceId}/unplanned#${generation}.1`, "condition-false", true));
  assert.equal(queuedCheckControl({ ...ports, ...extra(ports) }, paused, hire), "held");
  const wrong = changePair(runId, `${traceId}/${target}#${generation}.1`, (_start, finish, facts) =>
    facts.map(row => row === finish && row.fact.kind === "step-finished" ? { ...row, fact: { ...row.fact, notRunReason: "condition-false" } } : row));
  assert.equal(queuedCheckControl({ ...ports, ...wrong(ports) }, paused, hire), "held");
  const missing = changePair(runId, `${traceId}/reference-field-review-start#${generation}.1`, (start, finish, facts) =>
    facts.filter(row => row !== start && row !== finish));
  assert.equal(queuedCheckControl({ ...ports, ...missing(ports) }, paused, hire), "held");
}

it.each(hireCases)("checks every resumed roster skip on $release with asserted CRM $asserted", async ({ release, asserted }) => {
  const f = await parkedHire(asserted);
  const { database, clock, h, hire } = f;
  const targets = asserted ? ["roster-choice", "crm-source", "reference-fields-crm-source"] : ["reference-fields-crm-source"];
  const boundaries = targets.map(target => ({ target, entered: asserted && target !== "roster-choice" ? "crm-source" : undefined }));
  await walkCheck(f, { stepped: true, tick: true, choice: "recheck-write", release, resume: hire }, boundaries, ({ target }, { parked, paused }) => {
    const { runId, traceId } = paused.envelope;
    const ports = database.authority, execution = `${traceId}/roster-choice#${paused.claimGeneration}.1`;
    const pair = ports.runStateFacts.list(runId).filter(row => "execution" in row.fact && row.fact.execution === execution);
    assert.deepEqual(pair.map(({ fact }) => fact.kind === "step-started" ? fact.name : fact.kind === "step-finished" ? fact.notRunReason : null), ["Choose roster row", "condition-false"]);
    assert.equal(queuedCheckControl(ports, paused, hire), "resume");
    const damage = [splitFinish(runId, execution), changePair(runId, execution, insertSkip(execution + "2", "condition-false", true)),
      changePair(runId, execution, (start, end, rows) => rows.map(row => (row === start || row === end) && "execution" in row.fact
        ? { ...row, fact: { ...row.fact, at: IsoInstantSchema.parse("2100-01-01T00:00:00.000Z") } } : row)),
      changePair(runId, execution, (start, _finish, rows) => rows.map(row => row === start && row.fact.kind === "step-started" ? { ...row, fact: { ...row.fact, name: "roster-choice" } } : row))];
    if (target !== "roster-choice") damage.push(changePair(runId, execution, (start, end, rows) => rows.filter(row => row !== start && row !== end)));
    for (const change of damage) assert.equal(queuedCheckControl({ ...ports, ...change(ports) }, paused, hire), "held");
    recoverInterruptedCheck({ database, clock, profile: h.profile }, parked, hire, release === "pause" ? "cold" : "held");
    assert.deepEqual(h.hire.events.filter(event => event === "commit:hire"), ["commit:hire"]);
    assert.deepEqual(h.repository.runOperations(runId), []);
  });
});
