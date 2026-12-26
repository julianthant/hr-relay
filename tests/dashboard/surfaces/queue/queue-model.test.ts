import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { bandOf, rowBand, sortQueueBand, statusGroups, type QueueSortKey, type QueueSortRow } from "../../../../src/dashboard/surfaces/queue/queue-bands-model.js";
import { queueBands } from "../../../../src/dashboard/surfaces/queue/queue-lines-model.js";
import { filterQueueSurfaces } from "../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { checkedByYouCount, groupQueueAttempts, lookupBatchId, toggleCheckedByYou } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { attentionQueueKeys, visibleQueueKeys } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import { queueMemberPresentation } from "../../../../src/dashboard/surfaces/queue/queue-members-model.js";
import { queueGateAge, queueRenameDraft, queueRowAccessibleName, type QueueSurfaceWire } from "../../../../src/dashboard/surfaces/queue/queue-model.js";
import { isQueueMember, isQueueTopLevel } from "../../../../src/models/dashboard/queue-parent.js";
import { createAwaitingQueueFixtures } from "../../../support/helpers/dashboard/awaiting-queue-fixtures.js";
import { FIXTURE_DAY_WIRE as MEMBER_DAY_WIRE } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { FIXTURE_DAY_WIRE } from "../../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { queueParentFixture } from "../../../support/helpers/dashboard/queue-parent-fixture.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const NOW = "2026-08-14T17:00:00.000Z";
const RUN_ID = "11111111-1111-4111-8111-111111111111";
const runId = (n: number): string => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const { surface: awaitingSurface } = createAwaitingQueueFixtures(RUN_ID, HASH_A, HASH_B, NOW);

function surface(input: { runId: string; status: string } & Record<string, unknown>) {
  return awaitingSurface({ itemId: input.runId, title: "A run", ...input });
}

function settled(input: Parameters<typeof surface>[0]) {
  return surface({ endedAt: { state: "present", value: NOW }, ...input });
}

function byStatus<Row extends QueueSortRow>(rows: readonly Row[], sort: QueueSortKey, nowIso: string, order: 'newest' | 'oldest' = 'newest') {
  return statusGroups(rows, { sort, order, nowIso }, row => rowBand(row));
}

it("places each card once across all six status headings", () => {
  const rows = FIXTURE_DAY_WIRE.queueSurfaces;
  const placed: QueueSurfaceWire[] = [];
  statusGroups(rows, { sort: "attention", order: "newest", nowIso: NOW }, row => {
    placed.push(row);
    return rowBand(row);
  });
  assert.deepEqual(placed, rows);
});

describe('Relay presentation models', () => {
  it('orders a drawn Attention band by the chosen order alone, whatever the statuses in it', () => {
    const [base] = FIXTURE_DAY_WIRE.queueSurfaces;
    const waiting = { ...base, status: 'awaiting-approval' as const, startedAt: '2026-08-03T10:00:00Z' } as typeof base;
    const parked = { ...base, status: 'blocked' as const, startedAt: '2026-08-03T12:00:00Z' } as typeof base;
    const band = (order: 'newest' | 'oldest') => byStatus([waiting, parked], 'attention', '2026-08-03T18:00:00Z', order)[0].rows.map(row => row.status);
    assert.deepEqual(band('newest'), ['blocked', 'awaiting-approval']);
    assert.deepEqual(band('oldest'), ['awaiting-approval', 'blocked']);
  });
  it('sorts inside every status group and shares the order with keyboard navigation', () => {
    const rows = FIXTURE_DAY_WIRE.queueSurfaces.filter(row => isQueueTopLevel(row));
    for (const sort of ['newest', 'oldest', 'longest'] as const) {
      const groups = queueBands(rows, new Map(), { sort, nowIso: '2026-08-03T18:00:00Z' });
      assert.deepEqual(groups.map(entry => entry.key), ['active', 'queued', 'attention', 'failed', 'finished', 'cancelled']);
      for (const { rows: ordered } of groups) {
        const durations = ordered.map(row => Date.parse(row.endedAt.state === 'present' ? row.endedAt.value : '2026-08-03T18:00:00Z') - Date.parse(row.startedAt));
        const dates = ordered.map(row => Date.parse(row.startedAt));
        if (sort === 'longest') assert.deepEqual(durations, durations.toSorted((a, b) => b - a));
        else assert.deepEqual(dates, dates.toSorted((a, b) => sort === 'oldest' ? a - b : b - a));
      }
      assert.deepEqual(visibleQueueKeys(rows, sort, '2026-08-03T18:00:00Z'), groups.flatMap(entry => entry.rows.map(row => "kind" in row ? row.key : String(row.runId))));
    }
  });
});

