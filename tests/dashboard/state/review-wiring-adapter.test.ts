// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { CommandExecutor } from "../../../src/dashboard/app/commands/command-executor.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { readRunReview } from "../../../src/dashboard/state/review-read.js";
import { verifyOcrReviewEffect } from "../../../src/dashboard/state/review-wiring-adapter.js";
import { ROW_REVISION_WAIT_MS } from "../../../src/dashboard/state/row-wait.js";
import { RunReview } from "../../../src/dashboard/surfaces/run-detail/review/review.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../src/models/dashboard/projection.js";
import { ocrReviewPageFixture } from "../../support/fixtures/dashboard/ocr-review.js";
import { SOURCE_RUN_ID } from "../../support/fixtures/ocr/source-pages.js";
import { ActorIdSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { OcrApprovedSnapshotSchema, ocrSnapshotDigest } from "../../../src/models/ocr/review.js";
import { OcrApprovalReferenceSchema } from "../../../src/models/workflows/ocr/result.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { CommandResultSchema } from "../../../src/rules/commands/commands.js";
import { parseCommand } from "../../../src/rules/commands/parse-command.js";
import { button, changeInput, detail, editorWorld, hostedReviewRow, mountEditorHost, parentRow, saveEdits, selection, stubEditorGlobals } from "../../support/helpers/dashboard/ocr-review-editor-world.js";

let root: Root | undefined;
beforeEach(stubEditorGlobals);
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("opens the exact stable record, retains operator focus on refresh, and retries a changed source image", async () => {
  let revision = 1;
  const fetchImage = vi.fn(async (source: string) => ({ url: `blob:${source}`, release: vi.fn() }));
  const client = { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(
    String(input).endsWith("/review") ? { section: "review", payload: ocrReviewPageFixture(SOURCE_RUN_ID, revision) } : detail(selection(revision))) }),
    fetchAuthenticatedResource: fetchImage };
  const record = ocrReviewPageFixture().ocr?.revision.records[1]; assert.ok(record);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const render = () => createElement(DashboardClientProvider, { client,
    children: createElement(RunReview, { selection: selection(revision), focus: { runId: SOURCE_RUN_ID, recordId: record.recordId } }) });
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.equal(document.activeElement?.closest<HTMLElement>("[data-review-record-id]")?.dataset.reviewRecordId, record.recordId));
  const cards = [...host.querySelectorAll<HTMLElement>("[data-review-record-id]")];
  assert.equal(cards.length, 2);
  const firstHeading = cards[0].querySelector<HTMLElement>("[data-ocr-review-heading]"); assert.ok(firstHeading);
  firstHeading.focus();
  const image = await vi.waitFor(() => {
    const loaded = cards[1].querySelector("img");
    assert.match(loaded?.getAttribute("src") ?? "", /^blob:.*revision=1$/u);
    assert.ok(loaded);
    return loaded;
  });
  await act(async () => image.dispatchEvent(new Event("error")));
  assert.match(cards[1].textContent ?? "", /Source page unavailable/u);
  revision = 2;
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.match(cards[1].querySelector("img")?.getAttribute("src") ?? "", /^blob:.*revision=2$/u));
  assert.ok(fetchImage.mock.calls.some(([source]) => {
    const target = new URL(source);
    return target.pathname.startsWith(`/api/v1/runs/${SOURCE_RUN_ID}/ocr/pages/`) && target.searchParams.get("revision") === "2";
  }));
  assert.equal(document.activeElement === firstHeading, true);
  assert.equal(host.querySelectorAll('input:not([disabled])').length, 0);
  assert.doesNotMatch(host.textContent ?? "", /Approved/u);
});

it("refuses foreign record focus and a mismatched detail revision without selecting another person", async () => {
  const selected = selection();
  let detailRevision = selected.row.rowRevision + 1;
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => {
    if (String(input).endsWith("/review")) { return Response.json({ section: "review", payload: ocrReviewPageFixture() }); }
    return Response.json({ ...detail(selected), rowRevision: detailRevision });
  } });
  await assert.rejects(readRunReview(client, selected, new AbortController().signal), /RUN_REVIEW_IDENTITY_MISMATCH/u);
  detailRevision = selected.row.rowRevision;
  const record = ocrReviewPageFixture().ocr?.revision.records[1]; assert.ok(record);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client,
    children: createElement(RunReview, { selection: selected, focus: { runId: RunIdSchema.parse("00000000-0000-4000-8000-000000000999"), recordId: record.recordId } }) })));
  await vi.waitFor(() => assert.match(host.textContent ?? "", /Record unavailable/u));
  assert.equal(host.querySelectorAll("[data-review-record-id]").length, 0);
});

