import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { lifecycleCommandId } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { IsoInstantSchema, NodeIdSchema, PositiveIntSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { contactSaveMember, createEmergencyContactSaveWorld } from "../../../support/helpers/backend/emergency-contact-save-world.js";
import { answerParkedSave } from "../../../support/helpers/backend/parked-save-answer.js";
import { changePair, extraSkips, insertSkip, prefixDamage, prerequisites, releases, walkCheck, type Damage, type InterruptedCheck, type Row } from "../../../support/helpers/backend/held-check-boundaries.js";
import { loseCheckAtEntry } from "../../../support/helpers/backend/held-check-renewal.js";
import { recoverInterruptedCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
import { refuseDamagedHistory } from "../../../support/helpers/backend/held-check-replays.js";

const world = createEmergencyContactSaveWorld();
const descriptor = contactSaveMember.descriptor;

afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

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
  const f = await parkedContact("Saved");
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
  const claimVersions = vi.fn(database.authority.lifecycleJournal.claimVersions);
  const list = vi.fn(database.authority.runStateFacts.list);
  const page = vi.fn(database.authority.timelineEvents.page);
  const counted = { ...database.authority,
    get assistantHistory(): never { return assert.fail("Check read assistant history"); },
    get assistantProposals(): never { return assert.fail("Check read assistant proposals"); },
    lifecycleJournal: { ...database.authority.lifecycleJournal, claimVersions },
    runStateFacts: { ...database.authority.runStateFacts, list },
    timelineEvents: { ...database.authority.timelineEvents, page } };
  assert.equal(queuedCheckControl(counted, paused, descriptor), "resume");
  assert.deepEqual(claimVersions.mock.calls, [[runId]]);
  assert.deepEqual(list.mock.calls, [[runId]]);
  assert.deepEqual(page.mock.calls, [[{ runId, after: 0, limit: 1000 }]]);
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

const choices = ["Saved", "recheck-write", "resolve-write-absent"] as const;
type Member = Awaited<ReturnType<typeof world.memberFixture>>;

async function parkedContact(choice: typeof choices[number]) {
  const options: NonNullable<Parameters<typeof world.memberFixture>[0]> = { failure: choice === "Saved" ? "save-after" : "save-before", useRunClock: true,
    stepOmissions: [{ step: "reference-check", facts: { referenceResult: "Confirmed" } }] };
  const f = await world.memberFixture(options);
  delete options.failure;
  return f;
}

it.each(releases.flatMap(release => choices.map(choice => ({ release, choice }))))(
  "restores $choice on $release at each omission and fresh read boundary", async ({ release, choice }) => {
    const f = await parkedContact(choice);
    const boundaries = prerequisites.map(({ nodeId }, index) => ({ target: nodeId, count: index + 1,
      entered: choice === "resolve-write-absent" && index >= 2 ? "map-contact" : undefined }));
    const reads = choice === "resolve-write-absent" ? ["approved-record", "map-contact"].map(target => ({ target, entered: target, count: undefined })) : [];
    const ordered = [...boundaries.slice(0, 2), ...reads, ...boundaries.slice(2)];
    await walkCheck(f, { release, choice, stepped: choice !== "Saved" }, ordered, ({ count, target }, result) => {
      if (count === undefined) {
        checkLastRead(f, result, target);
        return;
      }
      f.database.withAuthorityReadSnapshot(() => checkContact(f, result, count, choice));
      recoverInterruptedCheck({ ...f, profile: f.authority }, result.parked, descriptor, release === "pause" ? "cold" : "held");
      assert.equal(f.persistence.submissions.length, choice === "Saved" ? 1 : 0);
      assert.deepEqual(f.children(), []);
      assert.equal(f.filing.imports(), 0);
    });
  });

function checkContact(f: Member, { paused, originalVersion }: InterruptedCheck, count: number, choice: typeof choices[number]) {
  const absent = choice === "resolve-write-absent";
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
}

it("holds Saved with split, early and late in-window omission evidence", async () => {
  const f = await parkedContact("Saved");
  await walkCheck(f, { release: "pause", choice: "Saved", stepped: true }, [{ target: "reference-fields-map-contact" }], (_, { paused }) => {
    for (const damage of ["split", "before replay", "after replay"]) checkWindow(f, paused, damage);
  });
});

function checkWindow(f: Member, paused: InterruptedCheck["paused"], damage: string) {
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
}

function checkLastRead(f: Member, { paused }: InterruptedCheck, node: string) {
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
}
