import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it, vi } from "vitest";
import { lifecycleCommandId, RunLifecycleRefusedError } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { IsoInstantSchema, NodeIdSchema, PositiveIntSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { contactSaveMember, createEmergencyContactSaveWorld } from "../../../support/helpers/backend/emergency-contact-save-world.js";
import { answerParkedSave, parkedSaveOf } from "../../../support/helpers/backend/parked-save-answer.js";
import { loseCheckAtEntry } from "../../../support/helpers/backend/held-check-renewal.js";
import { recoverInterruptedCheck, resumeCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
import { refuseDamagedHistory } from "../../../support/helpers/backend/held-check-replays.js";
import { createOnboardingRunWorld } from "../../../support/helpers/backend/onboarding-run-world.js";
import { CrmReadHireData } from "../../../../src/models/systems/crm/read-hire-data.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";

const onboarding = createOnboardingRunWorld();
afterAll(onboarding.close);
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
  await onboarding.cleanup();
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
      mutate(row => ({ ...row, runId: RunIdSchema.parse(randomUUID()) })),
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

function extraSkips(runId: string, traceId: string, generation: number, count = prerequisites.length): Damage[] {
  const reasons = ["condition-false", "operator-asserted", "required-evidence-unavailable", "step-omitted"] as const;
  const changes: Damage[] = [];
  for (const [index, { nodeId }] of prerequisites.slice(0, count).entries()) {
    const positions = index === count - 1 ? [0, 1, 2] : [0, 1];
    for (const offset of positions) changes.push(...reasons.map(notRunReason =>
      changePair(runId, `${traceId}/${nodeId}#${generation}.1`, (start, finish, rows) => {
        assert.ok(start.fact.kind === "step-started" && finish.fact.kind === "step-finished");
        const execution = `${traceId}/unplanned#${generation}.1`;
        const changed = [...rows];
        changed.splice(rows.indexOf(start) + offset, 0,
          { ...start, fact: { ...start.fact, execution } },
          { ...finish, fact: { ...finish.fact, execution, notRunReason } });
        return changed.map((row, i) => ({ ...row, cursor: PositiveIntSchema.parse(i + 1) }));
      })));
  }
  return changes;
}

function conflictingOmissions(runId: string, generation: number): Damage[] {
  return prerequisites.flatMap<Damage>(({ nodeId }) => [
    ({ runCheckpoints }: AuthorityRepositories) => ({ runCheckpoints: { ...runCheckpoints, get: key => {
      if (key.runId !== runId || key.nodeId !== nodeId) return runCheckpoints.get(key);
      const rows = runCheckpoints.listByRunAttempt(descriptor.id, key.itemId, runId, key.attempt);
      const assertion = rows.find(row => row.assertion);
      assert.ok(assertion);
      return { ...assertion, nodeId: NodeIdSchema.parse(nodeId), claimGeneration: PositiveIntSchema.parse(generation) };
    } } }),
    ({ timelineEvents }: AuthorityRepositories) => ({ timelineEvents: { ...timelineEvents, get: (id, owner) => {
      if (id !== lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId, claimGeneration: generation })) return timelineEvents.get(id, owner);
      const event = timelineEvents.page({ runId, after: 0, limit: 1000 }).find(row => row.payload.kind === "checkpoint-recorded");
      assert.ok(event);
      return event;
    } } }),
  ]);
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
  const changes = [...omissionDamage(runId, traceId, parked.claimGeneration), ...conflictingOmissions(runId, parked.claimGeneration)];
  assert.equal(queuedCheckControl(database.authority, { ...paused, envelope: { ...paused.envelope, stepOmissions: [] } }, descriptor), "held");
  const first = prerequisites[0], second = prerequisites[1];
  assert.ok(first && second);
  changes.push(changePair(runId, `${traceId}/${first.nodeId}#${parked.claimGeneration}.1`, (_start, _finish, rows) => rows.map(row => {
    if (!("execution" in row.fact)) return row;
    const execution = row.fact.execution.replace(first.nodeId, "temporary").replace(second.nodeId, first.nodeId).replace("temporary", second.nodeId);
    const name = row.fact.kind === "step-started" ? row.fact.name === first.name ? second.name : row.fact.name === second.name ? first.name : row.fact.name : undefined;
    return { ...row, fact: { ...row.fact, execution, ...(name === undefined ? {} : { name }) } };
  })));
  changes.push(...extraSkips(runId, traceId, parked.claimGeneration));
  const { runStateFacts } = database.authority;
  const spaced = { ...runStateFacts, list: (id: string) => runStateFacts.list(id).map(row => ({ ...row, cursor: PositiveIntSchema.parse(row.cursor * 3) })) };
  assert.equal(queuedCheckControl({ ...database.authority, runStateFacts: spaced }, paused, descriptor), "resume");
  const beforeRestore = refuseDamagedHistory({ database, clock }, descriptor, runId, changes);
  recoverInterruptedCheck({ ...f, profile: f.authority, beforeRestore }, parked, descriptor, boundary === "entry" ? "cold" : "held");
  assert.equal(f.persistence.submissions.length, 1);
  assert.deepEqual(f.children(), []);
  assert.equal(f.filing.imports(), 0);
});