it("focuses a newly selected run even when the same document record ID appears in both runs", async () => {
  let selected = selection();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(
    String(input).endsWith("/review") ? { section: "review", payload: ocrReviewPageFixture(selected.row.runId) } : detail(selected)) });
  const host = document.createElement("div"), outside = document.createElement("button"); document.body.append(host, outside); root = createRoot(host);
  const render = () => createElement(DashboardClientProvider, { client, children: createElement(RunReview, { selection: selected }) });
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.ok(document.activeElement?.hasAttribute("data-ocr-review-heading")));
  outside.focus();
  selected = { ...selected, row: QueueSurfaceWireSchema.parse({ ...selected.row, runId: "00000000-0000-4000-8000-000000000997" }) };
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.ok(document.activeElement?.hasAttribute("data-ocr-review-heading")));
});

const parentClient = (parent: ReturnType<typeof parentRow>) => createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(
  String(input).endsWith("/review") ? { section: "review", payload: ocrReviewPageFixture(SOURCE_RUN_ID) } : detail(parent)) });

it("opens the hosted OCR review a parent run serves under the OCR run's own identity", async () => {
  const parent = parentRow();
  const page = await readRunReview(parentClient(parent), parent, new AbortController().signal, [SOURCE_RUN_ID]);
  assert.equal(page.runId, SOURCE_RUN_ID);
});

it("refuses a review payload for a run the row neither is nor hosts", async () => {
  const parent = parentRow();
  await assert.rejects(readRunReview(parentClient(parent), parent, new AbortController().signal, ["00000000-0000-4000-8000-000000000995"]), /IDENTITY_MISMATCH/u);
  await assert.rejects(readRunReview(parentClient(parent), parent, new AbortController().signal), /IDENTITY_MISMATCH/u);
});

async function mountParentRecords(parent: ReturnType<typeof parentRow>, hosted: QueueSurfaceWire) {
  const world = editorWorld(false, true, { parent, lag: 0, surface: hosted });
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(world.Harness)));
  return host;
}

it("mounts the parent's Records view on the hosted OCR review named by the loaded day", async () => {
  const parent = parentRow();
  const host = await mountParentRecords(parent, hostedReviewRow(parent));
  await vi.waitFor(() => assert.equal(host.querySelectorAll("[data-review-record-id]").length, 2));
});

it.each(["inline", "without a served review section"] as const)("refuses the hosted review when the OCR child is %s", async reason => {
  const parent = parentRow();
  const hosted = hostedReviewRow(parent);
  assert.ok(hosted.parent);
  const candidate = QueueSurfaceWireSchema.parse({ ...hosted, ...(reason === "inline"
    ? { parent: { ...hosted.parent, visibility: "inline" } }
    : { availableSections: ["logs"] }) });
  const host = await mountParentRecords(parent, candidate);
  await vi.waitFor(() => assert.match(host.textContent ?? "", /Review unavailable\. Reload the page\./u));
  assert.equal(host.querySelectorAll("[data-review-record-id]").length, 0);
});

const mountEditor = (h: ReturnType<typeof editorWorld>) => mountEditorHost(h, host => (root = createRoot(host)));

it("does not offer Add record on an emergency-contact review", async () => {
  const host = await mountEditor(editorWorld());
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Add record"), false);
});

it("coalesces existing-record edits, confirms revision readback before approval and freezes approved inputs", async () => {
  const h = editorWorld(false, true, undefined, true), host = await mountEditor(h);
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Add record"), false);
  await act(async () => {
    changeInput(host, "contact.name", "Draft"); changeInput(host, "contact.name", "Edited Contact");
    changeInput(host, "employee.employeeId", "10800000");
  });
  assert.equal(button(host, "Approve records").disabled, true);
  await saveEdits();
  assert.equal(h.commands.length, 1);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Edited Contact");
  const request = h.commands[0]; assert.ok(request.family === "ocr-review" && request.type === "correct-ocr-record");
  assert.equal(request.payload.assertedEid, "10800000");
  assert.equal(request.payload.fields.answers.find(answer => answer.path === "contact.name")?.state, "read");
  const second = host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]; assert.ok(second);
  assert.equal(second.disabled, false);
  await act(async () => second.click());
  assert.equal(second.getAttribute("aria-checked"), "false");
  assert.equal(button(host, "Approve records").disabled, true);
  await saveEdits();
  assert.equal(h.commands.length, 2);
  assert.equal(button(host, "Approve records").disabled, false);
  await act(async () => button(host, "Approve records").click());
  assert.equal(h.commands.length, 3);
  assert.equal(host.querySelectorAll("input").length, 0);
  assert.equal(h.page().ocr?.approvedSnapshots[0].records.length, 1);
});

