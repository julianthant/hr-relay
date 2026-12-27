import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { memberTarget } from "../../../../src/dashboard/surfaces/queue/queue-members-fold-model.js";
import { queueMemberLines, queueMemberPresentation, queueMemberRollup, queueMemberStatus, type QueueMemberLine } from "../../../../src/dashboard/surfaces/queue/queue-members-model.js";
import { QueueSurfaceWireSchema, type QueueRecordMember } from "../../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY, FIXTURE_DAY_WIRE } from "../../../support/fixtures/dashboard/fixture-day.js";

type Served = Readonly<{ status: string; statusLabel: string; state: string; saveLabel?: string }>;

function batchOf(people: readonly Served[], partial = false) {
  const source = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "operation" && row.memberRunIds.length === 3);
  assert.ok(source && source.surfaceKind === "operation", "operation fixture missing");
  const [save, filed] = source.memberRunIds;
  const link = { partitionDay: FIXTURE_DAY, panelKind: "member", section: "logs" };
  const members = people.map(({ status, statusLabel, state, saveLabel }, index) => ({ kind: "record",
    record: { runId: source.runId, recordId: `${"a".repeat(64)}#emergency-contact#${index + 1}` },
    title: "Example, Avery", status, statusLabel, childRunIds: [save, filed],
    target: { ...link, runId: save, workflowId: "emergency-contact-member", label: "Emergency Contact", status },
    filing: { state, saveLabel, current: { ...link, runId: filed, workflowId: "onbase", label: "OnBase Emergency Contact", status: "done", attempt: 1, version: 5 } } }));
  const surface = QueueSurfaceWireSchema.parse({ ...source, recordMembers: { runIds: partial ? [save, filed] : source.memberRunIds, members } });
  assert.ok(surface.surfaceKind === "operation" && surface.recordMembers !== undefined);
  return { surface, members: surface.recordMembers.members };
}

function person(served: Served): QueueRecordMember {
  return batchOf([served]).members[0];
}

const SAVED = { status: "done", statusLabel: "Saved", saveLabel: "Saved" } as const;
const PRESENT = { status: "done", statusLabel: "Saved", saveLabel: "Already present" } as const;
const PREVIEWED = { status: "done", statusLabel: "Previewed", saveLabel: "Save previewed" } as const;
const OUTSIDE = { status: "done", statusLabel: "Done outside Relay" } as const;

const LIVE_STATES = [
  ["queued", "Waiting", "queued"],
  ["filing", "Running", "running"],
  ["retry-queued", "Waiting", "queued"],
  ["retrying", "Running", "running"],
  ["failed", "Failed", "failed"],
  ["review", "Needs review", "awaiting-approval"],
  ["verification", "Needs review", "blocked"],
  ["cancelled", "Stopped", "blocked"],
  ["filed", "Saved", "done"],
  ["filed-after-stop", "Saved", "done"],
] as const;

