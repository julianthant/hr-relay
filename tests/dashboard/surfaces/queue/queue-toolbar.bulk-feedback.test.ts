// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { BULK_VERB_LABEL, type BulkBatchOutcome } from "../../../../src/dashboard/app/commands/bulk-dispatch.js";
import { BulkCommandFeedback } from "../../../../src/dashboard/surfaces/queue/queue-toolbar.js";
import { bulkResultNotice } from "../../../../src/dashboard/surfaces/queue/queue-toolbar-model.js";
import { BulkRunCommandResponseSchema } from "../../../../src/rules/commands/commands.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const BULK_COMMAND_ID = "0f3b6d5a-2e5a-4b8f-9a4e-1c2d3e4f5a6b";
const runId = (seed: number): string => `1a000000-0000-4000-8000-${String(seed).padStart(12, "0")}`;

it("the review dialog speaks in the past about rows that were already gone when the batch was sent", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  try {
    const response = BulkRunCommandResponseSchema.parse({ state: "vector", bulkCommandId: BULK_COMMAND_ID, type: "cancel", requestedCount: 1,
      results: [{ runId: runId(1), commandId: "1f3b6d5a-2e5a-4b8f-9a4e-1c2d3e4f5a6b", outcome: "applied", replayed: false, detail: "cancelled" }] });
    const bulkOutcome: BulkBatchOutcome = { commandId: BULK_COMMAND_ID, plan: { verb: "cancel", label: "Cancel", eligible: [{ runId: runId(1), title: "Jordan Reyes", expectedVersion: 3 }], skipped: [], unavailable: [runId(7), runId(8)] },
      subjects: new Map([[runId(1), "Jordan Reyes"]]), response };
    await act(async () => root.render(createElement(BulkCommandFeedback, { bulkOutcome, reviewing: true, onReviewed: () => undefined, onSelectRun: () => undefined })));
    const text = (document.body.textContent ?? "").replace(/\s+/gu, " ");
    assert.ok(text.includes("2 selected rows were no longer on this day when this batch was sent, so nothing was sent for them"), text);
    assert.ok(text.includes(runId(7)) && text.includes(runId(8)), text);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("a stored result's unattempted rows say not attempted, never not offered", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  try {
    const response = BulkRunCommandResponseSchema.parse({ state: "vector", bulkCommandId: BULK_COMMAND_ID, type: "cancel", requestedCount: 2,
      results: [{ runId: runId(1), commandId: "1f3b6d5a-2e5a-4b8f-9a4e-1c2d3e4f5a6b", outcome: "errored", detail: "threw" }] });
    const bulkOutcome: BulkBatchOutcome = { commandId: BULK_COMMAND_ID, plan: { verb: "cancel", label: "Cancel", eligible: [], skipped: [{ runId: runId(2), title: "Casey Lin" }], skippedReason: "Not attempted", unavailable: [] },
      subjects: new Map([[runId(1), "Jordan Reyes"]]), response };
    await act(async () => root.render(createElement(BulkCommandFeedback, { bulkOutcome, reviewing: true, onReviewed: () => undefined, onSelectRun: () => undefined })));
    const text = (document.body.textContent ?? "").replace(/\s+/gu, " ");
    assert.ok(text.includes("Casey Lin") && text.includes("Not attempted") && !text.includes("Not offered"), text);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("shows a run with no known subject by its ID, and a refused batch by the served sentence", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  const show = async (response: unknown) => {
    const bulkOutcome: BulkBatchOutcome = { commandId: BULK_COMMAND_ID, plan: { verb: "cancel", label: "Cancel", eligible: [], skipped: [], unavailable: [] },
      subjects: new Map(), response: BulkRunCommandResponseSchema.parse(response) };
    await act(async () => root.render(createElement(BulkCommandFeedback, { bulkOutcome, reviewing: true, onReviewed: () => undefined, onSelectRun: () => undefined })));
    return document.querySelector("[data-queue-bulk-result]")?.textContent ?? "";
  };
  try {
    const listed = await show({ state: "vector", bulkCommandId: BULK_COMMAND_ID, type: "cancel", requestedCount: 1,
      results: [{ runId: runId(3), commandId: "1f3b6d5a-2e5a-4b8f-9a4e-1c2d3e4f5a6b", outcome: "applied", replayed: false, detail: "cancelled" }] });
    assert.ok(listed.includes(runId(3)), listed);
    const refused = await show({ state: "refused", code: "policy-refused", message: "Relay is pausing work to quit." });
    assert.equal(refused, "Relay is pausing work to quit.");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("names a sent run from the result's own subjects when no day row is served", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  try {
    const bulkOutcome: BulkBatchOutcome = { commandId: BULK_COMMAND_ID, plan: { verb: "cancel", label: "Cancel", eligible: [], skipped: [], unavailable: [] },
      subjects: new Map([[runId(4), "Morgan Vale"]]), response: BulkRunCommandResponseSchema.parse({ state: "vector", bulkCommandId: BULK_COMMAND_ID, type: "cancel", requestedCount: 1,
        results: [{ runId: runId(4), commandId: "1f3b6d5a-2e5a-4b8f-9a4e-1c2d3e4f5a6b", outcome: "applied", replayed: false, detail: "cancelled" }] }) };
    await act(async () => root.render(createElement(BulkCommandFeedback, { bulkOutcome, reviewing: true, onReviewed: () => undefined, onSelectRun: () => undefined })));
    const listed = document.querySelector("[data-queue-bulk-result]")?.textContent ?? "";
    assert.ok(listed.includes("Morgan Vale") && !listed.includes(runId(4)), listed);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("names the historical Resume verb when a stale saved selection is refused", () => {
  const message = "The saved selection is out of date.";
  const notice = bulkResultNotice({ commandId: BULK_COMMAND_ID, subjects: new Map(),
    plan: { verb: "resume", label: BULK_VERB_LABEL.resume, eligible: [], skipped: [], unavailable: [] },
    response: BulkRunCommandResponseSchema.parse({ state: "refused", code: "policy-refused", message }) });
  assert.equal(notice.title, "Resume: nothing was sent");
  assert.equal(notice.tone, "danger");
  assert.equal(notice.detail, message);
  assert.equal(notice.age, "now");
});

it("wraps the person and the reason of a result instead of cutting them", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  const reason = "The run could not be stopped because its browser had already sent the last page";
  const response = BulkRunCommandResponseSchema.parse({ state: "vector", bulkCommandId: BULK_COMMAND_ID, type: "cancel", requestedCount: 1,
    results: [{ runId: runId(1), commandId: "1f3b6d5a-2e5a-4b8f-9a4e-1c2d3e4f5a6b", outcome: "errored", detail: reason }] });
  const bulkOutcome: BulkBatchOutcome = { commandId: BULK_COMMAND_ID, plan: { verb: "cancel", label: "Cancel", eligible: [], skipped: [], unavailable: [] },
    subjects: new Map([[runId(1), "Jordan Reyes"]]), response };
  try {
    await act(async () => root.render(createElement(BulkCommandFeedback, { bulkOutcome, reviewing: true, onReviewed: () => undefined, onSelectRun: () => undefined })));
    const row = document.querySelector("[data-queue-bulk-result] button");
    assert.ok(row);
    assert.ok((row.textContent ?? "").includes(reason));
    const texts = [...row.children].slice(1);
    assert.equal(texts.length, 2);
    assert.equal(texts.some(text => text.classList.contains("truncate")), false);
    assert.equal([...row.classList].some(name => name.startsWith("h-")), false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
