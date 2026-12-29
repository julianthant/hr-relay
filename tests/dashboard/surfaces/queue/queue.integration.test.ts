// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act,createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe,it,vi } from "vitest";
import { queryQueueSummaries } from "../../../../src/backend/runs/queries/queue-summaries.js";
import { groupQueueAttempts, partition, queueItemKey, queueScopeWorkflow } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { queueMemberLines, queueMemberKey, queueMemberSelection } from "../../../../src/dashboard/surfaces/queue/queue-members-model.js";
import { queueRowAccessibleName, queueRowTitle, rowInfoFacts } from "../../../../src/dashboard/surfaces/queue/queue-model.js";
import { visibleQueueKeys, queueKeyboardEntries } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { QueueRow } from "../../../../src/dashboard/surfaces/queue/queue-row.js";
import { QueueSkeleton, RunPanelSkeleton } from "../../../../src/dashboard/surfaces/shared/loading/loading.js";
import { RunStateChips } from "../../../../src/dashboard/surfaces/run-detail/run-state-chips.js";
import {
QueueSurfaceWireSchema,
type QueueSurfaceWire,
} from "../../../../src/models/dashboard/projection.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import {
FIXTURE_DAY,
FIXTURE_DAY_WIRE,
FIXTURE_NOW,
uuidOf,
} from "../../../support/fixtures/dashboard/fixture-day.js";
import { summaryFixture } from "../../../support/helpers/backend/served-database-surfaces-fixtures.js";
import { id } from "../../../support/helpers/database-foundation/fixtures.js";

import { queueParentFixture } from "../../../support/helpers/dashboard/queue-parent-fixture.js";
import type { QueueRecordMember } from "../../../../src/models/dashboard/projection.js";

const rows = FIXTURE_DAY_WIRE.queueSurfaces;

function rowWhere(predicate: (row: QueueSurfaceWire) => boolean): QueueSurfaceWire {
  const row = rows.find(predicate);
  assert.ok(row, "required strict Queue fixture row is missing");
  return row;
}

function panelMarkup(surfaces: readonly QueueSurfaceWire[], open: readonly string[] = []): string {
  return renderToStaticMarkup(createElement(QueuePanel, {
    surfaces,
    state: { nowIso: FIXTURE_NOW, openWells: new Set(open), panelWorkflowId: "person-lookup" },
    handlers: { onSelect: () => undefined },
    actionsOf: (surface: QueueSurfaceWire) => surface.actions,
    workflowLabelOf: () => "Person Lookup",
    panel: { panelLabel: "Person Lookup" },
  }));
}

function rowMarkup(surface: QueueSurfaceWire): string {
  return renderToStaticMarkup(createElement(QueueRow, {
    surface,
    state: { nowIso: FIXTURE_NOW, openWells: new Set<string>(), panelWorkflowId: "person-lookup" },
    handlers: { onSelect: () => undefined },
    actionsOf: (candidate: QueueSurfaceWire) => candidate.actions,
    workflowLabelOf: () => "Person Lookup",
  }));
}