describe("queue member status", () => {
  it.each(LIVE_STATES)("gives a saved person whose filing is %s the one status %s", (state, label, status) => {
    for (const base of [SAVED, PRESENT]) {
      const shown = queueMemberStatus(person({ ...base, state }));
      assert.equal(shown.label, label);
      assert.equal(shown.status, status);
    }
  });

  it.each([
    ["finished", { ...PREVIEWED, state: "previewed" }, "Previewed", "done"],
    ["finished with the contact already there", { ...PREVIEWED, saveLabel: "Already present", state: "previewed" }, "Previewed", "done"],
    ["finished without a Save step", { status: "done", statusLabel: "Previewed", state: "previewed" }, "Previewed", "done"],
    ["still filing", { status: "running", statusLabel: "Previewing", state: "filing" }, "Previewing", "running"],
    ["with a failed filing", { ...PREVIEWED, state: "failed" }, "Failed", "failed"],
    ["stopped before its filing began", { status: "cancelled", statusLabel: "Cancelled", state: "queued" }, "Cancelled", "cancelled"],
    ["stopped with its filing", { status: "cancelled", statusLabel: "Cancelled", state: "cancelled" }, "Cancelled", "cancelled"],
  ])("never says Saved for a dry run %s", (_story, served, label, status) => {
    const shown = queueMemberStatus(person(served));
    assert.equal(shown.label, label);
    assert.equal(shown.status, status);
  });

  it.each([
    ["a Save done outside Relay", { ...OUTSIDE, state: "filed" }, "Done outside Relay"],
    ["a Save done outside Relay with a failed filing", { ...OUTSIDE, state: "failed" }, "Failed"],
    ["a failed filing without Save proof", { status: "failed", statusLabel: "Failed", state: "failed" }, "Failed"],
    ["an uncertain filing without Save proof", { status: "running", statusLabel: "Saving", state: "verification" }, "Needs review"],
    ["a filing under review without Save proof", { status: "running", statusLabel: "Saving", state: "review" }, "Needs review"],
    ["a held person whose Save is proved", { status: "failed", statusLabel: "Failed", saveLabel: "Saved", state: "failed" }, "Failed"],
    ["a filed person still settling", { status: "running", statusLabel: "Saving", saveLabel: "Saved", state: "filed" }, "Saving"],
    ["a filed person stopped before settling", { status: "cancelled", statusLabel: "Cancelled", saveLabel: "Saved", state: "filed-after-stop" }, "Saved, then stopped"],
    ["a filed person who then failed", { status: "failed", statusLabel: "Failed", saveLabel: "Saved", state: "filed" }, "Saved, then failed"],
    ["a filed page without Save proof, then stopped", { status: "cancelled", statusLabel: "Cancelled", state: "filed-after-stop" }, "Filed, then stopped"],
    ["a filed page without Save proof, then failed", { status: "failed", statusLabel: "Failed", state: "filed" }, "Filed, then failed"],
    ["a filed page without Save proof, then interrupted", { status: "interrupted", statusLabel: "Interrupted", state: "filed" }, "Filed, then interrupted"],
    ["a waiting filing for a failed person", { status: "failed", statusLabel: "Failed", state: "queued" }, "Failed"],
    ["a retrying filing for a blocked person", { status: "blocked", statusLabel: "Blocked", state: "retrying" }, "Blocked"],
  ])("states %s", (_story, served, label) => {
    assert.equal(queueMemberStatus(person(served)).label, label);
  });

  it.each([
    ["failed", "text-ui-danger"],
    ["review", "text-ui-warning"],
    ["verification", "text-ui-warning"],
    ["cancelled", "text-ui-warning"],
  ])("colours the words of a %s filing as a problem and drops the finished glyph", (state, tone) => {
    const line: QueueMemberLine = { kind: "record", key: "person", member: person({ ...SAVED, state }) };
    const view = queueMemberPresentation(line, undefined, "Emergency Contact");
    assert.equal(view.tone, tone);
    assert.doesNotMatch(view.iconClass, /verified-done/u);
    assert.equal(view.accessibleName, `Example, Avery, Emergency Contact, ${view.statusLabel.toLowerCase()}`);
  });

  it.each([
    ["a failed person whose filing waits", { status: "failed", statusLabel: "Failed", state: "queued" }, "own"],
    ["a blocked person whose filing is retried", { status: "blocked", statusLabel: "Blocked", state: "retrying" }, "own"],
    ["a person who failed after the filing", { status: "failed", statusLabel: "Failed", saveLabel: "Saved", state: "filed" }, "own"],
    ["a failed person whose filing failed too", { status: "failed", statusLabel: "Failed", saveLabel: "Saved", state: "failed" }, "own"],
    ["an interrupted person with a filing to check", { status: "interrupted", statusLabel: "Interrupted", state: "verification" }, "own"],
    ["a person stopped with the filing", { status: "cancelled", statusLabel: "Cancelled", state: "cancelled" }, "own"],
    ["a saved person whose filing runs", { ...SAVED, state: "filing" }, "own"],
    ["a saved person whose filing failed", { ...SAVED, state: "failed" }, "filing"],
    ["a saved person whose filing needs review", { ...SAVED, state: "review" }, "filing"],
    ["a saved person whose filing must be checked", { ...SAVED, state: "verification" }, "filing"],
    ["a saved person whose filing was stopped", { ...SAVED, state: "cancelled" }, "filing"],
  ])("opens the run that needs the operator for %s", (_story, served, opened) => {
    const member = person(served);
    assert.ok(member.kind === "record" && member.filing !== undefined);
    assert.equal(memberTarget(member).target.runId, opened === "own" ? member.target.runId : member.filing.current.runId);
  });

  it("keeps all ten filing records and the failed filing beside the served counts while one sibling is missing", () => {
    const { surface, members } = batchOf(LIVE_STATES.map(([state]) => ({ ...SAVED, state })), true);
    const lines = queueMemberLines(surface, []);
    assert.equal(lines.length, members.length);
    assert.deepEqual(new Set(lines.map(line => line.kind === "record" && line.member)), new Set(members));
    assert.deepEqual(queueMemberRollup(surface, []), {
      total: 3, terminal: 1, failed: 0, failedRecords: 1, missing: { loaded: 0, total: 1, failed: 0 },
    });
  });

  it("counts only people whose one status is finished", () => {
    const { surface } = batchOf(LIVE_STATES.map(([state]) => ({ ...SAVED, state })));
    const { total, terminal, failed } = queueMemberRollup(surface, []);
    assert.deepEqual({ total, finished: terminal - failed, failed }, { total: 10, finished: 2, failed: 1 });
  });
});
