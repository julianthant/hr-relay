// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { createDashboardClient, DashboardClientError } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { RunReview } from "../../../src/dashboard/surfaces/run-detail/review/review.js";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { ocrReviewPageFixture } from "../../support/fixtures/dashboard/ocr-review.js";
import { SOURCE_RUN_ID } from "../../support/fixtures/ocr/source-pages.js";
import { button, changeInput, detail, editorWorld, hostedReviewRow, mountEditorHost, parentRow, saveEdits, stubEditorGlobals } from "../../support/helpers/dashboard/ocr-review-editor-world.js";

let root: Root | undefined;
beforeEach(stubEditorGlobals);
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function failingReads(h: ReturnType<typeof editorWorld>) {
  const served = h.client.runSection.bind(h.client);
  const reads = { failing: true, count: 0 };
  vi.spyOn(h.client, "runSection").mockImplementation(async (...args: Parameters<typeof served>) => {
    reads.count++;
    if (reads.failing) throw new Error("fixture review read failed");
    return served(...args);
  });
  return reads;
}

const nameInput = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[name="contact.name"]');

it("loads the review on Retry after the first read failed", async () => {
  const h = editorWorld();
  const reads = failingReads(h);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(h.Harness)));
  await vi.waitFor(() => assert.match(host.textContent ?? "", /Could not load review/u));
  const before = reads.count;
  reads.failing = false;
  await act(async () => button(host, "Retry").click());
  await vi.waitFor(() => assert.ok(nameInput(host)));
  assert.equal(reads.count, before + 1);
  assert.doesNotMatch(host.textContent ?? "", /Could not load review/u);
  assert.equal(h.commands.length, 0);
});

it("keeps the shown review and an unconfirmed edit on Check result after a failed refresh, and sends nothing again", async () => {
  const h = editorWorld(true, false);
  const host = await mountEditorHost(h, target => (root = createRoot(target)));
  await act(async () => changeInput(host, "contact.name", "Retained Edit"));
  await saveEdits();
  assert.ok(button(host, "Check result"));
  const reads = failingReads(h);
  await act(async () => h.externalChange({ "contact.name": "Later Edit" }));
  await vi.waitFor(() => assert.match(host.textContent ?? "", /Could not refresh review/u));
  assert.ok(button(host, "Check result"));
  assert.equal(nameInput(host)?.value, "Retained Edit");
  assert.equal(nameInput(host)?.disabled, true);
  assert.equal(host.querySelectorAll('[aria-label="Record selection"] [role="checkbox"]').length, 0);
  assert.equal(host.querySelectorAll('[aria-haspopup="listbox"]').length, 0);
  assert.match(host.textContent ?? "", /Record 1 · Selected/u);
  assert.equal(host.querySelector<HTMLElement>('[data-ocr-review-heading][role="heading"]')?.tabIndex, 0);
  const before = reads.count;
  reads.failing = false;
  await act(async () => button(host, "Check result").click());
  await saveEdits();
  assert.ok(reads.count > before);
  assert.ok(button(host, "Discard local changes"));
  assert.ok(host.querySelector('button[aria-label="Retry"]') === null);
  assert.equal([...host.querySelectorAll("button")].some(candidate => candidate.textContent === "Retry"), false);
  assert.equal(nameInput(host)?.value, "Retained Edit");
  assert.equal(h.commands.length, 1);
});

it("marks only the changed relationship while a save reply is lost", async () => {
  const h = editorWorld(true, false);
  const host = await mountEditorHost(h, target => (root = createRoot(target)));
  const relationship = host.querySelector<HTMLButtonElement>('button[aria-label="Relationship"]');
  assert.ok(relationship);
  await act(async () => relationship.click());
  const sibling = document.querySelector<HTMLElement>('[data-slot="select-content"][data-open] [role="option"][data-value="Sibling"]');
  assert.ok(sibling);
  await act(async () => {
    sibling.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    sibling.click();
    await vi.advanceTimersByTimeAsync(30);
  });
  await saveEdits();
  assert.ok(button(host, "Check result"));
  const labels = [...host.querySelectorAll("dt")].filter(label => label.textContent?.startsWith("Relationship"));
  assert.deepEqual(labels.map(label => [label.textContent, label.nextElementSibling?.textContent]), [
    ["RelationshipEdited", "Sibling"],
    ["Relationship", "Spouse"],
  ]);
  assert.equal(h.commands.length, 1);
});