describe("Queue consumes the served day boundary", () => {
  it("keeps shared lookup records individually selectable and targets failed pages at their own logs", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const source = rowWhere(row => row.surfaceKind === "operation" && row.memberRunIds.length === 3);
    assert.equal(source.surfaceKind, "operation");
    if (source.surfaceKind !== "operation") throw new Error("operation fixture changed shape");
    const members = source.memberRunIds.map(runId => rowWhere(row => row.runId === runId));
    const owner = { runId: source.runId, workflowId: "ocr", partitionDay: FIXTURE_DAY, label: "OCR", status: "awaiting-approval", panelKind: "review" };
    const refs = [1, 2, 3].map(page => ({ runId: source.runId, recordId: `${"a".repeat(64)}#emergency-contact#${page}` }));
    const surface = QueueSurfaceWireSchema.parse({ ...source, title: "Three source records", recordMembers: {
      runIds: source.memberRunIds, members: [...refs.map((record, index) => ({ kind: "record", record,
        title: index === 1 ? "Example, Robin" : "Example, Avery", status: "awaiting-approval", statusLabel: "Needs lookup",
        childRunIds: [members[index === 1 ? 1 : 0].runId], target: { ...owner, section: "review", record } })),
      { kind: "page-failure", ownerRunId: source.runId, sourcePage: 9, title: "Page 9", status: "failed", statusLabel: "Failed",
        childRunIds: [members[2].runId], target: { ...owner, runId: members[2].runId, workflowId: "ocr-page", label: "OCR page", panelKind: "run", status: "failed", section: "logs" } }],
    } });
    assert.equal(surface.surfaceKind, "operation");
    if (surface.surfaceKind !== "operation" || surface.recordMembers === undefined) throw new Error("record fixture missing");
    const served = [surface, ...members];
    const keys = visibleQueueKeys(served);
    assert.equal(new Set(keys).size, 5);
    assert.ok(members.every(member => !keys.includes(member.runId)));
    const recordMembers = surface.recordMembers;
    assert.deepEqual(queueKeyboardEntries(served).filter(entry => entry.kind === "record").map(entry => entry.member),
      [recordMembers.members[3], ...recordMembers.members.slice(0, 3)]);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    const selected: QueueRecordMember[] = [], native: string[] = [];
    try {
      await act(async () => root.render(createElement(QueuePanel, {
        surfaces: served, state: { nowIso: FIXTURE_NOW, openWells: new Set([queueItemKey(surface)]), selectedMember: queueMemberSelection(recordMembers.members[1]) },
        handlers: { onSelect: runId => native.push(runId), onOpenMember: member => selected.push(member) },
        workflowLabelOf: () => "Fixture", panel: { panelLabel: "Fixture" },
      })));
      for (const member of surface.recordMembers.members) {
        const key = queueMemberKey(queueMemberSelection(member));
        const line = [...host.querySelectorAll<HTMLTableRowElement>("tr[data-demo-row-id]")].find(line => line.dataset.demoRowId === key);
        assert.ok(line);
        for (const target of [line, ...line.cells]) {
          selected.length = 0;
          await act(async () => target.dispatchEvent(new MouseEvent("click", { bubbles: true })));
          assert.deepEqual(selected, [member]);
        }
        const name = line.querySelector<HTMLButtonElement>("button[aria-pressed]"); assert.ok(name);
        assert.equal(name.type, "button"); assert.equal(name.tabIndex, 0);
        assert.doesNotMatch(name.className, /underline/u);
        selected.length = 0;
        await act(async () => name.click());
        assert.deepEqual(selected, [member]);
        assert.doesNotMatch(line.textContent ?? "", /Retry/u);
      }
      assert.deepEqual(native, []);
      assert.equal(host.querySelectorAll('button[aria-pressed="true"]').length, 1);
      if (source.memberPreview.state === "present") assert.ok(!host.textContent?.includes(source.memberPreview.value));
    } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  });
  it("keeps operation members contained once while keyboard traversal reaches the same loaded rows", () => {
    const operation = rowWhere((row) => row.surfaceKind === "operation" && row.memberRunIds.length === 3);
    assert.equal(operation.surfaceKind, "operation");
    if (operation.surfaceKind !== "operation") throw new Error("operation fixture changed shape");
    const selected = rows.filter((row) => row.runId === operation.runId
      || (row.parent !== null && row.parent.runId === operation.runId));

    const partitioned = partition(selected);
    assert.deepEqual(partitioned.top.map((row) => row.runId), [operation.runId]);
    assert.deepEqual(
      new Set((partitioned.membersOf.get(operation.runId) ?? []).map((row) => row.runId)),
      new Set(operation.memberRunIds),
    );
    assert.deepEqual(new Set(visibleQueueKeys(selected)), new Set([operation.runId, ...operation.memberRunIds]));

    const markup = panelMarkup(selected, [queueItemKey(operation)]);
    assert.equal((markup.match(new RegExp(`data-demo-row-id="${operation.runId}"`, "gu")) ?? []).length, 1);
    for (const memberRunId of operation.memberRunIds) {
      assert.equal((markup.match(new RegExp(`data-demo-row-id="${memberRunId}"`, "gu")) ?? []).length, 1);
    }
    const { failed, terminal, total } = operation.memberRollup;
    assert.match(markup, new RegExp(`${terminal - failed} of ${total} done`, "u"));
    assert.equal(markup.includes(`${failed} failed`), failed > 0);
  });

  it("retains nested inline context, failure lines, linked gates and keyboard traversal", () => {
    const base = rowWhere(row => row.surfaceKind === "single");
    const parent = QueueSurfaceWireSchema.parse({ ...base, surfaceKind: "operation", runId: uuidOf(4301), parent: null,
      title: "Outer group", memberRunIds: [uuidOf(4302)], memberRollup: { total: 1, terminal: 0, failed: 0 },
      memberPreview: { state: "present", value: "Inner group" } });
    const nested = QueueSurfaceWireSchema.parse({ ...parent, runId: uuidOf(4302), workflowId: "ocr", title: "Inner group",
      parent: queueParentFixture(parent.runId, { workflowId: parent.workflowId }), memberRunIds: [uuidOf(4303)],
      memberRollup: { total: 1, terminal: 1, failed: 1 }, linkedRuns: [{ runId: uuidOf(4304), workflowId: "i9-lookup",
        partitionDay: FIXTURE_DAY, label: "I-9 lookup", panelKind: "review", status: "awaiting-approval" }] });
    const failed = QueueSurfaceWireSchema.parse({ ...base, runId: uuidOf(4303), workflowId: "ocr-page", title: "Page 9",
      parent: queueParentFixture(nested.runId, { visibility: "hidden-unless-failed", workflowId: nested.workflowId }),
      status: "failed", endedAt: { state: "present", value: FIXTURE_NOW } });
    const served = [parent, nested, failed];
    assert.equal(queueScopeWorkflow(failed, served), parent.workflowId);
    assert.equal(queueScopeWorkflow(nested, served), parent.workflowId);
    assert.deepEqual(visibleQueueKeys(served), [parent.runId, failed.runId]);
    const markup = panelMarkup(served);
    assert.equal((markup.match(new RegExp(`data-demo-row-id="${parent.runId}"`, "gu")) ?? []).length, 1);
    assert.equal((markup.match(new RegExp(`data-demo-row-id="${failed.runId}"`, "gu")) ?? []).length, 0);
    assert.doesNotMatch(markup, /Members of Inner group|Inner group/u);
    assert.match(markup, /Page 9/u);
  });

  it("shows a member's Save and filing as one status and opens the run that needs the operator", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const source = rowWhere(row => row.surfaceKind === "operation" && row.memberRunIds.length === 3);
    if (source.surfaceKind !== "operation") throw new Error("operation fixture changed shape");
    const [save, filed] = source.memberRunIds;
    assert.ok(save && filed);
    const link = { partitionDay: FIXTURE_DAY, panelKind: "member", section: "logs" };
    const current = { ...link, runId: filed, workflowId: "onbase", label: "OnBase Emergency Contact", status: "failed", attempt: 1, version: 5 };
    const served = { kind: "record", record: { runId: source.runId, recordId: `${"a".repeat(64)}#emergency-contact#1` }, title: "Example, Avery", status: "done", statusLabel: "Saved",
      childRunIds: [save, filed], target: { ...link, runId: save, workflowId: "emergency-contact-member", label: "Emergency Contact", status: "done" },
      filing: { state: "failed", saveLabel: "Saved", current } };
    const finished = { ...served, record: { ...served.record, recordId: `${"b".repeat(64)}#emergency-contact#2` }, title: "Sample, Blake", filing: { ...served.filing, state: "filed" } };
    const surface = QueueSurfaceWireSchema.parse({ ...source, recordMembers: { runIds: source.memberRunIds, members: [served, finished] } });
    if (surface.surfaceKind !== "operation" || surface.recordMembers === undefined) throw new Error("record fixture missing");
    const [member] = surface.recordMembers.members;
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    const selected: QueueRecordMember[] = [];
    try {
      await act(async () => root.render(createElement(QueuePanel, {
        surfaces: [surface, ...source.memberRunIds.map(runId => rowWhere(row => row.runId === runId))],
        state: { nowIso: FIXTURE_NOW, openWells: new Set([queueItemKey(surface)]) }, handlers: { onSelect: () => undefined, onOpenMember: opened => selected.push(opened) },
        workflowLabelOf: () => "Emergency Contact", panel: { panelLabel: "Emergency Contact" },
      })));
      const line = host.querySelector<HTMLTableRowElement>("tr[data-queue-record-id]");
      assert.ok(line);
      assert.match(line.lastElementChild?.textContent ?? "", /^Failed$/u);
      assert.equal(line.querySelector("td:first-child button > [data-hover-label]")?.getAttribute("data-hover-label"), "Example, Avery — failed");
      assert.match(line.lastElementChild?.className ?? "", /text-ui-danger/u);
      const fine = host.querySelector('tr[data-queue-record-id$="#emergency-contact#2"]');
      assert.equal(fine?.lastElementChild?.textContent, "Saved");
      assert.doesNotMatch(fine.outerHTML, /text-ui-danger|--ds-status-failed/u);
      await act(async () => line.querySelector<HTMLButtonElement>("button[aria-pressed]")?.click());
      assert.deepEqual(selected, [{ ...member, target: current }]);
      selected.length = 0;
      await act(async () => fine.querySelector<HTMLButtonElement>("button[aria-pressed]")?.click());
      assert.deepEqual(selected, [surface.recordMembers?.members[1]]);
    } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  });

  it.each([
    ["no records yet", { kind: "reading", title: "2 pages", status: "running", statusLabel: "Reading", target: "logs" }],
    ["OCR failed before records", { kind: "page-failure", sourcePage: 1, title: "Page 1", status: "failed", statusLabel: "Failed", target: "logs" }],
  ])("lists one people-only line for an OCR child with %s", (_story, served) => {
    const base = rowWhere(row => row.surfaceKind === "operation");
    const { target, ...fields } = served;
    const ocrId = uuidOf(4311);
    const owner = { runId: ocrId, workflowId: "ocr", partitionDay: FIXTURE_DAY, label: "OCR", status: "running", panelKind: "run", section: target };
    const ocr = QueueSurfaceWireSchema.parse({ ...base, runId: ocrId, workflowId: "ocr", title: "scan.pdf", memberRunIds: [], memberRollup: { total: 0, terminal: 0, failed: 0 },
      parent: queueParentFixture(uuidOf(4310), { workflowId: base.workflowId }),
      recordMembers: { runIds: [ocrId], members: [{ ...fields, ownerRunId: ocrId, childRunIds: [ocrId], target: owner }] } });
    const parent = QueueSurfaceWireSchema.parse({ ...base, runId: uuidOf(4310), parent: null, title: "Emergency Contact", memberRunIds: [ocrId],
      memberRollup: { total: 1, terminal: 0, failed: 0 }, recordMembers: undefined });
    assert.equal(parent.surfaceKind, "operation");
    assert.equal(ocr.surfaceKind, "operation");
    if (parent.surfaceKind !== "operation") return;
    const lines = queueMemberLines(parent, [ocr], new Map([[ocrId, [] as QueueSurfaceWire[]]]));
    assert.deepEqual(lines.map(line => line.kind === "record" ? line.member.title : "run"), [fields.title]);
  });

  it("selects the member from the whole line and retains its keyboard button", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const operation = rowWhere((row) => row.surfaceKind === "operation" && row.memberRunIds.length === 3);
    assert.equal(operation.surfaceKind, "operation");
    if (operation.surfaceKind !== "operation") throw new Error("operation fixture changed shape");
    const members = operation.memberRunIds.map(runId => rowWhere(row => row.runId === runId));
    const member = members[1];
    assert.ok(member);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const opened: string[] = [];
    try {
      await act(async () => root.render(createElement(QueuePanel, {
        surfaces: [operation, ...members],
        state: { nowIso: FIXTURE_NOW, selectedRunId: operation.runId, openWells: new Set([queueItemKey(operation)]) },
        handlers: { onSelect: runId => opened.push(runId) },
        workflowLabelOf: () => "Fixture",
        panel: { panelLabel: "Fixture" },
      })));
      const line = host.querySelector<HTMLTableRowElement>(`tr[data-demo-row-id="${member.runId}"]`);
      assert.ok(line);
      const status = line.querySelector("td:last-child span");
      assert.ok(status);
      for (const target of [line, ...line.cells, status]) {
        opened.length = 0;
        await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
        assert.deepEqual(opened, [String(member.runId)]);
      }
      const name = line.querySelector<HTMLButtonElement>("button[aria-pressed]");
      assert.ok(name);
      assert.equal(name.tagName, "BUTTON");
      assert.equal(name.type, "button");
      assert.equal(name.tabIndex, 0);
      name.focus();
      assert.equal(document.activeElement === name, true);
      opened.length = 0;
      await act(async () => name.click());
      assert.deepEqual(opened, [String(member.runId)]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("retains every row when bounded summary pages are assembled, then applies only the requested scope", async () => {
    const f = await summaryFixture();
    try {
      const selectedIds = [id(9761), id(9762), id(9763)];
      const now = "2026-09-09T12:00:00.000Z";
      for (const runId of selectedIds) f.db.authority.runs.enqueue(RunRecordSchema.parse({
        ...f.run, envelope: { ...f.run.envelope, runId, itemId: runId, enqueuedAt: now },
        lifecycle: { state: "queued" }, version: 1, claimGeneration: 0, createdAt: now, updatedAt: now,
      }));
      f.servedReader.list = () => { throw new Error("consumer-must-not-enumerate-history"); };
      let after: { localDay: string; runId: string } | undefined;
      const seen: string[] = [];
      do {
        const page = queryQueueSummaries(f.db, { workflow: "person-lookup", fromDay: "2026-09-09", toDay: "2026-09-09",
          status: "queued", limit: 1, ...(after === undefined ? {} : { after }) });
        seen.push(...page.items.map((row) => row.runId));
        after = page.next ?? undefined;
      } while (after !== undefined);
      assert.deepEqual(seen, selectedIds);
      const served = f.projection.buildDashboardDayWire("2026-09-09").queueSurfaces;
      assert.deepEqual(visibleQueueKeys(served), seen);
      const markup = panelMarkup(served);
      for (const runId of seen) assert.equal(markup.split(`data-demo-row-id="${runId}"`).length - 1, 1);
      assert.deepEqual(queryQueueSummaries(f.db, { workflow: "person-lookup", status: "failed", limit: 1 }).items, []);
    } finally { await f.dispose(); }
  });

  it("renders one queue row for repeated item attempts and opens the exact selected run", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const first = QueueSurfaceWireSchema.parse({ ...rowWhere((row) => row.surfaceKind === "single" && row.status === "failed"), attempt: 7, startedAt: "2026-08-03T16:00:00.000Z" });
    const newest = QueueSurfaceWireSchema.parse({
      ...first,
      runId: uuidOf(9710),
      itemId: first.itemId,
      attempt: first.attempt + 1,
      startedAt: "2026-08-03T17:00:00.000Z",
      status: "done",
      endedAt: { state: "present", value: FIXTURE_NOW },
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const opened: string[] = [];
    try {
      await act(async () => root.render(createElement(QueuePanel, {
        surfaces: [first, newest],
        state: { nowIso: FIXTURE_NOW, openWells: new Set<string>(), panelWorkflowId: "person-lookup" },
        handlers: { onSelect: (runId) => opened.push(runId) },
        workflowLabelOf: () => "Person Lookup",
        panel: { panelLabel: "Person Lookup" },
      })));
      assert.equal(host.querySelectorAll("[data-demo-row-id]").length, 1);
      assert.equal(host.querySelector("[data-demo-row-id]")?.getAttribute("data-demo-row-id"), String(newest.runId));
      assert.equal(host.querySelector("[data-demo-row-id]")?.getAttribute("aria-label"), queueRowAccessibleName(newest, FIXTURE_NOW));
      assert.equal(host.querySelector("button[data-hover-label=\"Attempt 2\"]")?.textContent?.trim(), "#2");
      const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="Attempts for ${queueRowTitle(newest)}"]`);
      assert.ok(trigger);
      await act(async () => trigger.click());
      const attempt = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(node => node.textContent?.includes("#1"));
      assert.ok(attempt);
      assert.match(attempt.textContent ?? "", /#1.*Failed/u);
      await act(async () => attempt.click());
      assert.deepEqual(opened, [String(first.runId)]);
      assert.equal(first.attempt, 7);
      assert.equal(newest.attempt, 8);
      await act(async () => root.render(createElement(QueuePanel, {
        surfaces: [first, newest],
        state: { nowIso: FIXTURE_NOW, selectedRunId: first.runId, openWells: new Set<string>(), panelWorkflowId: "person-lookup" },
        handlers: { onSelect: (runId) => opened.push(runId) },
        workflowLabelOf: () => "Person Lookup",
        panel: { panelLabel: "Person Lookup" },
      })));
      assert.equal(host.querySelector("button[data-hover-label=\"Attempt 1\"]")?.textContent?.trim(), "#1");
      assert.deepEqual(groupQueueAttempts([first, newest])[0]?.attempts.map((entry) => entry.runId), [newest.runId, first.runId]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renames a row title in place only when the host offers it: Enter and blur save, Escape cancels, empty restores", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const source = rowWhere((candidate) => candidate.surfaceKind === "single" && candidate.parent === null);
    const row = source.actions.some((action) => action.kind === "command" && action.command === "rename") ? source
      : QueueSurfaceWireSchema.parse({ ...source, actions: [...source.actions, {
        key: "rename", label: "Rename run…", intent: "neutral", icon: "rename", placement: ["menu"],
        kind: "command", command: "rename", expectedVersion: source.rowRevision,
      }] });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const renamed: [string, string][] = [];
    const draw = (onRenameTitle?: (runId: string, name: string) => void) => createElement(QueuePanel, {
      surfaces: [row],
      state: { nowIso: FIXTURE_NOW, openWells: new Set<string>(), panelWorkflowId: row.workflowId },
      handlers: { onSelect: () => undefined, ...(onRenameTitle === undefined ? {} : { onRenameTitle }) },
      workflowLabelOf: () => "Person Lookup",
      panel: { panelLabel: "Person Lookup" },
    });
    const title = () => host.querySelector<HTMLElement>("[data-demo-row-title]");
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Run name"]');
    const edit = async (value: string, settle: "Enter" | "Escape" | "blur") => {
      await act(async () => title()?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      const field = input();
      assert.ok(field);
      assert.equal(field.value, queueRowTitle(row));
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        if (settle === "blur") field.blur();
        else field.dispatchEvent(new KeyboardEvent("keydown", { key: settle, bubbles: true }));
      });
      assert.equal(input() === null, true);
    };
    try {
      await act(async () => root.render(draw()));
      await act(async () => title()?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      assert.equal(input() === null, true);
      await act(async () => root.render(draw((runId, name) => renamed.push([runId, name]))));
      await edit("  April contacts  ", "Enter");
      await edit("Ignored", "Escape");
      await edit("  May roster  ", "blur");
      await edit("", "Enter");
      assert.deepEqual(renamed, [[row.runId, "April contacts"], [row.runId, "May roster"], [row.runId, ""]]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("shows the served name on the row and again after a fresh mount", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const source = rowWhere((candidate) => candidate.surfaceKind === "single" && candidate.parent === null);
    const row = QueueSurfaceWireSchema.parse({
      ...source,
      title: "Jordan",
      displayName: { state: "present", value: "April contacts" },
    });
    const host = document.createElement("div");
    document.body.append(host);
    const draw = () => createElement(QueuePanel, {
      surfaces: [row],
      state: { nowIso: FIXTURE_NOW, openWells: new Set<string>(), panelWorkflowId: row.workflowId },
      handlers: { onSelect: () => undefined },
      workflowLabelOf: () => "Person Lookup",
      panel: { panelLabel: "Person Lookup" },
    });
    const root = createRoot(host);
    try {
      await act(async () => root.render(draw()));
      assert.equal(host.querySelector("[data-demo-row-title]")?.textContent, "April contacts");
      await act(async () => root.unmount());
      const reloaded = createRoot(host);
      await act(async () => reloaded.render(draw()));
      assert.equal(host.querySelector("[data-demo-row-title]")?.textContent, "April contacts");
      const restored = QueueSurfaceWireSchema.parse({ ...row, displayName: { state: "absent", reason: "the operator has not renamed this run" } });
      await act(async () => reloaded.render(createElement(QueuePanel, {
        surfaces: [restored],
        state: { nowIso: FIXTURE_NOW, openWells: new Set<string>(), panelWorkflowId: row.workflowId },
        handlers: { onSelect: () => undefined },
        workflowLabelOf: () => "Person Lookup",
        panel: { panelLabel: "Person Lookup" },
      })));
      assert.equal(host.querySelector("[data-demo-row-title]")?.textContent, "Jordan");
      await act(async () => reloaded.unmount());
    } finally {
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renders warning and duration facts without replacing unavailable values with plausible defaults", () => {
    const warned = rowWhere((row) => row.warnings.state === "present");
    const running = rowWhere((row) => row.status === "running" && row.endedAt.state === "absent");
    const warningMarkup = rowMarkup(warned);
    assert.match(warningMarkup, /data-queue-mark="doneWarnings"/u);
    assert.match(warningMarkup, new RegExp(`${String(warned.warnings.state === "present" ? warned.warnings.count : 0)} warnings: `, "u"));
    assert.match(queueRowAccessibleName(running, FIXTURE_NOW), /running/u);
    const unavailable = QueueSurfaceWireSchema.parse({ ...running, subtitle: { state: "absent", reason: "Summary subtitle unavailable" } });
    assert.deepEqual(rowInfoFacts(unavailable).find((fact) => fact.label === "Subtitle"), {
      label: "Subtitle", state: "absent", text: "Summary subtitle unavailable",
    });
    assert.equal(rowMarkup(running).includes("took 0s"), false);
  });

  it("draws only canonical served actions; an action-free summary cannot manufacture authorization", () => {
    const queued = rowWhere((row) => row.status === "queued" && row.surfaceKind === "single");
    const authorized = rowMarkup(queued);
    assert.match(authorized, /aria-label="Cancel run/u);
    assert.match(authorized, /aria-label="Run next/u);

    const actionFree = QueueSurfaceWireSchema.parse({ ...queued, actions: [] });
    const refused = rowMarkup(actionFree);
    assert.doesNotMatch(refused, /aria-label="Cancel run/u);
    assert.doesNotMatch(refused, /aria-label="Run next/u);
  });

  it("dispatches the exact served descriptor and revision, and removes the control when authorization disappears", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const queued = rowWhere((row) => row.status === "queued" && row.surfaceKind === "single");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const calls: unknown[][] = [];
    const selections: string[] = [];
    const draw = (surface: QueueSurfaceWire) => createElement(QueueRow, {
      surface,
      state: { nowIso: FIXTURE_NOW, openWells: new Set<string>(), panelWorkflowId: "person-lookup" },
      handlers: { onSelect: (runId) => { selections.push(runId); }, onAction: (...args) => { calls.push(args); } },
      actionsOf: (candidate: QueueSurfaceWire) => candidate.actions,
      workflowLabelOf: () => "Person Lookup",
    });
    try {
      await act(async () => { root.render(draw(queued)); });
      const cancel = host.querySelector<HTMLButtonElement>('button[aria-label^="Cancel run"]');
      assert.ok(cancel);
      for (const key of ["Enter", " "]) {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        await act(async () => { cancel.dispatchEvent(event); });
        assert.equal(event.defaultPrevented, false, "nested action must retain native keyboard activation");
        assert.deepEqual(selections, []);
      }
      await act(async () => { cancel.click(); });
      assert.equal(calls.length, 1);
      assert.ok(queued.actions.includes(calls[0]?.[0] as typeof queued.actions[number]));
      assert.deepEqual(calls[0]?.[1], { runId: queued.runId, expectedVersion: queued.rowRevision });
      const row = host.querySelector<HTMLElement>(`[data-demo-row-id="${queued.runId}"]`);
      assert.ok(row);
      const open = row.querySelector<HTMLButtonElement>("button[data-queue-open]");
      assert.ok(open);
      await act(async () => { open.click(); });
      assert.deepEqual(selections, [queued.runId]);
      await act(async () => { root.render(draw(QueueSurfaceWireSchema.parse({ ...queued, actions: [] }))); });
      assert.equal(host.querySelector('button[aria-label^="Cancel run"]') === null, true);
      assert.equal(calls.length, 1);
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe("queue and run panel loading and status", () => {
  const single = () => rowWhere(row => row.surfaceKind === "single");
  const live = (status: QueueSurfaceWire["status"], liveMessage: QueueSurfaceWire["liveMessage"]) => QueueSurfaceWireSchema.parse({ ...single(), status, liveMessage });

  it("draws the queue skeleton as quiet rows with no words and no workflow heading", () => {
    const html = renderToStaticMarkup(createElement(QueueSkeleton));
    assert.match(html, /aria-label="Loading queue"/);
    assert.doesNotMatch(html, /Person Lookup/);
    assert.doesNotMatch(html, /Active|Finished today/);
    assert.equal(html.match(/border-t/g), null);
  });

  it("draws the run panel skeleton with a header and the padded feed", () => {
    const html = renderToStaticMarkup(createElement(RunPanelSkeleton));
    assert.match(html, /<header/);
    assert.match(html, /aria-label="Selected run logs"/);
    assert.match(html, /px-4 pb-6 pt-5/);

    const doc = new DOMParser().parseFromString(html, "text/html");
    const panel = doc.querySelector('section[aria-label="Selected run logs"]');
    const feed = panel?.querySelector('[aria-label="Loading logs"]')?.parentElement;
    assert.ok(panel?.matches(".flex.flex-col.min-h-0.min-w-0.overflow-hidden"), "the panel constrains its content");
    assert.ok(feed, "the padded feed exists");
    assert.ok(feed.matches(".min-w-0.flex-1.overflow-hidden.px-4.pb-6.pt-5"), "the padded feed can shrink and clips overflow");
    assert.ok(feed.parentElement?.matches(".min-h-0.flex-1.overflow-hidden"), "the feed slot shrinks and clips vertically");
    assert.ok(feed.parentElement?.parentElement === panel, "the feed slot is a direct flex child of the panel");
  });

  it("says Starting, not Queued, for a queued run that reports a live line", () => {
    const starting = live("queued", { state: "present", value: "Starting a UCPath session" });
    assert.equal(rowMarkup(starting).match(/aria-label="[^"]+ — starting(?: · [^"]+)?"/gu)?.length, 2);
    assert.match(rowMarkup(starting), /Starting/);
    assert.doesNotMatch(rowMarkup(starting), />Queued</);
    assert.match(renderToStaticMarkup(createElement(RunStateChips, { row: starting })), /Starting/);
    const waiting = live("queued", { state: "absent", reason: "not started" });
    assert.match(rowMarkup(waiting), /Queued/);
    assert.match(renderToStaticMarkup(createElement(RunStateChips, { row: waiting })), /Queued/);
  });

  it("shows Needs Duo only on the Queue row and keeps Dry run in the header during a Duo wait", () => {
    const absent = { state: "absent", reason: "none" } as const;
    const waitingOnDuo = QueueSurfaceWireSchema.parse({ ...live("awaiting-approval", { state: "present", value: "Waiting for Duo approval" }),
      operatorWait: { state: "present", kind: "duo", system: "ucpath", since: FIXTURE_NOW } });
    assert.equal(rowMarkup(waitingOnDuo).match(/aria-label="[^"]+ — needs duo(?: · [^"]+)?"/gu)?.length, 2);
    assert.match(rowMarkup(waitingOnDuo), />Needs Duo</);
    assert.doesNotMatch(rowMarkup(waitingOnDuo), />Review</);
    assert.equal(renderToStaticMarkup(createElement(RunStateChips, { row: { ...waitingOnDuo, dryRun: false } })), "");
    const dry = document.createElement("div");
    dry.innerHTML = renderToStaticMarkup(createElement(RunStateChips, { row: { ...waitingOnDuo, dryRun: true } }));
    assert.equal(dry.textContent, "Dry run");
    assert.equal(dry.querySelectorAll(".ds-table-dot").length, 0);
    const review = QueueSurfaceWireSchema.parse({ ...live("awaiting-approval", { state: "present", value: "Waiting for Duo approval" }), operatorWait: { state: "absent" } });
    assert.match(rowMarkup(review), />Review</);
    assert.match(renderToStaticMarkup(createElement(RunStateChips, { row: review })), />Review</);
    assert.doesNotMatch(rowMarkup(review), /Needs Duo/);
    assert.doesNotMatch(renderToStaticMarkup(createElement(RunStateChips, { row: live("running", absent) })), /Needs Duo/);
  });

  it("shows the run's status in the panel for cancelling, cancelled and blocked runs", () => {
    const absent = { state: "absent", reason: "none" } as const;
    for (const [status, word] of [["cancelling", "Cancelling"], ["cancelled", "Cancelled"], ["blocked", "Write parked"], ["done", "Done"]] as const) {
      assert.match(renderToStaticMarkup(createElement(RunStateChips, { row: live(status, absent) })), new RegExp(word));
    }
  });

  it("marks a dry run in the panel header", () => {
    const dry = QueueSurfaceWireSchema.parse({ ...single(), dryRun: true });
    const panel = document.createElement("div");
    panel.innerHTML = renderToStaticMarkup(createElement(RunStateChips, { row: dry }));
    assert.match(panel.textContent ?? "", /Dry run/);
    const mark = panel.querySelector("span[data-hover-label^='Dry run']");
    assert.ok(mark);
    assert.ok(mark.querySelector("svg") === null);
    const real = QueueSurfaceWireSchema.parse({ ...single(), dryRun: false });
    assert.doesNotMatch(renderToStaticMarkup(createElement(RunStateChips, { row: real })), /Dry run/);
  });
});