it("retains an uncertain save across remount and checks its original command without sending it again", async () => {
  const h = editorWorld(true, false); let host = await mountEditor(h);
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Approve records"), false);
  await act(async () => changeInput(host, "contact.name", "Retained Edit"));
  await saveEdits();
  assert.ok(button(host, "Check result"));
  assert.equal(h.commands.length, 1);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, true);
  await act(async () => root?.unmount()); root = undefined; host.remove();
  host = await mountEditor(h);
  await saveEdits();
  assert.ok(button(host, "Check result"));
  await act(async () => button(host, "Check result").click());
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
  assert.equal(h.commands.length, 1);
  await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 2); });
  assert.equal(h.dayRefreshes(), 0);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Retained Edit");
});

it.each([
  { recorded: "a server-stamped requestedAt", requestedBy: undefined, confirmed: true },
  { recorded: "another operator's intent", requestedBy: ActorIdSchema.parse("another-operator"), confirmed: false },
])("confirms a lost-reply save on Check result only when the recorded command carries $recorded with the same intent", async ({ requestedBy, confirmed }) => {
  const h = editorWorld(true, false), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Lost Reply Edit")); await saveEdits();
  assert.ok(button(host, "Check result"));
  h.recordedLookup("mismatched-request");
  const lookup = h.client.ocrCommandResult.bind(h.client);
  vi.spyOn(h.client, "ocrCommandResult").mockImplementation(async (...args) => {
    const recorded = await lookup(...args);
    return recorded.state === "recorded" && requestedBy !== undefined ? { ...recorded, request: { ...recorded.request, requestedBy } } : recorded;
  });
  await act(async () => button(host, "Check result").click()); await saveEdits();
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Check result"), !confirmed);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, !confirmed);
  assert.equal(h.commands.length, 1);
});

it("recovers a superseded uncertain save through historical proof and explicit draft discard without redispatch", async () => {
  const h = editorWorld(true); let host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Retained Original Edit")); await saveEdits();
  assert.equal(h.page().ocr?.revision.revision, 2);
  const original = h.commands[0];
  await act(async () => h.externalChange({ "contact.name": "Later Native Edit" }));
  assert.equal(h.page().ocr?.revision.revision, 3);
  await act(async () => button(host, "Check result").click()); await saveEdits();
  assert.ok(button(host, "Discard local changes"));
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Check result"), false);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Retained Original Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, true);
  assert.equal(button(host, "Approve records").disabled, true);
  assert.equal(h.commands.length, 1);
  await act(async () => root?.unmount()); root = undefined; host.remove(); host = await mountEditor(h);
  await saveEdits();
  assert.ok(button(host, "Discard local changes"));
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Retained Original Edit");
  assert.deepEqual(h.executor.retainedAttempts()[0].request, original);
  await act(async () => button(host, "Discard local changes").click()); await saveEdits();
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Later Native Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
  assert.equal(h.commands.length, 1);
  await act(async () => changeInput(host, "contact.name", "Deliberate New Edit")); await saveEdits();
  assert.equal(h.commands.length, 2);
  assert.notEqual(h.commands[1].commandId, original.commandId);
  assert.ok(h.commands[1].family === "ocr-review");
  assert.equal(h.commands[1].target.expectedRevision, 3);
  assert.equal(h.commands.filter(request => request.commandId === original.commandId).length, 1);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Deliberate New Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
});

