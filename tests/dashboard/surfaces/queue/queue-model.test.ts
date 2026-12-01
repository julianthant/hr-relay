import { queueParentFixture } from "../../../support/helpers/dashboard/queue-parent-fixture.js";
import { isQueueMember, isQueueTopLevel } from "../../../../src/models/dashboard/queue-parent.js";
import { createAwaitingQueueFixtures } from "../../../support/helpers/dashboard/awaiting-queue-fixtures.js";
import assert_m0 from 'node:assert/strict';
import { describe as describe_m0,it as it_m0 } from 'vitest';
import { queueDisplayGroups as queueDisplayGroups_m0,visibleQueueKeys as visibleQueueKeys_m0 } from "../../../../src/dashboard/surfaces/queue/queue-model.js";
import { FIXTURE_DAY_WIRE as FIXTURE_DAY_WIRE_m0 } from "../../../support/helpers/dashboard/mock-world/fixture-queue.js";

import assert_m1 from "node:assert/strict";
import { describe as describe_m1,it as it_m1 } from "vitest";
import {
queueGateAge as queueGateAge_m1,
queueRowAccessibleName as queueRowAccessibleName_m1
} from "../../../../src/dashboard/surfaces/queue/queue-model.js";


import assert_m2 from "node:assert/strict";
import { describe as describe_m2,it as it_m2 } from "vitest";
import { attentionQueueKeys as attentionQueueKeys_m2, queueRenameDraft as queueRenameDraft_m2 } from "../../../../src/dashboard/surfaces/queue/queue-model.js";
import { QueueSurfaceWireSchema as QueueSurfaceWireSchema_m2 } from "../../../../src/models/dashboard/projection.js";

import assert_m3 from "node:assert/strict";
import { describe as describe_m3,it as it_m3 } from "vitest";
import {
checkedByYouCount as checkedByYouCount_m3,
toggleCheckedByYou as toggleCheckedByYou_m3,
type QueueSurfaceWire as MemberSurfaceWire_m3
} from "../../../../src/dashboard/surfaces/queue/queue-model.js";
import { FIXTURE_DAY_WIRE as FIXTURE_DAY_WIRE_m3 } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";

import assert_m4 from "node:assert/strict";
import { describe as describe_m4,it as it_m4 } from "vitest";
import {
attentionQueueKeys as attentionQueueKeys_m4,
bandOf as bandOf_m4,
filterQueueSurfaces as filterQueueSurfaces_m4,
groupQueueAttempts as groupQueueAttempts_m4,
lookupBatchId as lookupBatchId_m4,
queueMemberPresentation as queueMemberPresentation_m4,
sortQueueBand as sortQueueBand_m4,
visibleQueueKeys as visibleQueueKeys_m4
} from "../../../../src/dashboard/surfaces/queue/queue-model.js";
import { QueueSurfaceWireSchema as QueueSurfaceWireSchema_m4 } from "../../../../src/models/dashboard/projection.js";

import assert_m5 from "node:assert/strict";
import { describe as describe_m5,it as it_m5 } from "vitest";
import {
rowInfoFacts as rowInfoFacts_m5,
type OperationSurfaceWire as OperationSurfaceWire_m5,
type QueueSurfaceWire as QueueSurfaceWire_m5
} from "../../../../src/dashboard/surfaces/queue/queue-model.js";
import { QueueSurfaceWireSchema as QueueSurfaceWireSchema_m5 } from "../../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY_WIRE as FIXTURE_DAY_WIRE_m5 } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";


