import { act, createElement, type FunctionComponent } from "react";
import { createRoot } from "react-dom/client";
import { Hono } from "hono";
import { vi } from "vitest";
import { z } from "zod";
import { createWorkflowRecords } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { createDailyRecordsReader } from "../../../../src/backend/runs/queries/daily-records.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api-types.js";
import { registerDailyRecordsRoute } from "../../../../src/backend/transports/http/routes/daily-records.js";
import { failureStatus } from "../../../../src/backend/transports/http/routes/failure-status.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createServedClock, ServedClockContext } from "../../../../src/dashboard/state/served-clock.js";
import { ViewNavigationContext, ViewRouteCoordinatesSchema, type ViewRoute } from "../../../../src/dashboard/app/navigation/view-route-model.js";
import { DailyRecords } from "../../../../src/dashboard/surfaces/spreadsheets/design/daily-records.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { id } from "../database-foundation/fixtures.js";
import { summaryFixture } from "../backend/served-database-surfaces-fixtures.js";
import { stubRecordsDom } from "./records-server-day.js";

type Exchange = { url: string; method: string; body: string | undefined };
type StoredRecord = { number: number; at: string; worker: string; workerName: string; workflow?: (typeof WORKFLOWS)[number] };
type SearchWorld = {
  host: HTMLElement; downloads: Blob[]; arrive: () => void; exchanges: Exchange[]; view: () => ViewRoute;
  type: (text: string) => Promise<void>; press: (key: string) => Promise<void>; leave: () => Promise<void>; open: () => Promise<void>;
  hold: () => () => Promise<void>; visit: (patch: Partial<ViewRoute>) => Promise<void>;
};
type RecordsFixture = Awaited<ReturnType<typeof summaryFixture>>;
type WorldOptions = { page?: FunctionComponent; view?: ViewRoute; prepare?: (fixture: RecordsFixture) => void };

const LABELS = { "made-up-filing": "Made-up filing", "made-up-transfer": "Made-up transfer" };
const WORKFLOWS = Object.keys(LABELS).map(workflow => WorkflowIdSchema.parse(workflow));
const stored = z.strictObject({ worker: z.string(), workerName: z.string() });
export const RECORDS_ON_FILE = 103;
const madeUpId = (index: number) => String(10_000_001 + index);
const JOSE = { worker: madeUpId(0), workerName: "O'Example, José María" };
const OTHER = { worker: madeUpId(1), workerName: "Example, Person 1" };
const EARLIER_RECORDS: readonly StoredRecord[] = [
  { number: 5900, at: "2026-07-10T18:00:00.000Z", ...JOSE },
  { number: 5901, at: "2026-07-10T18:00:01.000Z", ...OTHER },
  { number: 5902, at: "2026-08-01T18:00:00.000Z", ...JOSE },
  { number: 5903, at: "2026-08-01T18:00:01.000Z", ...OTHER },
];

function storeRecord({ db, run }: RecordsFixture, { number, at, workflow = WORKFLOWS[0], ...value }: StoredRecord) {
  const runId = id(number);
  db.authority.runs.enqueue(RunRecordSchema.parse({ ...run,
    envelope: { ...run.envelope, workflow, runId, itemId: runId, enqueuedAt: at, traceId: `pl-110000-${number}` },
    input: { ...run.input, raw: value, parsed: { ...run.input.parsed, value } },
    lifecycle: { state: "queued" }, version: 1, claimGeneration: 0, createdAt: at, updatedAt: at }));
}

async function storedPeople() {
  const fixture = await summaryFixture();
  for (const record of EARLIER_RECORDS) storeRecord(fixture, record);
  for (let index = 0; index < RECORDS_ON_FILE; index += 1) {
    const at = new Date(Date.parse("2026-08-03T18:00:00.000Z") + index * 1_000).toISOString();
    const person = index === 0 ? JOSE : { worker: madeUpId(index), workerName: `Example, Person ${index}` };
    storeRecord(fixture, { number: 5000 + index, at, workflow: WORKFLOWS[index % WORKFLOWS.length], ...person });
  }
  return fixture;
}