describe("queueGateAge", () => {
  it("measures the SERVED gate instant against the panel's calibrated now", () => {
    const row = awaitingSurface({
      gateOpenedAt: { state: "present", value: "2026-08-14T16:42:00.000Z" },
    });
    assert.equal(queueGateAge(row, NOW), "18m 00s");
  });

  it("answers nothing for a row the server dated no gate on", () => {
    assert.equal(queueGateAge(awaitingSurface({ status: "running" }), NOW), undefined);
  });
});

describe("the row's accessible name carries the age", () => {
  it("reads `{title} — {status} · {age}` (DemoQueue.tsx:818)", () => {
    const row = awaitingSurface({
      gateOpenedAt: { state: "present", value: "2026-08-14T16:42:00.000Z" },
    });
    assert.equal(queueRowAccessibleName(row, NOW), "Jordan Reyes — review · 18m 00s");
  });

  it("leaves an ungated row's name exactly as it was", () => {
    const row = awaitingSurface({ status: "running" });
    assert.equal(queueRowAccessibleName(row, NOW), "Jordan Reyes — running");
  });
  it("announces the recorded pause and its request instead of the underlying worker status", () => {
    for (const [state, label] of [["paused", "paused"], ["pause-pending", "pausing"]] as const) {
      const row = awaitingSurface({ status: "running", pauseControl: { state, expectedVersion: 1 } });
      assert.equal(queueRowAccessibleName(row, NOW), `Jordan Reyes — ${label}`);
    }
  });
});

describe("attentionQueueKeys — the band and the key cannot disagree", () => {
  it("selects exactly the NEEDS YOU band's rows, in the drawn order", () => {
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
    assert.deepEqual(attentionQueueKeys(rows, "attention", NOW), [runId(2), runId(4), runId(5)]);
  });

  it("sends a changed name, clears with an empty draft, and skips an unchanged title", () => {
    const named = surface({ runId: runId(1), status: "running", displayName: { state: "present", value: "April contacts" } });
    const unnamed = surface({ runId: runId(2), status: "running", title: "Jordan" });
    assert.equal(queueRenameDraft(named, "  May roster  "), "May roster");
    assert.equal(queueRenameDraft(named, "April contacts"), undefined);
    assert.equal(queueRenameDraft(named, "   "), "");
    assert.equal(queueRenameDraft(unnamed, "Jordan"), undefined);
    assert.equal(queueRenameDraft(unnamed, ""), undefined);
    assert.equal(queueRenameDraft(unnamed, "April contacts"), "April contacts");
  });
});

const members = MEMBER_DAY_WIRE.queueSurfaces.filter(
  (surface): surface is QueueSurfaceWire => isQueueMember(surface),
);

describe("checked by you — local triage only", () => {
  it("toggles an immutable local set and counts only members in the displayed group", () => {
    const first = String(members[0]?.runId);
    const foreign = "1a000000-0000-4000-8000-000000000099";
    const empty = new Set<string>();
    const checked = toggleCheckedByYou(toggleCheckedByYou(empty, first), foreign);

    assert.equal(empty.size, 0, "a local update never mutates a prior render's state");
    assert.equal(checkedByYouCount(members, checked), 1, "a foreign id cannot inflate this group's tally");
    assert.equal(toggleCheckedByYou(checked, first).has(first), false, "the same control unchecks the member");
  });

  it("starts empty on a fresh client load instead of restoring authority-like state", () => {
    const reloadedClientState = new Set<string>();
    assert.equal(checkedByYouCount(members, reloadedClientState), 0);
  });
});