{


describe_m0('Relay presentation models', () => {
  it_m0('orders a drawn Attention band by the chosen order alone, whatever the statuses in it', () => {
    const [base] = FIXTURE_DAY_WIRE_m0.queueSurfaces;
    const waiting = { ...base, status: 'awaiting-approval' as const, startedAt: '2026-08-03T10:00:00Z' } as typeof base;
    const failed = { ...base, status: 'failed' as const, startedAt: '2026-08-03T12:00:00Z' } as typeof base;
    const band = (order: 'newest' | 'oldest') => queueDisplayGroups_m0([waiting, failed], 'attention', '2026-08-03T18:00:00Z', order)[0].rows.map(row => row.status);
    assert_m0.deepEqual(band('newest'), ['failed', 'awaiting-approval']);
    assert_m0.deepEqual(band('oldest'), ['awaiting-approval', 'failed']);
  });
  it_m0('groups only Attention mode and shares flat sorting with keyboard navigation', () => {
    const rows = FIXTURE_DAY_WIRE_m0.queueSurfaces.filter(row => isQueueTopLevel(row));
    assert_m0.equal(queueDisplayGroups_m0(rows, 'attention', '2026-08-03T18:00:00Z').length, 4);
    for (const sort of ['newest', 'oldest', 'longest'] as const) {
      const groups = queueDisplayGroups_m0(rows, sort, '2026-08-03T18:00:00Z');
      assert_m0.equal(groups.length, 1); assert_m0.equal(groups[0].key, null);
      const ordered = groups[0].rows;
      const durations = ordered.map(row => Date.parse(row.endedAt.state === 'present' ? row.endedAt.value : '2026-08-03T18:00:00Z') - Date.parse(row.startedAt));
      if (sort === 'longest') assert_m0.deepEqual(durations, [...durations].sort((a,b) => b-a));
      else { const dates = ordered.map(row => Date.parse(row.startedAt)); assert_m0.deepEqual(dates, [...dates].sort((a,b) => sort === 'oldest' ? a-b : b-a)); }
      assert_m0.deepEqual(visibleQueueKeys_m0(rows, sort, '2026-08-03T18:00:00Z'), ordered.map(row => String(row.runId)));
    }
  });
});
}

{


const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const NOW = "2026-08-14T17:00:00.000Z";
const RUN_ID = "11111111-1111-4111-8111-111111111111";

const { surface } = createAwaitingQueueFixtures(RUN_ID, HASH_A, HASH_B, NOW);

describe_m1("queueGateAge", () => {
  it_m1("measures the SERVED gate instant against the panel's calibrated now", () => {
    const row = surface({
      gateOpenedAt: { state: "present", value: "2026-08-14T16:42:00.000Z" },
    });
    assert_m1.equal(queueGateAge_m1(row, NOW), "18m 00s");
  });

  it_m1("answers nothing for a row the server dated no gate on", () => {
    // The negative arm is the load-bearing one: an absent gate must speak no
    // age at all, never a `0s` nobody measured.
    assert_m1.equal(queueGateAge_m1(surface({ status: "running" }), NOW), undefined);
  });
});

describe_m1("the row's accessible name carries the age", () => {
  // Check the age suffix independently of the status wording.
  it_m1("reads `{title} — {status} · {age}` (DemoQueue.tsx:818)", () => {
    const row = surface({
      gateOpenedAt: { state: "present", value: "2026-08-14T16:42:00.000Z" },
    });
    assert_m1.equal(queueRowAccessibleName_m1(row, NOW), "Jordan Reyes — review · 18m 00s");
  });

  it_m1("leaves an ungated row's name exactly as it was", () => {
    const row = surface({ status: "running" });
    assert_m1.equal(queueRowAccessibleName_m1(row, NOW), "Jordan Reyes — running");
  });
  it_m1("announces the recorded pause and its request instead of the underlying worker status", () => {
    for (const [state, label] of [["paused", "paused"], ["pause-pending", "pausing"]] as const) {
      const row = surface({ status: "running", pauseControl: { state, expectedVersion: 1 } });
      assert_m1.equal(queueRowAccessibleName_m1(row, NOW), `Jordan Reyes — ${label}`);
    }
  });
});
}