type Fixture = Pick<Awaited<ReturnType<typeof world.memberFixture>>, "database" | "execution" | "clock" | "run">;
type Release = "pause" | "loss";
type Boundary = number | "approved-record" | "map-contact" | { target: string; entered: string | undefined };
type Choice = "Saved" | "resolve-write-absent" | "recheck-write";

async function releaseAfterPair(f: Fixture, count: Boundary, release: Release, { stepped, choice }: { stepped: boolean; choice: Choice }) {
  const { database, execution, clock } = f;
  const { runId, traceId } = f.run.envelope;
  const target = typeof count === "number" ? prerequisites[count - 1]?.nodeId : typeof count === "string" ? count : count.target;
  const entered = typeof count === "number" ? choice === "resolve-write-absent" && count > 2 ? "map-contact" : undefined
    : typeof count === "string" ? count : count.entered;
  const transact = database.withAuthorityTransaction.bind(database);
  let reached = false;
  let enteredAt: string | undefined;
  const now = clock.now.bind(clock);
  const tick = typeof count === "object" ? vi.spyOn(clock, "now").mockImplementation(() => {
    clock.advanceWall(1);
    return now();
  }) : undefined;
  const spy = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(<Result>(work: (ports: AuthorityRepositories) => Result) => {
    const result = transact(work);
    if (reached || database.hasOpenTransaction()) return result;
    const run = database.authority.runs.get(runId);
    if (run?.lifecycle.state !== "running") return result;
    const last = database.authority.runStateFacts.list(runId).at(-1)?.fact;
    if (stepped && last?.kind === "step-finished") clock.advanceWall(2);
    if (last?.kind !== "step-finished" || last.execution !== `${traceId}/${target}#${run.claimGeneration}.1`) return result;
    reached = true;
    if (!stepped) clock.advanceWall(2);
    assert.equal(run.lifecycle.currentNodeId, entered);
    enteredAt = run.lifecycle.heartbeatAt;
    if (release === "pause") {
      const pause = execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "pause", source: "dashboard", requestedBy: "local-operator",
        requestedAt: clock.now().toISOString(), target: { runId, expectedVersion: run.version } });
      assert.equal(pause.state, "applied");
      return result;
    }
    const claim = { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration };
    const lost = execution.lifecycle.requeue({ commandId: randomUUID(), runId, claim, expectedVersion: run.version, cause: "recovery" });
    assert.ok(lost.state === "recovery-required" && lost.parked);
    throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
  });
  try {
    await execution.execute(f.run, world.SIGNAL);
  } finally {
    tick?.mockRestore();
    spy.mockRestore();
  }
  assert.equal(reached, true);
  return enteredAt;
}