it("names a deleted run and offers no Retry", async () => {
  const h = editorWorld();
  vi.spyOn(h.client, "runSection").mockRejectedValue(new DashboardClientError({ kind: "http", status: 404, code: "TARGET_NOT_FOUND", message: "fixture" }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(h.Harness)));
  await vi.waitFor(() => assert.match(host.textContent ?? "", /This run no longer exists\./u));
  assert.equal([...host.querySelectorAll("button")].some(candidate => candidate.textContent === "Retry"), false);
});

it("offers no Retry when the dashboard client refuses the review of another run", async () => {
  const parent = parentRow();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(
    String(input).endsWith("/review") ? { section: "review", payload: ocrReviewPageFixture(SOURCE_RUN_ID) } : detail(parent)) });
  await assert.rejects(client.runSection(parent.row.runId, "review"), /RUN_SECTION_IDENTITY_MISMATCH/u);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(RunReview, { selection: parent }) })));
  await vi.waitFor(() => assert.match(host.textContent ?? "", /This run has no review to show\./u));
  assert.equal([...host.querySelectorAll("button")].some(candidate => candidate.textContent === "Retry"), false);
});

it("offers no Retry before the scan publishes its reading, and shows the review once the scan row changes", async () => {
  const parent = parentRow(), scan = hostedReviewRow(parent);
  const hosted = { parent, lag: 0, surface: QueueSurfaceWireSchema.parse({ ...scan, availableSections: ["logs"] }) };
  const h = editorWorld(false, true, hosted);
  const refusing = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json(
    { state: "error", code: "SECTION_UNAVAILABLE", message: "OCR review has no published source reading", retryable: false }, { status: 409 }) });
  const section = vi.spyOn(h.client, "runSection").mockImplementation((...args) => refusing.runSection(...args));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(h.Harness)));
  await vi.waitFor(() => assert.match(host.textContent ?? "", /This run has no review to show\./u));
  assert.equal([...host.querySelectorAll("button")].some(candidate => candidate.textContent === "Retry"), false);
  section.mockRestore();
  hosted.surface = scan;
  await act(async () => h.externalChange());
  await vi.waitFor(() => assert.equal(host.querySelectorAll("[data-review-record-id]").length, 2));
  assert.doesNotMatch(host.textContent ?? "", /This run has no review to show/u);
});

it("offers no Retry for a run whose detail offers no review", async () => {
  const parent = parentRow();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(String(input).endsWith("/review")
    ? { section: "review", payload: ocrReviewPageFixture(parent.row.runId) } : { ...detail(parent), availableSections: ["logs"] }) });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(RunReview, { selection: parent }) })));
  await vi.waitFor(() => assert.match(host.textContent ?? "", /This run has no review to show\./u));
  assert.equal([...host.querySelectorAll("button")].some(candidate => candidate.textContent === "Retry"), false);
});

it("keeps Retry while the run is ahead of its row, and shows the review once the row arrives", async () => {
  let shown = parentRow(1);
  const ahead = parentRow(2);
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(
    String(input).endsWith("/review") ? { section: "review", payload: ocrReviewPageFixture(ahead.row.runId) } : detail(ahead)) });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = () => createElement(DashboardClientProvider, { client, children: createElement(RunReview, { selection: shown }) });
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.ok(button(host, "Retry")));
  assert.match(host.textContent ?? "", /Could not load review/u);
  shown = ahead;
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.equal(host.querySelectorAll("[data-review-record-id]").length, 2));
});