describe("sortQueueBand", () => {
  it("orders by start time alone, never by status", () => {
    const older = surface({ runId: runId(1), status: "running", startedAt: "2026-08-14T09:00:00.000Z" });
    const newer = surface({ runId: runId(2), status: "awaiting-approval", startedAt: "2026-08-14T16:00:00.000Z" });
    assert.deepEqual(
      sortQueueBand([newer, older], "oldest", NOW).map((row) => String(row.runId)),
      [String(older.runId), String(newer.runId)],
    );
  });
});

describe("member ordering", () => {

  it("ranks doneWarnings with parked, and sinks cancelled below a clean done", () => {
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
    assert.deepEqual(
      visibleQueueKeys([operation, ...members], "attention", NOW),
      [runId(9), runId(5), runId(4), runId(3), runId(2), runId(1)],
    );
  });

  it("keeps the projection's own order inside one rank", () => {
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
    assert.deepEqual(visibleQueueKeys([operation, ...members], "attention", NOW), [
      runId(9),
      runId(3),
      runId(4),
      runId(5),
    ]);
  });
});

describe("logical item attempt grouping", () => {
  it("uses the member's served lookup outcome words", () => {
    const member = settled({ runId: runId(1), status: "done", outcome: { label: "Active", tone: "success" } });
    const item = groupQueueAttempts([member])[0]; assert.ok(item);
    const line = queueMemberPresentation({ kind: "run", key: item.key, item });
    assert.equal(line.statusLabel, "Active");
    assert.equal(line.statusAccessibleLabel, "Active");
    assert.equal(line.native?.surface, member);
  });
  it("keeps selected-day attempts under one item and scopes identity by workflow", () => {
    const first = settled({ runId: runId(1), itemId: runId(8), attempt: 1, status: "failed" });
    const retry = settled({ runId: runId(2), itemId: runId(8), attempt: 2, status: "done" });
    const otherWorkflow = settled({ runId: runId(3), workflowId: "other-workflow", itemId: runId(8), attempt: 1, status: "done" });

    const groups = groupQueueAttempts([first, otherWorkflow, retry]);
    assert.equal(groups.length, 2);
    assert.deepEqual(groups[0]?.attempts.map((row) => row.attempt), [2, 1]);
    assert.equal(groups[0]?.representative.runId, retry.runId);
    assert.equal(groups[1]?.representative.workflowId, "other-workflow");
    assert.deepEqual(visibleQueueKeys([first, retry]), [first.runId, retry.runId]);
  });

  it("keeps unavailable sessions distinct without exposing batch presentation", () => {
    const run = (id: number, session: number, attempt: number) => settled({ runId: runId(id), itemId: runId(8), attempt,
      workflowId: "retired-workflow", workflowUnavailable: true, status: "done", session: { state: "present",
        sessionId: runId(session), itemScope: "workflow", presentation: { layout: "batch", groupInQueue: true,
          version: 1, startedAt: "2026-08-14T16:00:00.000Z" } } });
    const first = run(1, 9, 1), retry = run(2, 9, 2), separate = run(3, 7, 1);
    assert.deepEqual(groupQueueAttempts([first, retry, separate]).map(group => group.attempts.map(row => row.runId)),
      [[retry.runId, first.runId], [separate.runId]]);
    assert.equal(lookupBatchId(first), undefined);
  });

  it("lays out retired workflows sharing an item ID and attempt as separate rows", () => {
    const retained = (id: number) => settled({ runId: runId(id), itemId: runId(8), attempt: 1,
      workflowId: "unavailable-workflow", workflowUnavailable: true, status: "done" });
    const first = retained(1), second = retained(2);
    assert.deepEqual(groupQueueAttempts([first, second]).map(group => group.attempts.map(row => row.runId)), [[first.runId], [second.runId]]);
    assert.deepEqual(visibleQueueKeys([first, second]).toSorted(), [first.runId, second.runId].toSorted());
  });

  it("numbers the day's runs by start time, including a run in progress", () => {
    const first = settled({ runId: runId(1), itemId: runId(8), attempt: 7, status: "failed", startedAt: "2026-08-14T16:00:00.000Z" });
    const second = settled({ runId: runId(2), itemId: runId(8), attempt: 4, status: "done", startedAt: "2026-08-14T16:10:00.000Z" });
    const running = surface({ runId: runId(3), itemId: runId(8), attempt: 9, startedAt: "2026-08-14T16:20:00.000Z", status: "running" });
    const [group] = groupQueueAttempts([second, running, first]);
    assert.deepEqual([...group.dayNumberByRunId], [[first.runId, 1], [second.runId, 2], [running.runId, 3]]);
    assert.deepEqual(group.attempts.map(row => row.runId), [running.runId, second.runId, first.runId]);
    assert.equal(group.representative.runId, running.runId);
    assert.equal(running.endedAt.state, "absent");
  });

  it("breaks equal start times by ascending runId", () => {
    const first = settled({ runId: runId(1), itemId: runId(8), attempt: 9, status: "failed" });
    const second = settled({ runId: runId(2), itemId: runId(8), attempt: 7, status: "done" });
    const [group] = groupQueueAttempts([second, first]);
    assert.deepEqual([...group.dayNumberByRunId], [[first.runId, 1], [second.runId, 2]]);
  });

  it("refuses a run without a start time", () => {
    const row = settled({ runId: runId(1), itemId: runId(8), status: "done" });
    Reflect.deleteProperty(row, "startedAt");
    assert.throws(() => groupQueueAttempts([row]), /start time/u);
  });

  it("refuses two served run identities for the same workflow item attempt", () => {
    const first = settled({ runId: runId(1), itemId: runId(8), attempt: 1, status: "failed" });
    const duplicate = settled({ runId: runId(2), itemId: runId(8), attempt: 1, status: "done" });
    assert.throws(() => groupQueueAttempts([first, duplicate]), /duplicate attempt/u);
  });

  it("keeps every sibling attempt when one attempt matches the status filter", () => {
    const failed = settled({ runId: runId(1), itemId: runId(8), attempt: 1, status: "failed" });
    const retry = settled({ runId: runId(2), itemId: runId(8), attempt: 2, status: "done" });
    const otherItem = settled({ runId: runId(3), itemId: runId(7), status: "done" });
    const otherWorkflow = settled({ runId: runId(4), workflowId: "other-workflow", itemId: runId(8), status: "done" });

    assert.deepEqual(
      filterQueueSurfaces([failed, retry, otherItem, otherWorkflow], ["failed"]).surfaces.map((row) => row.runId),
      [failed.runId, retry.runId],
    );
  });

  it("puts failed, review and parked runs under the Needs you filter and no others", () => {
    const rows = (["failed", "awaiting-approval", "blocked", "running", "queued", "done", "cancelled"] as const)
      .map((status, index) => (["failed", "done", "cancelled"].includes(status) ? settled : surface)({ runId: runId(index + 1), status }));
    assert.deepEqual(
      filterQueueSurfaces(rows, ["needsYou"]).surfaces.map((row) => row.status),
      ["failed", "awaiting-approval", "blocked"],
    );
  });

  it("does not promote historical attention over the selected item's current attempt", () => {
    const failed = settled({ runId: runId(1), itemId: runId(8), attempt: 1, status: "failed" });
    const retry = settled({ runId: runId(2), itemId: runId(8), attempt: 2, status: "done" });
    assert.deepEqual(attentionQueueKeys([failed, retry]), []);
  });
});

it("keeps Cancelling in the active band ahead of queued and completed work", () => {
  const cancelling = surface({ runId: runId(1), status: "cancelling" });
  assert.equal(bandOf("cancelling"), "active");
  assert.deepEqual(byStatus([
    settled({ runId: runId(2), status: "done" }),
    surface({ runId: runId(3), status: "queued" }), cancelling,
  ], "attention", NOW).flatMap(group => group.rows).map(({ status }) => status), ["cancelling", "queued", "done"]);
});