function splitFinish(runId: string, execution: string) {
  return changePair(runId, execution, (_start, finish, rows) => rows.map(row => row === finish && row.fact.kind === "step-finished"
    ? { ...row, fact: { ...row.fact, at: IsoInstantSchema.parse(new Date(Date.parse(row.fact.at) + 1).toISOString()) } } : row));
}

function prefixDamage(runId: string, traceId: string, generation: number, count: number) {
  const changes = extraSkips(runId, traceId, generation, count);
  changes.push(splitFinish(runId, `${traceId}/${prerequisites[count - 1]?.nodeId}#${generation}.1`));
  for (const [index, { nodeId }] of prerequisites.slice(0, count).entries()) {
    const pair = (change: Parameters<typeof changePair>[2]) => changePair(runId, `${traceId}/${nodeId}#${generation}.1`, change);
    if (index + 1 < count) changes.push(pair((start, finish, rows) => rows.filter(row => row !== start && row !== finish)));
    changes.push(
      pair((start, _finish, rows) => rows.filter(row => row !== start)),
      pair((_start, finish, rows) => rows.filter(row => row !== finish)),
      pair((start, _finish, rows) => rows.map(row => row === start && row.fact.kind === "step-started" ? { ...row, fact: { ...row.fact, name: "wrong" } } : row)),
      pair((_start, finish, rows) => rows.map(row => row === finish && row.fact.kind === "step-finished"
        ? { ...row, fact: { ...row.fact, notRunReason: "condition-false" } } : row)),
      pair((start, finish, rows) => rows.map(row => row === start || row === finish ? { ...row, cursor: PositiveIntSchema.parse(1) } : row)),
    );
  }
  return changes;
}

function insertSkip(execution: string, notRunReason: "condition-false" | "operator-asserted", after = false) {
  return (start: Row, finish: Row, rows: Row[]) => {
    assert.ok(start.fact.kind === "step-started" && finish.fact.kind === "step-finished");
    const changed = [...rows];
    const at = after ? finish.fact.at : start.fact.at;
    changed.splice(after ? rows.indexOf(finish) + 1 : rows.indexOf(start), 0,
      { ...start, fact: { ...start.fact, execution, at } },
      { ...finish, fact: { ...finish.fact, execution, at, outcome: "skipped", notRunReason } });
    return changed.map((row, index) => ({ ...row, cursor: PositiveIntSchema.parse(3 * (index + 1)) }));
  };
}

function readDamage(runId: string, traceId: string, generation: number): Damage[] {
  const pair = (id: string, change: Parameters<typeof changePair>[2]) => changePair(runId, `${traceId}/${id}#${generation}.1`, change);
  return [
    ...["approved-record", "map-contact"].flatMap(id => [
      ...(["condition-false", "operator-asserted"] as const).map(reason => pair(id, insertSkip(`${traceId}/unplanned#${generation}.1`, reason))),
      pair(id, (start, finish, rows) => rows.filter(row => row !== start && row !== finish)),
      pair(id, (start, _finish, rows) => {
        const prior = rows[rows.indexOf(start) - 1]?.fact;
        assert.ok(prior?.kind === "step-finished" && start.fact.kind === "step-started" && prior.at < start.fact.at);
        const at = IsoInstantSchema.parse(new Date(Date.parse(prior.at) - 1).toISOString());
        return rows.map(row => row === start && row.fact.kind === "step-started" ? { ...row, fact: { ...row.fact, at } } : row);
      }),
    ]),
    pair("reference-fields-map-contact", (start, finish, rows) => {
      const prior = rows[rows.indexOf(start) - 1]?.fact;
      assert.ok(prior?.kind === "step-finished" && start.fact.kind === "step-started" && prior.at < start.fact.at);
      const at = IsoInstantSchema.parse(new Date(Date.parse(prior.at) - 1).toISOString());
      return rows.map(row => (row === start || row === finish) && "execution" in row.fact ? { ...row, fact: { ...row.fact, at } } : row);
    }),
  ];
}