{


const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const NOW = "2026-08-14T17:00:00.000Z";

const runId = (n: number): string =>
  `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

function surface(input: Record<string, unknown>) {
  return QueueSurfaceWireSchema_m2.parse({
    itemId: input.runId ?? runId(9),
    workflowId: "person-lookup",
    traceId: "pl-120000-1111",
    attempt: 1,
    parent: null,
    actorId: "local-operator",
    appVersion: { state: "present", value: "1.0.0" },
    descriptorVersion: 1,
    descriptorHash: HASH_A,
    configFingerprint: HASH_B,
    resolvedInstances: [],
    dryRun: false,
  priority: "interactive",
  runNumber: { state: "present", value: 1 },
  session: { state: "absent", reason: "This fixture has no run session." },
  linkedRuns: [],
  facts: { state: "absent", reason: "run is running and has not produced a terminal result" },
    startedAt: NOW,
    updatedAt: NOW,
    endedAt: { state: "absent", reason: "run has not ended" },
    operatorWait: { state: "absent" },
    gateOpenedAt: { state: "absent", reason: "no gate has opened on this run" },
    displayName: { state: "absent", reason: "the operator has not renamed this run" },
    title: "A run",
    subtitle: { state: "absent", reason: "no second identifier" },
    liveMessage: { state: "absent", reason: "no message" },
    warnings: { state: "absent", reason: "no warning set has been derived" },
    pipeline: [],
    panelKind: "run",
    availableSections: ["logs"],
    actions: [],
    rowRevision: 1,
    surfaceKind: "single",
    ...input,
  });
}

describe_m2("attentionQueueKeys — the band and the key cannot disagree", () => {
  it_m2("selects exactly the NEEDS YOU band's rows, in the drawn order", () => {
    const rows = [
      surface({ runId: runId(1), status: "running" }),
      surface({ runId: runId(2), status: "awaiting-approval" }),
      surface({
        runId: runId(3),
        status: "done",
        endedAt: { state: "present", value: NOW },
      }),
      surface({ runId: runId(4), status: "blocked" }),
      surface({ runId: runId(5), status: "failed", endedAt: { state: "present", value: NOW } }),
    ];
    // Failed sits in Needs you with waiting and parked; equal start times keep the served order.
    assert_m2.deepEqual(attentionQueueKeys_m2(rows, "attention", NOW), [runId(2), runId(4), runId(5)]);
  });

  it_m2("sends a changed name, clears with an empty draft, and skips an unchanged title", () => {
    const named = surface({ runId: runId(1), status: "running", displayName: { state: "present", value: "April contacts" } });
    const unnamed = surface({ runId: runId(2), status: "running", title: "Jordan" });
    assert_m2.equal(queueRenameDraft_m2(named, "  May roster  "), "May roster");
    assert_m2.equal(queueRenameDraft_m2(named, "April contacts"), undefined);
    assert_m2.equal(queueRenameDraft_m2(named, "   "), "");
    assert_m2.equal(queueRenameDraft_m2(unnamed, "Jordan"), undefined);
    assert_m2.equal(queueRenameDraft_m2(unnamed, ""), undefined);
    assert_m2.equal(queueRenameDraft_m2(unnamed, "April contacts"), "April contacts");
  });
});
}

{


const members = FIXTURE_DAY_WIRE_m3.queueSurfaces.filter(
  (surface): surface is MemberSurfaceWire_m3 => isQueueMember(surface),
);

describe_m3("checked by you — local triage only", () => {
  it_m3("toggles an immutable local set and counts only members in the displayed group", () => {
    const first = String(members[0]?.runId);
    const foreign = "1a000000-0000-4000-8000-000000000099";
    const empty = new Set<string>();
    const checked = toggleCheckedByYou_m3(toggleCheckedByYou_m3(empty, first), foreign);

    assert_m3.equal(empty.size, 0, "a local update never mutates a prior render's state");
    assert_m3.equal(checkedByYouCount_m3(members, checked), 1, "a foreign id cannot inflate this group's tally");
    assert_m3.equal(toggleCheckedByYou_m3(checked, first).has(first), false, "the same control unchecks the member");
  });

  it_m3("starts empty on a fresh client load instead of restoring authority-like state", () => {
    const reloadedClientState = new Set<string>();
    assert_m3.equal(checkedByYouCount_m3(members, reloadedClientState), 0);
  });
});
}

{


const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const NOW = "2026-08-14T17:00:00.000Z";

const runId = (n: number): string => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

function surface(input: Record<string, unknown>) {
  return QueueSurfaceWireSchema_m4.parse({
    itemId: input.itemId ?? input.runId ?? runId(9),
    workflowId: "person-lookup",
    traceId: "pl-120000-1111",
    attempt: 1,
    parent: null,
    actorId: "local-operator",
    appVersion: { state: "present", value: "1.0.0" },
    descriptorVersion: 1,
    descriptorHash: HASH_A,
    configFingerprint: HASH_B,
    resolvedInstances: [],
    dryRun: false,
    priority: "interactive",
    runNumber: { state: "present", value: 1 },
    session: { state: "absent", reason: "This fixture has no run session." },

    linkedRuns: [],
    facts: { state: "absent", reason: "run is running and has not produced a terminal result" },
    startedAt: NOW,
    updatedAt: NOW,
    endedAt: { state: "absent", reason: "run has not ended" },
    operatorWait: { state: "absent" },
    gateOpenedAt: { state: "absent", reason: "no gate has opened on this run" },
    displayName: { state: "absent", reason: "the operator has not renamed this run" },
    title: "A run",
    subtitle: { state: "absent", reason: "no second identifier" },
    liveMessage: { state: "absent", reason: "no message" },
    warnings: { state: "absent", reason: "no warning set has been derived" },
    pipeline: [],
    panelKind: "run",
    availableSections: ["logs"],
    actions: [],
    rowRevision: 1,
    surfaceKind: "single",
    ...input,
  });
}

/** a settled row needs its terminal instant, and the schema enforces that */
function settled(input: Record<string, unknown>) {
  return surface({ endedAt: { state: "present", value: NOW }, ...input });
}

describe_m4("sortQueueBand", () => {
  it_m4("orders by start time alone, never by status", () => {
    const older = surface({ runId: runId(1), status: "running", startedAt: "2026-08-14T09:00:00.000Z" });
    const newer = surface({ runId: runId(2), status: "awaiting-approval", startedAt: "2026-08-14T16:00:00.000Z" });
    assert_m4.deepEqual(
      sortQueueBand_m4([newer, older], "oldest", NOW).map((row) => String(row.runId)),
      [String(older.runId), String(newer.runId)],
    );
  });
});

describe_m4("member ordering", () => {

  it_m4("ranks doneWarnings with parked, and sinks cancelled below a clean done", () => {
    const members = [
      surface({ runId: runId(1), surfaceKind: "single", status: "done", endedAt: { state: "present", value: NOW }, parent: queueParentFixture(runId(9)) }),
      surface({ runId: runId(2), surfaceKind: "single", status: "cancelled", endedAt: { state: "present", value: NOW }, parent: queueParentFixture(runId(9)) }),
      surface({ runId: runId(3), surfaceKind: "single", status: "queued", parent: queueParentFixture(runId(9)) }),
      surface({ runId: runId(4), surfaceKind: "single", status: "partial", endedAt: { state: "present", value: NOW }, parent: queueParentFixture(runId(9)) }),
      surface({ runId: runId(5), surfaceKind: "single", status: "failed", endedAt: { state: "present", value: NOW }, parent: queueParentFixture(runId(9)) }),
    ];
    const operation = surface({
      runId: runId(9),
      surfaceKind: "operation",
      status: "running",
      memberRunIds: members.map((member) => String(member.runId)),
      memberRollup: { total: 5, terminal: 4, failed: 1 },
      memberPreview: { state: "absent", reason: "this fixture names no member subjects" },
    });
    assert_m4.deepEqual(
      visibleQueueKeys_m4([operation, ...members], "attention", NOW),
      [runId(9), runId(5), runId(4), runId(3), runId(2), runId(1)],
    );
  });

  // Equal-status members retain served order; fixture ids are not a real ordering key.
  it_m4("keeps the projection's own order inside one rank", () => {
    const members = [3, 4, 5].map((n) =>
      surface({
        runId: runId(n),
        surfaceKind: "single",
        status: "failed",
        endedAt: { state: "present", value: NOW },
        parent: queueParentFixture(runId(9)),
      }),
    );
    const operation = surface({
      runId: runId(9),
      surfaceKind: "operation",
      status: "running",
      memberRunIds: members.map((member) => String(member.runId)),
      memberRollup: { total: 3, terminal: 3, failed: 3 },
      memberPreview: { state: "absent", reason: "this fixture names no member subjects" },
    });
    assert_m4.deepEqual(visibleQueueKeys_m4([operation, ...members], "attention", NOW), [
      runId(9),
      runId(3),
      runId(4),
      runId(5),
    ]);
  });
});

describe_m4("logical item attempt grouping", () => {
  it_m4("uses the member's served lookup outcome words", () => {
    const member = settled({ runId: runId(1), status: "done", outcome: { label: "Active", tone: "success" } });
    const item = groupQueueAttempts_m4([member])[0]; assert_m4.ok(item);
    const line = queueMemberPresentation_m4({ kind: "run", key: item.key, item });
    assert_m4.equal(line.statusLabel, "Active");
    assert_m4.equal(line.statusAccessibleLabel, "Active");
    assert_m4.equal(line.native?.surface, member);
  });
  it_m4("keeps selected-day attempts under one item and scopes identity by workflow", () => {
    const first = settled({ runId: runId(1), itemId: runId(8), attempt: 1, status: "failed" });
    const retry = settled({ runId: runId(2), itemId: runId(8), attempt: 2, status: "done" });
    const otherWorkflow = settled({ runId: runId(3), workflowId: "other-workflow", itemId: runId(8), attempt: 1, status: "done" });

    const groups = groupQueueAttempts_m4([first, otherWorkflow, retry]);
    assert_m4.equal(groups.length, 2);
    assert_m4.deepEqual(groups[0]?.attempts.map((row) => row.attempt), [2, 1]);
    assert_m4.equal(groups[0]?.representative.runId, retry.runId);
    assert_m4.equal(groups[1]?.representative.workflowId, "other-workflow");
    assert_m4.deepEqual(visibleQueueKeys_m4([first, retry]), [first.runId, retry.runId]);
  });

  it_m4("keeps unavailable sessions distinct without exposing batch presentation", () => {
    const run = (id: number, session: number, attempt: number) => settled({ runId: runId(id), itemId: runId(8), attempt,
      workflowId: "retired-workflow", workflowUnavailable: true, status: "done", session: { state: "present",
        sessionId: runId(session), itemScope: "workflow", presentation: { layout: "batch", groupInQueue: true,
          version: 1, startedAt: "2026-08-14T16:00:00.000Z" } } });
    const first = run(1, 9, 1), retry = run(2, 9, 2), separate = run(3, 7, 1);
    assert_m4.deepEqual(groupQueueAttempts_m4([first, retry, separate]).map(group => group.attempts.map(row => row.runId)),
      [[retry.runId, first.runId], [separate.runId]]);
    assert_m4.equal(lookupBatchId_m4(first), undefined);
  });

  it_m4("lays out retired workflows sharing an item ID and attempt as separate rows", () => {
    const retained = (id: number) => settled({ runId: runId(id), itemId: runId(8), attempt: 1,
      workflowId: "unavailable-workflow", workflowUnavailable: true, status: "done" });
    const first = retained(1), second = retained(2);
    assert_m4.deepEqual(groupQueueAttempts_m4([first, second]).map(group => group.attempts.map(row => row.runId)), [[first.runId], [second.runId]]);
    assert_m4.deepEqual(visibleQueueKeys_m4([first, second]).toSorted(), [first.runId, second.runId].toSorted());
  });

  it_m4("numbers the day's runs by start time, including a run in progress", () => {
    const first = settled({ runId: runId(1), itemId: runId(8), attempt: 7, status: "failed", startedAt: "2026-08-14T16:00:00.000Z" });
    const second = settled({ runId: runId(2), itemId: runId(8), attempt: 4, status: "done", startedAt: "2026-08-14T16:10:00.000Z" });
    const running = surface({ runId: runId(3), itemId: runId(8), attempt: 9, startedAt: "2026-08-14T16:20:00.000Z", status: "running" });
    const [group] = groupQueueAttempts_m4([second, running, first]);
    assert_m4.deepEqual([...group.dayNumberByRunId], [[first.runId, 1], [second.runId, 2], [running.runId, 3]]);
    assert_m4.deepEqual(group.attempts.map(row => row.runId), [running.runId, second.runId, first.runId]);
    assert_m4.equal(group.representative.runId, running.runId);
    assert_m4.equal(running.endedAt.state, "absent");
  });

  it_m4("breaks equal start times by ascending runId", () => {
    const first = settled({ runId: runId(1), itemId: runId(8), attempt: 9, status: "failed" });
    const second = settled({ runId: runId(2), itemId: runId(8), attempt: 7, status: "done" });
    const [group] = groupQueueAttempts_m4([second, first]);
    assert_m4.deepEqual([...group.dayNumberByRunId], [[first.runId, 1], [second.runId, 2]]);
  });

  it_m4("refuses a run without a start time", () => {
    const row = settled({ runId: runId(1), itemId: runId(8), status: "done" });
    Reflect.deleteProperty(row, "startedAt");
    assert_m4.throws(() => groupQueueAttempts_m4([row]), /start time/u);
  });

  it_m4("refuses two served run identities for the same workflow item attempt", () => {
    const first = settled({ runId: runId(1), itemId: runId(8), attempt: 1, status: "failed" });
    const duplicate = settled({ runId: runId(2), itemId: runId(8), attempt: 1, status: "done" });
    assert_m4.throws(() => groupQueueAttempts_m4([first, duplicate]), /duplicate attempt/u);
  });

  it_m4("keeps every sibling attempt when one attempt matches the status filter", () => {
    const failed = settled({ runId: runId(1), itemId: runId(8), attempt: 1, status: "failed" });
    const retry = settled({ runId: runId(2), itemId: runId(8), attempt: 2, status: "done" });
    const otherItem = settled({ runId: runId(3), itemId: runId(7), status: "done" });
    const otherWorkflow = settled({ runId: runId(4), workflowId: "other-workflow", itemId: runId(8), status: "done" });

    assert_m4.deepEqual(
      filterQueueSurfaces_m4([failed, retry, otherItem, otherWorkflow], "failed").map((row) => row.runId),
      [failed.runId, retry.runId],
    );
  });

  it_m4("puts failed, review and parked runs under the Needs you filter and no others", () => {
    const rows = (["failed", "awaiting-approval", "blocked", "running", "queued", "done", "cancelled"] as const)
      .map((status, index) => (["failed", "done", "cancelled"].includes(status) ? settled : surface)({ runId: runId(index + 1), status }));
    assert_m4.deepEqual(
      filterQueueSurfaces_m4(rows, "needsYou").map((row) => row.status),
      ["failed", "awaiting-approval", "blocked"],
    );
  });

  it_m4("does not promote historical attention over the selected item's current attempt", () => {
    const failed = settled({ runId: runId(1), itemId: runId(8), attempt: 1, status: "failed" });
    const retry = settled({ runId: runId(2), itemId: runId(8), attempt: 2, status: "done" });
    assert_m4.deepEqual(attentionQueueKeys_m4([failed, retry]), []);
  });
});


it_m4("keeps Cancelling in the active band ahead of queued and completed work", () => {
  const cancelling = surface({ runId: runId(1), status: "cancelling" });
  assert_m4.equal(bandOf_m4("cancelling"), "active");
  assert_m4.deepEqual(queueDisplayGroups_m0([
    settled({ runId: runId(2), status: "done" }),
    surface({ runId: runId(3), status: "queued" }), cancelling,
  ], "attention", NOW).flatMap(group => group.rows).map(({ status }) => status), ["cancelling", "queued", "done"]);
});
}

{


const [base] = FIXTURE_DAY_WIRE_m5.queueSurfaces;
if (base === undefined) throw new Error("the mock day fixture must serve at least one queue surface");

const LONG_VALUE = "re-read 1 — operator requested fresh 4568 rehearsal after resume freshness refusal";


const surfaceOf = (raw: unknown): QueueSurfaceWire_m5 => QueueSurfaceWireSchema_m5.parse(raw);

const REASONS = {
  subtitle: "the run resolved no subject",
  liveMessage: "run has not started",
  runNumber: "this run predates run numbering",
  facts: "run is queued and has not produced a terminal result",
  memberPreview: "this group has fanned out to no members yet",
} as const;

/** Every field the fold reads, PRESENT — so a single absent arm is the only thing that can fire. */
const PRESENT_FIELDS = {
  subtitle: { state: "present", value: "person lookup" },
  liveMessage: { state: "present", value: "Cross-verifying against CRM" },
  runNumber: { state: "present", value: 7 },
  facts: { state: "present", value: [{ label: "Match", value: "EID 10873698" }] },
} as const;

const ABSENT_FIELDS = {
  subtitle: { state: "absent", reason: REASONS.subtitle },
  liveMessage: { state: "absent", reason: REASONS.liveMessage },
  runNumber: { state: "absent", reason: REASONS.runNumber },
  facts: { state: "absent", reason: REASONS.facts },
} as const;

const operationBase = FIXTURE_DAY_WIRE_m5.queueSurfaces.find(
  (row): row is OperationSurfaceWire_m5 => row.surfaceKind === "operation",
);
if (operationBase === undefined) throw new Error("the mock day fixture must serve at least one operation surface");

const SINGLE_PRESENT = { ...base, ...PRESENT_FIELDS };
const OPERATION_PRESENT = {
  ...operationBase,
  ...PRESENT_FIELDS,
  memberPreview: { state: "present", value: "EID 10873698 +2 more" },
};
const singleSurface = surfaceOf(SINGLE_PRESENT);
const operationSurface = surfaceOf(OPERATION_PRESENT);

/** The present subtitle's entry, which LEADS every list the fold returns. */
const SUBTITLE_ENTRY = { label: "Subtitle", state: "present", text: "person lookup" } as const;


const RUN_NUMBER_ENTRY = { label: "Run number", state: "present", text: "#7 of this workflow" } as const;

describe_m5("the ⓘ carries the subtitle, and carries it whole", () => {
  it_m5("carries a present subtitle's FULL value — the row shows it nowhere else", () => {
    const entries = rowInfoFacts_m5(surfaceOf({
      ...SINGLE_PRESENT,
      subtitle: { state: "present", value: LONG_VALUE },
    }));
    const subtitle = entries.find((entry) => entry.label === "Subtitle");
    assert_m5.equal(subtitle?.state, "present");
    assert_m5.equal(
      subtitle?.text,
      LONG_VALUE,
      "the footer no longer draws the subtitle at all, so a clipped copy here would be the only copy",
    );
    assert_m5.equal(entries[0]?.label, "Subtitle", "it leads: the popover reads top-down the way the row does");
  });

  it_m5("drops a subtitle that only repeats the row's title", () => {

    const entries = rowInfoFacts_m5(surfaceOf({
      ...SINGLE_PRESENT,
      title: "EID 10873698",
      displayName: { state: "absent", reason: "the operator has not renamed this run" },
      subtitle: { state: "present", value: "EID 10873698" },
    }));
    assert_m5.equal(
      entries.some((entry) => entry.label === "Subtitle"),
      false,
      "a subtitle equal to the title is the same string twice, not a second fact",
    );
  });
});


describe_m5("the ⓘ excludes the run's extracted values", () => {
  it_m5("lists no outcome fact, however many the receipt produced", () => {
    const entries = rowInfoFacts_m5(surfaceOf({
      ...SINGLE_PRESENT,
      facts: { state: "present", value: [{ label: "Match", value: "one" }, { label: "Filed", value: "two" }] },
    }));
    assert_m5.deepEqual(
      entries,
      [SUBTITLE_ENTRY, RUN_NUMBER_ENTRY],
      "the receipt's output belongs to the row's chips; repeating it here made the ⓘ a second row",
    );
  });

  it_m5("does not explain an outcome's ABSENCE either", () => {
    // Served absence reasons explain missing frozen data; composition metadata stays out of queue facts.
    const entries = rowInfoFacts_m5(surfaceOf({ ...SINGLE_PRESENT, facts: ABSENT_FIELDS.facts }));
    assert_m5.deepEqual(
      entries,
      [SUBTITLE_ENTRY, RUN_NUMBER_ENTRY],
      "no `Outcome` entry in either state",
    );
  });
});


describe_m5("the ⓘ's absence arms", () => {
  it_m5("reports NOTHING absent when the server served every field", () => {
    assert_m5.deepEqual(rowInfoFacts_m5(singleSurface), [SUBTITLE_ENTRY, RUN_NUMBER_ENTRY]);
    assert_m5.deepEqual(rowInfoFacts_m5(operationSurface), [SUBTITLE_ENTRY, RUN_NUMBER_ENTRY]);
  });

  it_m5("reports the subtitle's own absence, and only it", () => {
    assert_m5.deepEqual(rowInfoFacts_m5(surfaceOf({ ...SINGLE_PRESENT, subtitle: ABSENT_FIELDS.subtitle })), [
      { label: "Subtitle", state: "absent", text: REASONS.subtitle },
      RUN_NUMBER_ENTRY,
    ]);
  });

  it_m5("reports the live message's own absence, and only it", () => {
    assert_m5.deepEqual(rowInfoFacts_m5(surfaceOf({ ...SINGLE_PRESENT, liveMessage: ABSENT_FIELDS.liveMessage })), [
      SUBTITLE_ENTRY,
      { label: "Live message", state: "absent", text: REASONS.liveMessage },
      RUN_NUMBER_ENTRY,
    ]);
  });

  it_m5("reports the run number's own absence, and only it", () => {
    assert_m5.deepEqual(rowInfoFacts_m5(surfaceOf({ ...SINGLE_PRESENT, runNumber: ABSENT_FIELDS.runNumber })), [
      SUBTITLE_ENTRY,
      { label: "Run number", state: "absent", text: REASONS.runNumber },
    ]);
  });

  it_m5("reports a GROUP's missing member preview, and only for a group", () => {
    assert_m5.deepEqual(
      rowInfoFacts_m5(surfaceOf({ ...OPERATION_PRESENT, memberPreview: { state: "absent", reason: REASONS.memberPreview } })),
      [SUBTITLE_ENTRY, RUN_NUMBER_ENTRY, { label: "Members", state: "absent", text: REASONS.memberPreview }],
    );
    assert_m5.deepEqual(
      rowInfoFacts_m5(operationSurface),
      [SUBTITLE_ENTRY, RUN_NUMBER_ENTRY],
      "a group that HAS a preview has no absence to report",
    );
  });

  it_m5("never asks a non-group for a member preview it does not carry", () => {

    assert_m5.deepEqual(rowInfoFacts_m5(surfaceOf({ ...SINGLE_PRESENT, ...ABSENT_FIELDS })), [
      { label: "Subtitle", state: "absent", text: REASONS.subtitle },
      { label: "Live message", state: "absent", text: REASONS.liveMessage },
      { label: "Run number", state: "absent", text: REASONS.runNumber },
    ]);
  });

  it_m5("lists every absence in the order the popover draws them", () => {
    assert_m5.deepEqual(
      rowInfoFacts_m5(surfaceOf({
        ...OPERATION_PRESENT,
        ...ABSENT_FIELDS,
        memberPreview: { state: "absent", reason: REASONS.memberPreview },
      })),
      [
        { label: "Subtitle", state: "absent", text: REASONS.subtitle },
        { label: "Live message", state: "absent", text: REASONS.liveMessage },
        { label: "Run number", state: "absent", text: REASONS.runNumber },
        { label: "Members", state: "absent", text: REASONS.memberPreview },
      ],
      "one deepEqual over the whole list: deleting any arm, or moving one, is red here",
    );
  });
});
}
