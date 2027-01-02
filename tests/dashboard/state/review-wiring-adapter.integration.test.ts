// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID, webcrypto } from "node:crypto";
import { PDFDocument } from "@cantoo/pdf-lib";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardErrorReportSchema, type DashboardErrorReport } from "../../../src/models/events/debug-report.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  await world.cleanup();
}, 60_000);

type Relay = Awaited<ReturnType<typeof world.open>>;
type Half = "detail" | "review";
type HeldRead = Readonly<{ signal: AbortSignal; answer: PromiseWithResolvers<"refuse" | "serve"> }>;

const OPERATOR_WORK = /^\/api\/v1\/(?:commands|start-plans|rerun-warnings|preflight\/rerun|intake|ocr|workbooks)(?:\/|$)/u;
const dialog = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(node => node.textContent?.includes("Review records")) ?? null;
const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const records = () => dialog()?.querySelector('section[aria-label="OCR records"]');
const alerts = () => [...dialog()?.querySelectorAll('[role="alert"]') ?? []].map(node => node.textContent);

async function parkedManualReview(relay: Relay) {
  vi.stubGlobal("crypto", webcrypto);
  await relay.client.readProfileSession();
  const roster = await relay.importSpreadsheet({ name: randomUUID(), sheet: "People", fields: ["eid", "fullName"], rows: [["10800001", "Example, Manual"]] });
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.addPage([100, 200]);
  const fileName = "Contacts.pdf";
  const { artifact } = await relay.client.uploadOcrSource({ fileName, bytes: await pdf.save() });
  const parent = await relay.start("emergency-contact", { document: artifact, fileName, readingId: randomUUID(), roster: null,
    reading: { kind: "subscription" }, extractWithOcr: false, onbaseFiling: "skip" }, { workbookReferences: [roster] });
  const owner = await relay.waitFor(() => relay.stored.parkedReview(parent), "the manual review at its gate");
  const stored = async () => {
    const section = await relay.client.runSection(owner, "review");
    assert.ok(section.section === "review" && section.payload.ocr);
    return { revision: section.payload.ocr.revision, parked: relay.stored.parkedReview(parent), answers: relay.stored.gateAnswers(owner),
      attempts: relay.stored.writeAttempts(), intents: relay.stored.writeIntents() };
  };
  return { parent, stored };
}

async function hold(reads: HeldRead[], signal: AbortSignal | null | undefined) {
  assert.ok(signal);
  const answer = Promise.withResolvers<"refuse" | "serve">();
  signal.addEventListener("abort", () => answer.reject(signal.reason), { once: true });
  reads.push({ signal, answer });
  return answer.promise;
}

function holdReviewReads(relay: Relay, parent: string) {
  const reads: Record<Half, HeldRead[]> = { detail: [], review: [] };
  const halves = new Map<string, Half>([[`/api/v1/runs/${parent}`, "detail"], [`/api/v1/runs/${parent}/review`, "review"]]);
  const reports: DashboardErrorReport[] = [];
  const blocked: string[] = [];
  const client = createDashboardClient({ baseUrl: relay.origin, surface: () => "queue", fetchImpl: async (url, init) => {
    const { pathname } = new URL(url);
    const method = init?.method ?? "GET";
    if (method !== "GET" && OPERATOR_WORK.test(pathname)) {
      blocked.push(`${method} ${pathname}`);
      throw new Error(`Blocked before dispatch: ${method} ${pathname}`);
    }
    if (pathname === "/api/v1/debug/errors" && typeof init?.body === "string") reports.push(DashboardErrorReportSchema.parse(JSON.parse(init.body)));
    const half = halves.get(pathname);
    if (half !== undefined && await hold(reads[half], init?.signal) === "refuse") {
      return Response.json({ state: "error", code: "INTERNAL_FAILURE", message: "Synthetic review read failure", retryable: false }, { status: 500 });
    }
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    return fetch(url, { ...init, headers });
  } });
  const counts = () => [reads.detail.length, reads.review.length];
  const pairAfter = (seen: number) => relay.waitFor(() => {
    const detail = reads.detail.at(-1), review = reads.review.at(-1);
    return detail && review && reads.detail.length > seen && reads.review.length > seen ? { detail, review } : undefined;
  }, "both review reads to start");
  const diagnostics = () => reports.filter(({ route }) => /^(?:\/api\/v1\/runs$|client:run)/u.test(route)).map(({ code, status }) => ({ code, status }));
  return { client, blocked, counts, pairAfter, diagnostics };
}

