import { randomUUID } from "node:crypto";
import { CommandResultSchema } from "../../src/rules/commands/commands.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint } from "../../src/models/config/settings.js";
import { seededRequestOver } from "../support/helpers/dashboard/served-fixtures/seeded-scripted-executor.js";
import type { Page, TestInfo } from "@playwright/test";
import { DashboardStreamEnvelopeSchema, type DashboardStreamEnvelope, type StreamRow } from "../../src/models/dashboard/subscription.js";
import type { DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { SEEDED_DAY, SEEDED_NOW, type SeededServer } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import { expect } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

const LIFECYCLE_POLL = "/api/v1/application-lifecycle";
const QUIET_MS = 1_000;

export function watchRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith("/api/") && !pathname.startsWith("/events/")) return;
    if (pathname === LIFECYCLE_POLL) return;
    seen.push(`${request.method()} ${pathname.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "{id}")}`);
  });
  return seen;
}

export async function quiet(page: Page, seen: readonly string[], windowMs = QUIET_MS): Promise<void> {
  for (let count = -1; count !== seen.length;) {
    count = seen.length;
    await page.waitForTimeout(windowMs);
  }
}

export type RunEvent = "run starting" | "run starting, its row not yet reconciled" | "step finishing" | "gate parking";
export type View = "queue only" | "that run open" | "another run open";

export const PARKED = "Review";

const seededRun = (key: string) => (server: SeededServer): string => {
  const runId = server.runIds[key];
  if (runId === undefined) throw new Error(`Missing seeded run: ${key}`);
  return runId;
};
export const EVENTS: Record<RunEvent, { shows?: string; run(server: SeededServer): string; fire(server: SeededServer): string }> = {
  "run starting": { run: seededRun("queuedRun"), fire: server => server.drive.startQueuedRun() },
  "run starting, its row not yet reconciled": { run: seededRun("queuedRun"), fire: server => server.drive.startQueuedRunAheadOfItsRow() },
  "step finishing": { shows: "2 of 4", run: seededRun("runningRun"), fire: server => server.drive.finishRunningStep() },
  "gate parking": { shows: PARKED, run: seededRun("runningRun"), fire: server => server.drive.parkRunningRunAtGate() },
};

export const STREAM = "GET /events/v1";

const NONE: Record<View, readonly string[]> = { "queue only": [], "that run open": [], "another run open": [] };
export const BASELINE: Record<RunEvent, Partial<Record<View, readonly string[]>>> = {
  "run starting": NONE,
  "run starting, its row not yet reconciled": NONE,
  "step finishing": NONE,
  "gate parking": NONE,
};

export async function openView(dashboard: DashboardPage, view: View, eventRun: string): Promise<void> {
  await dashboard.open();
  if (view === "that run open") await dashboard.openRun(eventRun);
  if (view === "another run open") await dashboard.openRun(dashboard.runId("doneRun"));
}
export async function unreadCount(page: Page): Promise<number> {
  const label = await page.getByRole("button", { name: /^Notifications, \d+ unread$/u }).getAttribute("aria-label") ?? "";
  return Number(/(\d+) unread/u.exec(label)?.[1] ?? Number.NaN);
}

export const DECLARED_GATE_BASELINE: Partial<Record<View, readonly string[]>> = {
  "queue only": [],
  "that run open": [],
};

export function watchRequestsWithQuery(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", request => {
    const { pathname, search } = new URL(request.url());
    if ((!pathname.startsWith("/api/") && !pathname.startsWith("/events/")) || pathname === LIFECYCLE_POLL) return;
    seen.push(`${request.method()} ${pathname}${search}`);
  });
  return seen;
}

export const ROW_WAIT_AND_MARGIN_MS = 6_500;

const PRE_CHANGE = { stream: 1, day: 0 };
export const ANSWERED_GATE = { stream: PRE_CHANGE.stream - 1, day: PRE_CHANGE.day };
interface Received { readonly envelope: DashboardStreamEnvelope; readonly at: number }

async function openRunTopic(headers: Record<string, string>, baseUrl: string, runId: string) {
  return openStream(headers, baseUrl, `dashboard-day:${SEEDED_DAY},run:${runId}`);
}

async function openStream(headers: Record<string, string>, baseUrl: string, topics: string) {
  const controller = new AbortController();
  const openedAt = performance.now();
  const response = await fetch(`${baseUrl}/events/v1?topics=${topics}`, { headers, signal: controller.signal });
  expect(response.status, "the stream's topics are served").toBe(200);
  const body = response.body;
  if (body === null) throw new Error("the run topic stream has no body");
  const received: Received[] = [];
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      const reader = body.getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        buffer += decoder.decode(chunk.value, { stream: true });
        buffer = consumeEvents(buffer, received);
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  })();
  return { openedAt, received, close: () => controller.abort() };
}

async function streamQuiet(page: Page, received: readonly Received[]): Promise<void> {
  for (let count = -1; count !== received.length;) {
    count = received.length;
    await page.waitForTimeout(QUIET_MS);
  }
}

function shapeOf({ envelope }: Received): string {
  if (envelope.type !== "change" && envelope.type !== "snapshot") return envelope.type;
  const day = envelope.type === "change" && envelope.day !== undefined ? "+day" : "";
  return `${envelope.type}${day}[${envelope.rows.flatMap(row => row.model === "run-panel" ? [row.value.state] : []).join(",")}]`;
}

function recordMs(testInfo: TestInfo, type: string, ms: number): void {
  testInfo.annotations.push({ type, description: `${ms.toFixed(1)} ms` });
  console.log(`${testInfo.title} :: ${type} = ${ms.toFixed(1)} ms`);
}