function recordsApp({ db }: RecordsFixture): DashboardApp {
  const app: DashboardApp = new Hono();
  const records = createWorkflowRecords(WORKFLOWS.map(workflow => ({ definition: { id: workflow }, records: { subject: run => {
    const { worker, workerName } = stored.parse(run.input.parsed.value);
    return { eid: worker, name: workerName };
  } } })));
  registerDailyRecordsRoute(app, createDailyRecordsReader({ database: db, records, sourceIdentity: "synthetic-profile",
    clock: { now: () => new Date("2026-08-03T20:00:00.000Z") }, personKey: "f".repeat(64), labels: LABELS }));
  app.onError((error, c) => {
    const { body, status } = failureStatus(error);
    return c.json(body, status);
  });
  return app;
}

function heldTransport(app: DashboardApp) {
  const exchanges: Exchange[] = [];
  let gate: Promise<void> | undefined;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const { pathname, search } = new URL(url);
    exchanges.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    const waiting = gate;
    const headers = { ...Object.fromEntries(new Headers(init?.headers)), host: "localhost" };
    const response = await app.request(`${pathname}${search}`, { method: init?.method, body: init?.body, headers });
    await waiting;
    return response;
  };
  const hold = () => {
    const held = Promise.withResolvers<void>();
    gate = held.promise;
    return () => act(async () => {
      gate = undefined;
      held.resolve();
      await held.promise;
    });
  };
  return { exchanges, fetchImpl, hold };
}

function searchControls(host: HTMLElement) {
  const field = () => {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search records"]');
    if (!input) throw new Error("the Records page has no search field");
    return input;
  };
  return {
    type: (text: string) => act(async () => {
      const input = field();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }),
    press: (key: string) => act(async () => {
      field().focus();
      field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    }),
  };
}

function catchDownloads() {
  const downloads: Blob[] = [];
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: (file: Blob) => `blob:download-${downloads.push(file)}`,
    revokeObjectURL: () => undefined,
  }));
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  return { downloads, restore: () => click.mockRestore() };
}

export async function withSearchableRecords(run: (world: SearchWorld) => Promise<void>, { page = DailyRecords, view: linked = {}, prepare }: WorldOptions = {}) {
  const fixture = await storedPeople();
  prepare?.(fixture);
  const { exchanges, fetchImpl, hold } = heldTransport(recordsApp(fixture));
  const client = createDashboardClient({ baseUrl: "http://localhost", fetchImpl });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const clock = createServedClock("2026-08-03T20:00:00Z");
  let view = linked;
  const update = (patch: Partial<ViewRoute>) => {
    view = ViewRouteCoordinatesSchema.parse(JSON.parse(JSON.stringify({ ...view, ...patch })));
    draw(true);
  };
  const draw = (shown: boolean) => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(ServedClockContext.Provider, { value: clock }, createElement(DashboardAccessContext.Provider, { value: "installed" },
      createElement(ViewNavigationContext.Provider, { value: { view, start: false, setStart: () => undefined, update } },
        createElement(ToastProvider, null, createElement(TooltipProvider, null, shown ? createElement(page) : null))))) }));
  stubRecordsDom();
  const { downloads, restore } = catchDownloads();
  const arrive = () => storeRecord(fixture, { number: 5950, at: "2026-08-03T19:00:00.000Z", worker: madeUpId(949), workerName: "Example, Person 950" });
  try {
    await act(async () => draw(true));
    await run({ host, downloads, arrive, exchanges, hold, view: () => view, visit: patch => act(async () => update(patch)), ...searchControls(host),
      leave: () => act(async () => draw(false)), open: () => act(async () => draw(true)) });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    restore();
    vi.unstubAllGlobals();
    await fixture.dispose();
  }
}