it.each(["missing", "mismatched-result"] as const)("keeps a superseded save uncertain when its recorded command is %s", async mode => {
  const h = editorWorld(true), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Unproven Edit")); await saveEdits();
  await act(async () => h.externalChange({ "contact.name": "Later Native Edit" }));
  h.recordedLookup(mode);
  await act(async () => button(host, "Check result").click()); await saveEdits();
  assert.ok(button(host, "Check result"));
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Discard local changes"), false);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Unproven Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, true);
  assert.equal(h.commands.length, 1);
  await act(async () => root?.unmount()); root = undefined; host.remove();
  const reopened = await mountEditor(h); await saveEdits();
  assert.ok(button(reopened, "Check result"));
  assert.equal(h.commands.length, 1);
});

it("keeps zero selections editable and restores only the records selected at footer Discard", async () => {
  const h = editorWorld(false, true, undefined, true), host = await mountEditor(h);
  await act(async () => changeInput(host, "employee.employeeId", "10800000")); await saveEdits();
  const selections = () => [...host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
  await act(async () => selections()[1].click()); await saveEdits();
  await act(async () => selections()[0].click()); await saveEdits();
  assert.equal(button(host, "Approve records").disabled, true);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
  await act(async () => selections()[0].click()); await saveEdits();
  await act(async () => button(host, "Discard").click()); await saveEdits();
  assert.equal(host.querySelectorAll("input").length, 0);
  const cards = host.querySelector('[aria-label="Record review cards"]'); assert.ok(cards);
  await act(async () => cards.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true })));
  await saveEdits();
  assert.equal(selections()[0].getAttribute("aria-checked"), "true");
  assert.equal(selections()[1].getAttribute("aria-checked"), "false");
  assert.equal(button(host, "Approve records").disabled, false);
  assert.deepEqual(h.commands.map(request => request.type), ["correct-ocr-record", "discard-ocr-record", "discard-ocr-record", "restore-ocr-record", "discard-ocr-record", "restore-ocr-record"]);
});

it("drops the closed review's empty draft and its undo state after Discard settles", async () => {
  const h = editorWorld(); let host = await mountEditor(h);
  await act(async () => button(host, "Discard").click());
  await saveEdits(); await saveEdits();
  assert.equal(host.querySelectorAll("input").length, 0);
  const commands = h.commands.length;
  assert.ok(commands > 0);
  await act(async () => root?.unmount()); root = undefined; host.remove();

  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(h.Harness)));
  const cards = host.querySelector('[aria-label="Record review cards"]'); assert.ok(cards);
  await act(async () => cards.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true })));
  await saveEdits();
  assert.equal(h.commands.length, commands);
  const selections = [...host.querySelectorAll('[role="checkbox"]')];
  assert.ok(selections.length > 0);
  assert.ok(selections.every(selection => selection.getAttribute("aria-checked") === "false"));
});

it("starts a new draft from a refreshed review after an earlier save has settled", async () => {
  const h = editorWorld(), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "First Edit")); await saveEdits();
  await act(async () => h.externalChange());
  await act(async () => changeInput(host, "contact.name", "Current Edit")); await saveEdits();
  assert.equal(h.commands.length, 2);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Current Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
});

it("holds selection and approval closed until the displayed revision reaches confirmed native readback", async () => {
  const h = editorWorld(), host = await mountEditor(h);
  h.pauseRefresh();
  const second = host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]; assert.ok(second);
  await act(async () => second.click()); await saveEdits();
  assert.equal(h.commands.length, 1);
  assert.equal(second.disabled, true);
  assert.equal(button(host, "Approve records").disabled, true);
  await act(async () => second.click()); await saveEdits();
  assert.equal(h.commands.length, 1);
  await act(async () => h.resumeRefresh());
  assert.equal(second.getAttribute("aria-checked"), "false");
  assert.equal(second.disabled, false);
});

it("retains draft text and refuses automatic rebasing when another review revision wins", async () => {
  const h = editorWorld(), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Unsent Draft"));
  await act(async () => h.externalChange());
  await saveEdits();
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, true);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Unsent Draft");
  assert.equal(h.commands.length, 0);
  assert.equal(button(host, "Approve records").disabled, true);
});

