import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { MEMBER_WELL_LINES } from "../../../../src/dashboard/surfaces/queue/layout-metrics.js";
import { queueMemberRollup } from "../../../../src/dashboard/surfaces/queue/queue-members-model.js";
import { rollupLine } from "../../../../src/dashboard/surfaces/queue/queue-row-model.js";
import { GroupMemberList } from "../../../../src/dashboard/surfaces/queue/queue-members.js";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY, FIXTURE_DAY_WIRE, FIXTURE_NOW } from "../../../support/fixtures/dashboard/fixture-day.js";

const source = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "operation" && row.memberRunIds.length === 3);

function memberListMarkup(open: boolean, onOpenRoster?: () => void, skipped = false): string {
  assert.ok(source && source.surfaceKind === "operation", "operation fixture missing");
  const [runId] = source.memberRunIds;
  const target = { partitionDay: FIXTURE_DAY, panelKind: "member", section: "logs", runId, workflowId: "emergency-contact-member", label: "Emergency Contact", status: "done" };
  const members = Array.from({ length: MEMBER_WELL_LINES + 1 }, (_, index) => ({ kind: "record",
    record: { runId: source.runId, recordId: `${"a".repeat(64)}#emergency-contact#${index + 1}` }, title: `Example, Person ${index + 1}`,
    status: "done", childRunIds: [runId], target,
    ...(skipped && index === 0 ? { statusLabel: "Skipped", previewState: "skipped", skipReason: "Oath not signed in CRM" }
      : { statusLabel: skipped ? "Previewed" : "Done", previewState: skipped ? "previewed" : undefined }) }));
  const surface = QueueSurfaceWireSchema.parse({ ...source, recordMembers: { runIds: source.memberRunIds, members } });
  assert.ok(surface.surfaceKind === "operation");
  if (skipped) assert.deepEqual(rollupLine(queueMemberRollup(surface, [])), { done: `${MEMBER_WELL_LINES} of ${members.length} done`, rest: ["1 skipped"] });
  return renderToStaticMarkup(createElement(GroupMemberList, {
    surface, group: { key: "group", fold: open ? "all" : "open" }, members: [], workflowLabelOf: () => "Emergency Contact",
    state: { nowIso: FIXTURE_NOW, openWells: new Set<string>() },
    handlers: { onSelect: () => undefined, onToggleWell: () => undefined, onOpenRoster },
  }));
}

describe("queue member roster link", () => {
  it.each([false, true])("offers the full list when the well is open: %s", open => {
    assert.match(memberListMarkup(open, () => undefined), /View full list/u);
  });

  it("offers no full list without a destination handler", () => {
    assert.doesNotMatch(memberListMarkup(false), /View full list/u);
  });
});

it("reads a person's served second line out with the name, and no reason for a missing one", () => {
  assert.ok(source && source.surfaceKind === "operation", "operation fixture missing");
  const [first, second] = FIXTURE_DAY_WIRE.queueSurfaces.filter(row => row.surfaceKind !== "operation");
  const members = [
    QueueSurfaceWireSchema.parse({ ...first, subtitle: { state: "present", value: "Emergency Contact · page 3" } }),
    QueueSurfaceWireSchema.parse({ ...second, subtitle: { state: "absent", reason: "No subtitle" } }),
  ];
  const markup = renderToStaticMarkup(createElement(GroupMemberList, {
    surface: source, group: { key: "group", fold: "all" }, members, workflowLabelOf: () => "OnBase",
    state: { nowIso: FIXTURE_NOW, openWells: new Set<string>() }, handlers: { onSelect: () => undefined },
  }));
  assert.equal(markup.match(/<button[^>]*aria-pressed=/gu)?.length, 2);
  assert.deepEqual([...markup.matchAll(/<button[^>]*aria-description="([^"]*)"/gu)].map(match => match[1]), ["Emergency Contact · page 3"]);
});

it("shows the skipped signer and reason even when the child finished", () => {
  const markup = memberListMarkup(true, undefined, true);
  assert.match(markup, /data-queue-member-word="".*Skipped<\/span>/u);
  assert.match(markup, />Oath not signed in CRM</u);
  assert.match(markup, />Previewed</u);
});
