import assert from "node:assert/strict";
import { onTestFinished, vi } from "vitest";

type RowStatus = string | undefined;

interface HeldDay {
  readonly day: string;
  readonly shown: RowStatus[];
  readonly stop: () => void;
}

interface DayStreamWatch {
  held: HeldDay | undefined;
  openDay: string | undefined;
  cancels: number;
  readonly reloads: RowStatus[][];
}

const requestUrl = (url: RequestInfo | URL): URL => new URL(url instanceof Request ? url.url : url);

const sendsCancel = (route: URL, init?: RequestInit): boolean =>
  route.pathname === "/api/v1/commands" && typeof init?.body === "string" && init.body.includes('"type":"cancel"');

const dayStreamDay = (route: URL): string | undefined =>
  route.pathname === "/events/v1" ? /dashboard-day:([^,]+)/u.exec(route.searchParams.get("topics") ?? "")?.[1] : undefined;

const resumes = (init?: RequestInit): boolean => new Headers(init?.headers).has("last-event-id");

function watchRow(day: string, rowStatus: () => RowStatus): HeldDay {
  const shown: RowStatus[] = [rowStatus()];
  const note = (): void => {
    const status = rowStatus();
    if (status !== shown.at(-1)) shown.push(status);
  };
  const observer = new MutationObserver(note);
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  const stop = (): void => {
    note();
    observer.disconnect();
  };
  return { day, shown, stop };
}

function withheldAfterHold(response: Response, watch: DayStreamWatch): Response {
  if (response.body === null) return response;
  return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { if (watch.held === undefined) controller.enqueue(chunk); },
  })), response);
}

async function watchDayStream(watch: DayStreamWatch, send: typeof fetch, url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const route = requestUrl(url);
  if (sendsCancel(route, init)) watch.cancels += 1;
  const day = dayStreamDay(route);
  if (day === undefined) return send(url, init);
  const held = watch.held;
  if (held === undefined) watch.openDay = day;
  const fresh = held !== undefined && held.day === day && !resumes(init);
  if (fresh) {
    held.stop();
    watch.reloads.push([...held.shown]);
  }
  const response = await send(url, init);
  return fresh ? response : withheldAfterHold(response, watch);
}

export function withholdOpenDayStream() {
  const send = globalThis.fetch;
  const watch: DayStreamWatch = { held: undefined, openDay: undefined, cancels: 0, reloads: [] };
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => watchDayStream(watch, send, url, init));
  return {
    hold: (rowStatus: () => RowStatus): void => {
      assert.ok(watch.openDay !== undefined, "a day stream is open before the command");
      watch.held = watchRow(watch.openDay, rowStatus);
      onTestFinished(watch.held.stop);
    },
    cancels: (): number => watch.cancels,
    reloads: (): RowStatus[][] => [...watch.reloads],
  };
}