function lateRecording(runId: string, generation: number, nodeId: string): Damage {
  return ({ timelineEvents }) => {
    const event = timelineEvents.page({ runId, after: 0, limit: 1000 }).find(({ payload }) =>
      payload.kind === "checkpoint-recorded" && payload.claimGeneration === generation && payload.checkpoint.nodeId === nodeId);
    assert.ok(event);
    const late = { ...event, recordedAt: IsoInstantSchema.parse(new Date(Date.parse(event.recordedAt) + 1).toISOString()) };
    return { timelineEvents: { ...timelineEvents,
      get: (id, owner) => id === event.eventId ? late : timelineEvents.get(id, owner),
      page: request => timelineEvents.page(request).map(row => row.eventId === event.eventId ? late : row),
    } };
  };
}

function conflictingCommand({ commands, commandAudits }: AuthorityRepositories, runId: string, version: number, saved: boolean) {
  const answers = commands.listRunWriteAnswers(runId);
  const first = answers.find(command => command.family === "run" && command.type === "recheck-write" && command.target.expectedVersion === version);
  assert.ok(first?.family === "run" && first.type === "recheck-write");
  assert.equal(first.payload.operatorConfirmedSaved, saved ? true : undefined);
  const audit = commandAudits.findByCommand(first.commandId);
  assert.ok(audit);
  assert.deepEqual(audit.request, first);
  const request = { ...first, payload: { occurrenceKeyDigest: first.payload.occurrenceKeyDigest,
    ...(first.payload.operatorConfirmedSaved ? {} : { operatorConfirmedSaved: true as const }) } };
  const changed: Partial<AuthorityRepositories> = {
    commands: { ...commands, get: id => id === first.commandId ? request : commands.get(id),
      listRunWriteAnswers: id => id === runId ? answers.map(command => command === first ? request : command) : commands.listRunWriteAnswers(id) },
  };
  return changed;
}

async function pausedAfterPair(release: Release, count: Boundary, choice: Choice, stepped = false) {
  const options: NonNullable<Parameters<typeof world.memberFixture>[0]> = { failure: choice === "Saved" ? "save-after" : "save-before", useRunClock: true,
    stepOmissions: [{ step: "reference-check", facts: { referenceResult: "Confirmed" } }] };
  const f = await world.memberFixture(options);
  delete options.failure;
  return { f, ...await pauseCheck(f, count, release, { stepped, choice }) };
}

