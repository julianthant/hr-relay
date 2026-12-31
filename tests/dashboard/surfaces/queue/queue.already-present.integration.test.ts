import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY, FIXTURE_DAY_WIRE, FIXTURE_NOW } from "../../../support/fixtures/dashboard/fixture-day.js";

const source = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "operation" && row.memberRunIds.length === 3);

function memberCellText(saveLabel: string): string {
  assert.ok(source && source.surfaceKind === "operation", "operation fixture missing");
  const [save, filed] = source.memberRunIds;
  const link = { partitionDay: FIXTURE_DAY, panelKind: "member", section: "logs" };
  const current = { ...link, runId: filed, workflowId: "onbase", label: "OnBase Emergency Contact", status: "done", attempt: 1, version: 5 };
  const surface = QueueSurfaceWireSchema.parse({ ...source, status: "done", endedAt: { state: "present", value: FIXTURE_NOW }, recordMembers: { runIds: source.memberRunIds, members: [{ kind: "record",
    record: { runId: source.runId, recordId: `${"a".repeat(64)}#emergency-contact#1` }, title: "Example, Avery", status: "done", statusLabel: "Done",
    childRunIds: [save, filed], target: { ...link, runId: save, workflowId: "emergency-contact-member", label: "Emergency Contact", status: "done" },
    filing: { state: "filed", saveLabel, current } }] } });
  const markup = renderToStaticMarkup(createElement(QueuePanel, {
    surfaces: [surface], state: { nowIso: FIXTURE_NOW, openWells: new Set<string>() }, handlers: { onSelect: () => undefined },
    workflowLabelOf: () => "Emergency Contact", panel: { panelLabel: "Emergency Contact" },
  }));
  const line = /<div[^>]*data-queue-record-id[^>]*>.*$/su.exec(markup)?.[0] ?? "";
  return line.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ");
}

describe("queue member already present", () => {
  it("shows Done, not the Already present label", () => {
    const text = memberCellText("Already present");
    assert.match(text, /Done/u);
    assert.doesNotMatch(text, /Already present/u);
  });

  it("keeps the Saved label for a committed Save", () => {
    assert.match(memberCellText("Saved"), /Saved/u);
  });
});