export type TopicView = "that run on the topic" | "another run on the topic";

export const TOPIC_BASELINE: Partial<Record<RunEvent, Record<TopicView, readonly string[]>>> = {
  "run starting": {
    "that run on the topic": ["change[available]", "snapshot[available]"],
    "another run on the topic": ["snapshot[available]"],
  },
  "step finishing": {
    "that run on the topic": ["change[available]", "change+day[available]"],
    "another run on the topic": ["change+day[]"],
  },
  "gate parking": {
    "that run on the topic": ["change[available]", "snapshot[available]"],
    "another run on the topic": ["snapshot[available]"],
  },
};

export const SETTING_SAVES: Record<string, readonly string[]> = {
  Animations: ["POST /api/v1/commands"],
  "Prevent sleep while running": ["POST /api/v1/commands"],
};
type SettingsRow = Extract<StreamRow, { model: "settings" }>;
const settingsRowsOf = (received: readonly Received[]): SettingsRow[] => received.flatMap(({ envelope }) =>
  envelope.type === "change" || envelope.type === "snapshot" ? envelope.rows.filter((row): row is SettingsRow => row.model === "settings") : []);
const settingsRows = (received: readonly Received[]): number => settingsRowsOf(received).length;

function consumeEvents(buffer: string, received: Received[]) {
  for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
    const data = buffer.slice(0, end).split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n");
    buffer = buffer.slice(end + 2);
    if (data !== "") received.push({ envelope: DashboardStreamEnvelopeSchema.parse(JSON.parse(data)), at: performance.now() });
  }
  return buffer;
}

interface LiveView { dashboard: DashboardPage; page: Page; seeded: SeededServer }

export async function checkTopic({ dashboard, page, seeded }: LiveView, event: RunEvent, view: TopicView, testInfo: TestInfo) {
  const eventRun = EVENTS[event].run(seeded);
  const topicRun = view === "that run on the topic" ? eventRun : dashboard.runId("doneRun");
  const pageStream = page.waitForRequest(request => new URL(request.url()).pathname === "/events/v1");
  await dashboard.open();
  const stream = await openRunTopic(await (await pageStream).allHeaders(), seeded.baseUrl, topicRun);
  await expect.poll(() => stream.received.some(({ envelope }) => envelope.type === "snapshot"), { message: "the handoff snapshot arrives" }).toBe(true);
  const snapshot = stream.received.find(({ envelope }) => envelope.type === "snapshot");
  if (snapshot === undefined) throw new Error("no snapshot");
  expect(shapeOf(snapshot), "the handoff snapshot carries the panel").toBe("snapshot[available]");
  recordMs(testInfo, "handoff panel read", snapshot.at - stream.openedAt);
  await streamQuiet(page, stream.received);
  const before = stream.received.length;

  const firedAt = performance.now();
  EVENTS[event].fire(seeded);

  await expect.poll(() => stream.received.length, { message: "the stream carries the event" }).toBeGreaterThan(before);
  await streamQuiet(page, stream.received);
  const after = stream.received.slice(before);
  const withRow = after.find(({ envelope }) => (envelope.type === "change" || envelope.type === "snapshot") && envelope.rows.some(row => row.model === "run-panel"));
  if (withRow !== undefined) recordMs(testInfo, "event to panel row", withRow.at - firedAt);
  stream.close();
  expect(after.map(shapeOf)).toEqual(TOPIC_BASELINE[event]?.[view]);
}

export async function checkSettingsSave({ dashboard, page, seeded }: LiveView, label: string, expected: readonly string[]) {
  const seen = watchRequests(page);
  const pageStream = page.waitForRequest(request => new URL(request.url()).pathname === "/events/v1");
  await dashboard.open();
  const stream = await openStream(await (await pageStream).allHeaders(), seeded.baseUrl, `dashboard-day:${SEEDED_DAY}`);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
  const toggle = page.getByRole("switch", { name: label }).first();
  await expect(toggle).toBeEnabled();
  await quiet(page, seen);
  await streamQuiet(page, stream.received);
  seen.length = 0;
  const before = stream.received.length;
  const checked = await toggle.isChecked();
  const reply = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/commands");

  await toggle.click({ force: true });

  await expect(toggle).toBeChecked({ checked: !checked });
  await quiet(page, seen, 2_000);
  await streamQuiet(page, stream.received);
  expect([...seen].sort(), "requests after the press").toEqual(expected);
  const rows = settingsRowsOf(stream.received.slice(before));
  expect(rows, "one commit, one settings row").toHaveLength(1);
  const result = CommandResultSchema.parse(await (await reply).json());
  expect(result.state).toBe("applied");
  const row = rows[0]?.value;
  expect(row?.state === "available" ? { revision: row.value.revision, settingsFingerprint: row.value.settingsFingerprint } : row,
    "the row carries the reply's revision and fingerprint").toEqual(result.state === "applied"
    ? { revision: result.settingsRevision, settingsFingerprint: result.settingsFingerprint } : undefined);

  const refusedAt = stream.received.length;
  const patch = { "preferences.preventSleepWhileRunning": { set: true } };
  await seededRequestOver(seeded.baseUrl)("/api/v1/commands", { commandId: randomUUID(), requestedAt: SEEDED_NOW, requestedBy: "local-operator",
    source: "settings-surface", family: "settings", type: "apply-settings", target: { expectedRevision: 999 },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } }).catch(() => undefined);
  await page.waitForTimeout(QUIET_MS);
  await streamQuiet(page, stream.received);
  expect(settingsRows(stream.received.slice(refusedAt)), "a refusal sends no settings row").toBe(0);
  stream.close();
}
