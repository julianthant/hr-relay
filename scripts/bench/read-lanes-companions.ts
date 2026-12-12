import { z } from "zod";
import type { Page } from "playwright";
import { armG4QueueClick, readG4QueueClick } from "./read-lanes-queue-ready.js";

export const G4_TIMEOUT_MS = 30_000;

export async function clickDay(queue: Page, day: string, readyQueueRow: string) {
  const option = queue.getByRole("button", { name: /^Options/u });
  const calendar = queue.getByRole("menu", { name: "Pick a date" });
  if (!await calendar.isVisible()) {
    if (!await queue.getByRole("menu", { name: "Queue options" }).isVisible()) await option.click();
    const date = queue.getByRole("menuitem", { name: /^Date/u });
    await date.focus();
    await date.press("ArrowRight");
  }
  const label = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));
  const cell = calendar.getByRole("button", { name: new RegExp(label, "u") });
  await cell.evaluate(armG4QueueClick, { day, readySelector: readyQueueRow, timeout: G4_TIMEOUT_MS });
  return () => measureClick(queue, cell, day, readyQueueRow);
}

async function measureClick(queue: Page, cell: import("playwright").Locator, day: string, readyQueueRow: string) {
  const stream = queue.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/events/v1" && url.searchParams.get("topics") === `dashboard-day:${day}`;
  });
  await cell.click();
  if (!(await stream).ok()) throw new Error("read-lanes-g4-queue-stream-http");
  await queue.waitForURL(url => url.searchParams.get("day") === day);
  await queue.locator(readyQueueRow).first().waitFor();
  return queue.evaluate(readG4QueueClick);
}

type PageRead = { path: string; token: string; stream: boolean; contended: boolean; timeout: number };

async function readInPage({ path, token, stream, contended, timeout }: PageRead) {
  if (contended) {
    const started: unknown = Reflect.get(window, "relayG4WorkStart");
    if (!(started instanceof Promise)) throw new Error("read-lanes-g4-work-start-missing");
    await started;
  }
  const start = performance.timeOrigin + performance.now();
  const response = await fetch(path, { headers: { "x-relay-session": token }, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`read-lanes-g4-http-${String(response.status)}`);
  if (!stream) {
    const payload: unknown = await response.json();
    return { start, end: performance.timeOrigin + performance.now(), payload };
  }
  const frames = {
    kind(envelope: unknown) {
      return envelope !== null && typeof envelope === "object" && "type" in envelope ? envelope.type : undefined;
    },
    chunk({ done, value }: ReadableStreamReadResult<Uint8Array>, decoder: TextDecoder) {
      if (done) throw new Error("read-lanes-g4-stream-ended");
      return decoder.decode(value, { stream: true });
    },
    async snapshot() {
      const reader = response.body?.getReader();
      if (reader === undefined || !response.headers.get("content-type")?.startsWith("text/event-stream")) throw new Error("read-lanes-g4-stream-invalid");
      const decoder = new TextDecoder();
      let pending = "", first: number | undefined;
      try {
        for (;;) {
          const end = pending.indexOf("\n\n");
          if (end === -1) {
            pending += frames.chunk(await reader.read(), decoder);
            continue;
          }
          const block = pending.slice(0, end), data = block.split("\n").find(line => line.startsWith("data: "));
          pending = pending.slice(end + 2);
          if (data === undefined) continue;
          const frameAt = performance.timeOrigin + performance.now();
          first ??= frameAt;
          const envelope: unknown = JSON.parse(data.slice(6));
          const kind = frames.kind(envelope);
          if (kind === "snapshot") return { start, end: frameAt, firstFrameMs: first - start, payload: envelope };
          if (kind !== "hello") throw new Error("read-lanes-g4-stream-no-snapshot");
        }
      } finally { await reader.cancel(); }
    },
  };
  return frames.snapshot();
}

type CompanionSchemas = {
  DashboardStreamEnvelopeSchema: typeof import("../../src/models/dashboard/subscription.js").DashboardStreamEnvelopeSchema;
  CalendarWireSchema: typeof import("../../src/models/dashboard/calendar.js").CalendarWireSchema;
  CrossDateSearchPageSchema: typeof import("../../src/models/dashboard/search.js").CrossDateSearchPageSchema;
};

type Companions = { queue: Page; session: string; query: string; schemas: CompanionSchemas };

function read({ queue, session }: Companions, path: string, stream: boolean, contended: boolean) {
  return queue.evaluate(readInPage, { path, token: session, stream, contended, timeout: G4_TIMEOUT_MS });
}

async function snapshot(source: Companions, day: string, contended = false) {
  const { DashboardStreamEnvelopeSchema } = source.schemas;
  const result = await read(source, `/events/v1?topics=dashboard-day:${day}`, true, contended);
  const envelope = DashboardStreamEnvelopeSchema.parse(result.payload);
  if (envelope.type !== "snapshot" || envelope.payload.day !== day || envelope.payload.queueSurfaces.length === 0) {
    throw new Error("read-lanes-g4-empty-or-mismatched-snapshot");
  }
  return { start: result.start, end: result.end, firstFrameMs: z.number().nonnegative().parse("firstFrameMs" in result ? result.firstFrameMs : undefined) };
}

async function workload(source: Companions, day: string) {
  const { query, schemas: { CalendarWireSchema, CrossDateSearchPageSchema } } = source;
  const [found, calendarRead] = await Promise.all([
    read(source, `/api/v1/search?${new URLSearchParams({ q: query })}`, false, true),
    read(source, `/api/v1/calendar?${new URLSearchParams({ month: day.slice(0, 7), day })}`, false, true),
  ]);
  if (CrossDateSearchPageSchema.parse(found.payload).results.length === 0
    || CalendarWireSchema.parse(calendarRead.payload).day !== day) throw new Error("read-lanes-g4-empty-or-mismatched-search");
  return { search: { start: found.start, end: found.end }, calendar: { start: calendarRead.start, end: calendarRead.end } };
}

export function companionReads(queue: Page, session: string, query: string, schemas: CompanionSchemas) {
  const source = { queue, session, query, schemas };
  return { snapshot: snapshot.bind(undefined, source), workload: workload.bind(undefined, source) };
}