const aborted = (pair: Record<Half, HeldRead>) => [pair.detail.signal.aborted, pair.review.signal.aborted];

async function reopenRecords(relay: Relay) {
  await relay.press(logs, /^More actions$/u);
  const item = await relay.waitFor(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find(node => /^Records \(\d+\)$/u.test(node.textContent ?? "")), "the Records menu item");
  await act(async () => { item.click(); });
}

it.each([
  { failing: "detail", pending: "review" },
  { failing: "review", pending: "detail" },
] as const)("cancels the pending $pending read when the $failing read fails, and Retry opens the records", async ({ failing, pending }) => {
  const relay = await world.open();
  const { parent, stored } = await parkedManualReview(relay);
  const before = await stored();
  const held = holdReviewReads(relay, parent);
  const failure = [{ code: "INTERNAL_FAILURE", status: 500 }];

  window.history.replaceState(null, "", `/?day=${systemClock.todayLocal()}&run=${parent}&section=review`);
  await screen.mountSurface(held.client, createElement(DashboardApp));
  await loadLazyPages();
  const first = await held.pairAfter(0);
  const [opened] = held.counts();
  const view = dialog();
  assert.ok(view);
  assert.deepEqual(aborted(first), [false, false]);

  await act(async () => { first[failing].answer.resolve("refuse"); });
  await relay.waitFor(() => alerts().length > 0 || undefined, "the failed review");
  assert.match(alerts().join("\n"), /^Could not load review/u);
  assert.deepEqual(held.counts(), [opened, opened], "the same review is still open on its first pair of reads");
  assert.equal(first[pending].signal.aborted, true, `the failed ${failing} read leaves the ${pending} read running`);
  await relay.waitFor(() => held.diagnostics().length > 0 || undefined, "the failure diagnostic");
  assert.equal(alerts().length, 1);
  assert.match(alerts().join("\n"), /^Could not load review/u);
  assert.ok(dialog() === view);

  await relay.press(dialog, /^Retry$/u);
  const second = await held.pairAfter(opened);
  assert.deepEqual(held.counts(), [opened + 1, opened + 1]);
  assert.deepEqual(aborted(second), [false, false]);
  await act(async () => {
    second.detail.answer.resolve("serve");
    second.review.answer.resolve("serve");
  });
  await relay.waitFor(records, "the recovered records");
  assert.deepEqual(alerts(), []);
  assert.equal(dialog()?.querySelectorAll("[data-review-record-id]").length, before.revision.records.length);
  assert.ok(dialog() === view);
  assert.deepEqual(held.diagnostics(), failure);

  await relay.press(dialog, /^Close$/u);
  await relay.waitFor(() => dialog() === null || undefined, "the closed review");
  await reopenRecords(relay);
  const third = await held.pairAfter(opened + 1);
  assert.deepEqual(aborted(third), [false, false]);
  await relay.press(dialog, /^Close$/u);
  await relay.waitFor(() => dialog() === null || undefined, "the review closed during its reads");
  assert.deepEqual(aborted(third), [true, true]);
  assert.deepEqual(held.counts(), [opened + 2, opened + 2]);
  assert.ok(logs());

  assert.deepEqual(held.diagnostics(), failure);
  assert.deepEqual(held.blocked, []);
  assert.deepEqual(await stored(), before);
  assert.deepEqual([before.answers, before.attempts, before.intents], [[], [], 0]);
}, 180_000);