it("keeps another client and person epoch separate from a retained uncertain edit on the same run ID", async () => {
  const first = editorWorld(true); let host = await mountEditor(first);
  await act(async () => changeInput(host, "contact.name", "Earlier Session"));
  await saveEdits(); assert.ok(button(host, "Check result"));
  await act(async () => root?.unmount()); root = undefined; host.remove();
  const next = editorWorld(); host = await mountEditor(next);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
  assert.notEqual(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Earlier Session");
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Check result"), false);
  assert.equal(first.commands.length, 1); assert.equal(next.commands.length, 0);
});

function approvalWorld(recorded: (request: ReturnType<typeof parseCommand>) => unknown, refreshHeld?: Promise<void>) {
  const commandId = "00000000-0000-4000-8000-000000000701", page = ocrReviewPageFixture(), review = page.ocr; assert.ok(review);
  const [first] = review.revision.records; assert.ok(first);
  const ready = { ...first, assertedEid: "10800000", fields: { ...first.fields, blockingPaths: [] } };
  const snapshot = OcrApprovedSnapshotSchema.parse({ snapshotId: commandId, sourceRunId: SOURCE_RUN_ID, revision: review.revision.revision, reviewDigest: review.digest,
    selectedRecordIds: [ready.recordId], records: [ready], approvedBy: "local-operator", approvedAt: "2026-12-07T05:45:22.000Z" });
  const request = parseCommand({ commandId, requestedAt: "2026-12-07T05:45:21.400Z", requestedBy: "local-operator", source: "dashboard", family: "gate", type: "resolve-gate",
    target: { runId: SOURCE_RUN_ID, gateId: "approve-records", expectedVersion: 3 },
    payload: { result: { schemaHash: deriveSchemaHash(OcrApprovalReferenceSchema, "output"), value: { snapshotId: commandId, sourceRunId: SOURCE_RUN_ID, revision: snapshot.revision, digest: ocrSnapshotDigest(snapshot) } },
      ocrApproval: { expectedRevision: snapshot.revision, reviewDigest: review.digest, selectedRecordIds: snapshot.selectedRecordIds } } });
  const result = CommandResultSchema.parse({ state: "applied", commandId, affectedTargets: [{ family: "gate", runId: SOURCE_RUN_ID, gateId: "approve-records" }, { family: "run", runId: SOURCE_RUN_ID }] });
  const posts: string[] = [], reviewTabs: boolean[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (input, init) => {
    const path = new URL(String(input)).pathname, slotted = new Headers(init?.headers).get("x-relay-tab") !== null;
    if (init?.method === "POST") { posts.push(path); return Response.json(result); }
    if (!path.endsWith("/review")) return Response.json({ state: "recorded", request: recorded(request), result });
    reviewTabs.push(slotted);
    if (slotted) await refreshHeld;
    return Response.json({ section: "review", payload: { ...page, ocr: { ...review, approvedSnapshots: [snapshot] } } });
  } });
  return { client, request, posts, reviewTabs };
}
const approvalReadback = (recorded: (request: ReturnType<typeof parseCommand>) => unknown) => { const world = approvalWorld(recorded); return verifyOcrReviewEffect(world.client, world.request); };

it.each([
  { recorded: "the BFF's own requestedAt", state: "matched", stamp: (request: ReturnType<typeof parseCommand>) => ({ ...request, requestedAt: "2026-12-07T05:45:22.000Z" }) },
  { recorded: "a different gate target", state: "mismatch", stamp: (request: ReturnType<typeof parseCommand>) => ({ ...request, requestedAt: "2026-12-07T05:45:22.000Z",
    target: { runId: SOURCE_RUN_ID, gateId: "approve-records", expectedVersion: 4 } }) },
])("confirms an applied OCR approval whose recorded command carries $recorded only when every intent field matches", async ({ state, stamp }) => {
  assert.equal((await approvalReadback(stamp)).state, state);
});

it("confirms an OCR approval with one POST while the review pane's refresh of the same section is still held", async () => {
  let release = (): void => undefined;
  const world = approvalWorld(request => ({ ...request, requestedAt: "2026-12-07T05:45:22.000Z" }), new Promise<void>(resolve => { release = resolve; }));
  const scope = { actorId: world.request.requestedBy, client: world.client, authority: {}, dayRequest: {} };
  const refresh = world.client.runSection(SOURCE_RUN_ID, "review");
  const outcome = await new CommandExecutor(() => scope).execute(world.request, { scope, readback: input => verifyOcrReviewEffect(world.client, input) });
  assert.equal(outcome.kind, "confirmed");
  release();
  assert.equal((await refresh).section, "review");
  assert.equal(world.posts.length, 1);
  assert.deepEqual(world.reviewTabs, [true, false]);
});
