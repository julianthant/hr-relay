import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Hono } from "hono";
import { vi } from "vitest";
import { z } from "zod";
import { createWorkflowRecords } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { createDailyRecordsReader } from "../../../../src/backend/runs/queries/daily-records.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api-types.js";
import { registerDailyRecordsRoute } from "../../../../src/backend/transports/http/routes/daily-records.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createServedClock, ServedClockContext } from "../../../../src/dashboard/state/served-clock.js";
import { ViewNavigationContext, type ViewRoute } from "../../../../src/dashboard/app/navigation/view-route-model.js";
import { DailyRecords } from "../../../../src/dashboard/surfaces/spreadsheets/design/daily-records.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { id } from "../database-foundation/fixtures.js";
import { summaryFixture } from "../backend/served-database-surfaces-fixtures.js";
import { stubRecordsDom } from "./records-server-day.js";

type Exchange = { url: string; method: string; body: string | undefined };
type SearchWorld = {
  host: HTMLElement; exchanges: Exchange[]; view: () => ViewRoute;
  type: (text: string) => Promise<void>; press: (key: string) => Promise<void>; leave: () => Promise<void>; open: () => Promise<void>;
  hold: () => () => Promise<void>;
};

const LABELS = { "made-up-filing": "Made-up filing", "made-up-transfer": "Made-up transfer" };
const WORKFLOWS = Object.keys(LABELS).map(workflow => WorkflowIdSchema.parse(workflow));
const stored = z.strictObject({ worker: z.string(), workerName: z.string() });
export const RECORDS_ON_FILE = 103;

async function storedPeople() {
  const fixture = await summaryFixture();
  for (let index = 0; index < RECORDS_ON_FILE; index += 1) {
    const at = new Date(Date.parse("2026-08-03T18:00:00.000Z") + index * 1_000).toISOString();
    const runId = id(5000 + index);
    const value = { worker: String(10_000_001 + index), workerName: index === 0 ? "O'Example, José María" : `Example, Person ${index}` };
    fixture.db.authority.runs.enqueue(RunRecordSchema.parse({ ...fixture.run,
      envelope: { ...fixture.run.envelope, workflow: WORKFLOWS[index % WORKFLOWS.length], runId, itemId: runId, enqueuedAt: at, traceId: `pl-110000-${5000 + index}` },
      input: { ...fixture.run.input, raw: value, parsed: { ...fixture.run.input.parsed, value } },
      lifecycle: { state: "queued" }, version: 1, claimGeneration: 0, createdAt: at, updatedAt: at }));
  }
  return fixture;
}

function recordsApp({ db }: Awaited<ReturnType<typeof storedPeople>>): DashboardApp {
  const app: DashboardApp = new Hono();
  const records = createWorkflowRecords(WORKFLOWS.map(workflow => ({ definition: { id: workflow }, records: { subject: run => {
    const { worker, workerName } = stored.parse(run.input.parsed.value);
    return { eid: worker, name: workerName };
  } } })));
  registerDailyRecordsRoute(app, createDailyRecordsReader({ database: db, records, sourceIdentity: "synthetic-profile",
    clock: { now: () => new Date("2026-08-03T20:00:00.000Z") }, personKey: "f".repeat(64), labels: LABELS }));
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

export async function withSearchableRecords(run: (world: SearchWorld) => Promise<void>) {
  const fixture = await storedPeople();
  const { exchanges, fetchImpl, hold } = heldTransport(recordsApp(fixture));
  const client = createDashboardClient({ baseUrl: "http://localhost", fetchImpl });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const clock = createServedClock("2026-08-03T20:00:00Z");
  let view: ViewRoute = {};
  const draw = (shown: boolean) => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(ServedClockContext.Provider, { value: clock }, createElement(DashboardAccessContext.Provider, { value: "installed" },
      createElement(ViewNavigationContext.Provider, { value: { view, start: false, setStart: () => undefined, update: patch => {
        view = { ...view, ...patch };
        draw(true);
      } } }, createElement(ToastProvider, null, createElement(TooltipProvider, null, shown ? createElement(DailyRecords) : null))))) }));
  stubRecordsDom();
  try {
    await act(async () => draw(true));
    await run({ host, exchanges, hold, view: () => view, ...searchControls(host),
      leave: () => act(async () => draw(false)), open: () => act(async () => draw(true)) });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    await fixture.dispose();
  }
}