async function pauseCheck(f: Fixture, count: Boundary, release: Release, { stepped, choice, resume }: { stepped: boolean; choice: Choice; resume?: Parameters<typeof resumeCheck>[3] }) {
  const { database, execution, clock } = f;
  const { runId } = f.run.envelope;
  const answer = () => assert.equal(answerParkedSave({ database, kernel: execution.kernel, clock }, runId, choice).state, "applied");
  let parked = parkedSaveOf(database, runId).run;
  const originalVersion = parked.version;
  answer();
  if (resume) {
    const queued = database.authority.runs.get(runId);
    assert.ok(queued?.lifecycle.state === "queued");
    assert.equal(execution.lifecycle.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
    const held = database.authority.runs.get(runId);
    assert.ok(held?.pause?.state === "paused");
    assert.ok(resumeCheck(database, clock, held, resume).envelope.continuation);
  }
  const enteredAt = await releaseAfterPair(f, count, release, { stepped, choice });
  if (release === "loss") {
    parked = parkedSaveOf(database, runId).run;
    answer();
    const queued = database.authority.runs.get(runId);
    assert.ok(queued?.lifecycle.state === "queued");
    assert.equal(execution.lifecycle.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  }
  const paused = database.authority.runs.get(runId);
  assert.ok(paused?.pause?.state === "paused" && paused.lifecycle.state === "queued");
  return { parked, paused, originalVersion, enteredAt };
}

const boundaries = [["pause", 1], ["pause", 2], ["pause", 3], ["pause", 4],
  ["loss", 1], ["loss", 2], ["loss", 3], ["loss", 4]] as const;

it.each(boundaries.flatMap(([release, count]) => (["Saved", "recheck-write", "resolve-write-absent"] as const)
  .map(choice => ({ release, count, choice }))))("restores $choice on $release after exactly $count omission pairs", async ({ release, count, choice }) => {
  const absent = choice === "resolve-write-absent";
  const { f, parked, paused, originalVersion } = await pausedAfterPair(release, count, choice, choice !== "Saved");
  const { database } = f;
  const { runId, traceId } = paused.envelope;
  const generation = Number(paused.claimGeneration);
  const { runStateFacts, timelineEvents, writeAttempts, lifecycleJournal } = database.authority;
  const rows = runStateFacts.list(runId);
  const reads = count > 2 ? ["approved-record", "map-contact"] : [];
  const fresh = absent && reads.length > 0;
  const expected = prerequisites.slice(0, count).flatMap(({ nodeId, name }) => {
    const execution = `${traceId}/${nodeId}#${generation}.1`;
    return [[execution, name], [execution, "step-omitted"]];
  });
  if (fresh) {
    for (const nodeId of reads.toReversed()) {
      const execution = `${traceId}/${nodeId}#${generation}.1`;
      expected.splice(4, 0, [execution, nodeId === "map-contact" ? "Map approved contact fields" : "Authenticate OCR release"], [execution, "done"]);
    }
  }
  assert.equal(rows.at(-1 - expected.length)?.fact.kind, "claimed");
  assert.deepEqual(rows.slice(-expected.length).map(({ fact }) => {
    assert.ok("execution" in fact);
    return [fact.execution, fact.kind === "step-started" ? fact.name : fact.notRunReason ?? fact.outcome];
  }), expected);
  const events = timelineEvents.page({ runId, after: 0, limit: 1000 }).flatMap(({ payload }) =>
    (payload.kind === "checkpoint-replayed" || payload.kind === "checkpoint-recorded") && payload.claimGeneration === generation
      ? [[payload.kind, payload.checkpoint.nodeId]] : []);
  assert.deepEqual(events, reads.map(id => [absent ? "checkpoint-recorded" : "checkpoint-replayed", id]));
  assert.equal(queuedCheckControl(database.authority, paused, descriptor), "resume");
  const spaced = { ...runStateFacts, list: (id: string) => runStateFacts.list(id).map(row => ({ ...row, cursor: PositiveIntSchema.parse(row.cursor * 3) })) };
  assert.equal(queuedCheckControl({ ...database.authority, runStateFacts: spaced }, paused, descriptor), "resume");
  if (!absent) {
    const conflict = conflictingCommand(database.authority, runId, originalVersion, choice === "Saved");
    assert.equal(queuedCheckControl({ ...database.authority, ...conflict }, paused, descriptor), "held");
  }
  assert.equal(queuedCheckControl(database.authority, { ...paused, envelope: { ...paused.envelope, stepOmissions: [] } }, descriptor), "held");
  if (count === 1) {
    const empty = { ...runStateFacts, list: (id: string) => id === runId ? rows.slice(0, -2) : runStateFacts.list(id) };
    assert.equal(queuedCheckControl({ ...database.authority, runStateFacts: empty }, paused, descriptor), "resume");
  }
  for (const nodeId of reads) {
    const page: typeof timelineEvents.page = request => timelineEvents.page(request).filter(({ payload }) =>
      (payload.kind !== "checkpoint-replayed" && payload.kind !== "checkpoint-recorded") || payload.claimGeneration !== generation || payload.checkpoint.nodeId !== nodeId);
    assert.equal(queuedCheckControl({ ...database.authority, timelineEvents: { ...timelineEvents, page } }, paused, descriptor), "held");
  }
  const changes = prefixDamage(runId, traceId, generation, count);
  changes.push(...conflictingOmissions(runId, generation).slice(0, count * 2));
  changes.push(({ runCheckpoints }) => ({ runCheckpoints: { ...runCheckpoints, get: key =>
    key.runId === runId && key.nodeId === "reference-fields-read-contacts" ? undefined : runCheckpoints.get(key) } }));
  changes.push(
    () => ({ writeAttempts: { ...writeAttempts, listByIntent: () => [] } }),
    () => ({ lifecycleJournal: { ...lifecycleJournal, findRunRevision: (id, version, pausedEdit) =>
      id === runId && version === originalVersion + 1 ? undefined : lifecycleJournal.findRunRevision(id, version, pausedEdit) } }),
  );
  if (fresh) changes.push(...readDamage(runId, traceId, generation), ...reads.map(id => lateRecording(runId, generation, id)));
  const damagePorts: AuthorityRepositories = { ...database.authority, runStateFacts: { ...runStateFacts, list: id => id === runId ? rows : runStateFacts.list(id) } };
  for (const damage of changes) {
    assert.equal(queuedCheckControl({ ...database.authority, ...damage(damagePorts) }, paused, descriptor), "held");
  }
  recoverInterruptedCheck({ ...f, profile: f.authority }, parked, descriptor, release === "pause" ? "cold" : "held");
  assert.equal(f.persistence.submissions.length, choice === "Saved" ? 1 : 0);
  assert.deepEqual(f.children(), []);
  assert.equal(f.filing.imports(), 0);
});

it.each(["split", "before replay", "after replay"] as const)("holds Saved with in-window omission damage at %s", async damage => {
  const { f, paused } = await pausedAfterPair("pause", 3, "Saved", true);
  const { runId } = paused.envelope;
  const ports = f.database.authority;
  const { runStateFacts, timelineEvents } = ports;
  const rows = runStateFacts.list(runId);
  const second = rows.at(-3)?.fact, third = rows.at(-1)?.fact;
  assert.ok(second?.kind === "step-finished" && third?.kind === "step-finished");
  const replay = timelineEvents.page({ runId, after: 0, limit: 1000 }).find(({ payload }) =>
    payload.kind === "checkpoint-replayed" && payload.claimGeneration === Number(paused.claimGeneration) && payload.checkpoint.nodeId === "map-contact");
  assert.ok(replay && Date.parse(second.at) < Date.parse(replay.occurredAt) && Date.parse(replay.occurredAt) <= Date.parse(third.at));
  const at = damage === "before replay" ? second.at : IsoInstantSchema.parse(new Date(Date.parse(third.at) + 1).toISOString());
  const count = damage === "split" ? 1 : damage === "before replay" ? 2 : 4;
  const changed = rows.map((row, index) => index >= rows.length - count && "execution" in row.fact ? { ...row, fact: { ...row.fact, at } } : row);
  assert.equal(queuedCheckControl(ports, paused, descriptor), "resume");
  assert.equal(queuedCheckControl({ ...ports, runStateFacts: { ...runStateFacts, list: id => id === runId ? changed : runStateFacts.list(id) } }, paused, descriptor), "held");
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
  await h.execution.execute(run, world.SIGNAL);
  assert.equal(parkedSaveOf(database, runId).intent.taskId, "ucpath/create-hire");
  return { h, run, database, hire, execution: h.rawExecution, clock: h.clock };
}

it.each(boundaries.filter(([, count]) => count <= 2).flatMap(([release, count]) => [false, true].map(asserted => ({ release, count, asserted }))))(
  "restores hire Check on $release with asserted CRM $asserted only with exactly $count starting pairs", async ({ release, count, asserted }) => {
    const { h, run, database, hire, execution, clock } = await parkedHire(asserted);
    const { runId, traceId } = run.envelope;
    const { parked, paused } = await pauseCheck({ database, execution, clock, run }, count, release, { stepped: true, choice: "recheck-write" });
    const ports = database.authority;
    const rows = ports.runStateFacts.list(runId);
    assert.equal(rows.at(-2 * count - 1)?.fact.kind, "claimed");
    assert.equal(queuedCheckControl(ports, paused, hire), "resume");
    assert.equal(queuedCheckControl(ports, { ...paused, envelope: { ...paused.envelope, stepOmissions: [] } }, hire), "held");
    const damagePorts: AuthorityRepositories = { ...ports, runStateFacts: { ...ports.runStateFacts, list: id => id === runId ? rows : ports.runStateFacts.list(id) } };
    for (const damage of prefixDamage(runId, traceId, paused.claimGeneration, count)) {
      assert.equal(queuedCheckControl({ ...ports, ...damage(damagePorts) }, paused, hire), "held");
    }
    recoverInterruptedCheck({ database, clock, profile: h.profile }, parked, hire, release === "pause" ? "cold" : "held");
    assert.deepEqual(h.hire.events.filter(event => event === "commit:hire"), ["commit:hire"]);
    assert.deepEqual(h.repository.runOperations(runId), []);
  },
);

it.each([["pause", "approved-record"], ["loss", "approved-record"], ["pause", "map-contact"], ["loss", "map-contact"]] as const)(
  "requires the last fresh read to end the Not saved claim on %s after %s", async (release, node) => {
    const { f, paused } = await pausedAfterPair(release, node, "resolve-write-absent", true);
    const { runId, traceId } = paused.envelope;
    const ports = f.database.authority;
    const execution = `${traceId}/${node}#${paused.claimGeneration}.1`;
    const last = ports.runStateFacts.list(runId).at(-1)?.fact;
    assert.ok(last?.kind === "step-finished" && last.execution === execution && last.outcome === "done");
    assert.equal(queuedCheckControl(ports, paused, descriptor), "resume");
    for (const reason of ["condition-false", "operator-asserted"] as const) {
      for (const after of [true, false]) {
        const damage = changePair(runId, execution, insertSkip(`${traceId}/unplanned#${paused.claimGeneration}.1`, reason, after));
        assert.equal(queuedCheckControl({ ...ports, ...damage(ports) }, paused, descriptor), "held");
      }
    }
    assert.equal(f.persistence.submissions.length, 0);
    assert.equal(f.filing.imports(), 0);
  },
);

const hireStages = ["crm-source", "hire-plan", "ucpath-source", "hire-subject", "write-plan"];
const hireBoundaries = hireStages.flatMap(stage => ["reference-fields", "reference-field-review"].flatMap(kind =>
  (["pause", "loss"] as const).map(release => ({ stage, target: `${kind}-${stage}`, release }))));
const hireWalks = hireBoundaries.flatMap(row => [false, true].map(asserted => ({ ...row, asserted })));
for (const release of ["pause", "loss"] as const) hireWalks.push({ stage: "crm-source", target: "crm-source", release, asserted: true });

it.each(hireWalks)("restores hire Check on $release after $target with asserted CRM $asserted only in order", async ({ stage, target, release, asserted }) => {
  const f = await parkedHire(asserted);
  const { h, run, database, hire, clock } = f;
  const { runId, traceId } = run.envelope;
  const entered = stage === "write-plan" ? "i9-lookup-child" : asserted ? "crm-source" : undefined;
  const { parked, paused, enteredAt } = await pauseCheck(f, { target, entered }, release, { stepped: true, choice: "recheck-write" });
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
  recoverInterruptedCheck({ database, clock, profile: h.profile }, parked, hire, release === "pause" ? "cold" : "held");
  assert.deepEqual(h.hire.events.filter(event => event === "commit:hire"), ["commit:hire"]);
  assert.deepEqual(h.repository.runOperations(runId), []);
});

const resumedHire = ["roster-choice", "crm-source", "reference-fields-crm-source"].flatMap(target =>
  (["pause", "loss"] as const).flatMap(release => (target === "reference-fields-crm-source" ? [true, false] : [true]).map(asserted => ({ target, release, asserted }))));
it.each(resumedHire)("checks the resumed roster skip on $release at $target with asserted CRM $asserted", async ({ target, release, asserted }) => {
  const f = await parkedHire(asserted);
  const { database, clock, h, hire } = f;
  const entered = asserted && target !== "roster-choice" ? "crm-source" : undefined;
  const { parked, paused } = await pauseCheck(f, { target, entered }, release, { stepped: true, choice: "recheck-write", resume: hire });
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
