// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogFeed, type LogTools } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed.js";
import { LogSearch } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-search.js";
import type { LogEntry, LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import type { SearchLogNotes } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-search.js";
import { SEARCH_PAUSE_MS } from "../../../../../src/dashboard/state/search-wiring-adapter.js";
import { RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import { RUN } from "../../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";
import { RUN_DECISIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";

const mount = mountRunWiring();
const time = "10:00:00 AM";
const note = (id: string): LogEntry => ({ kind: "note", id, time, message: "Record read", indexedMessage: true });
const read = (id: string): LogEntry => ({ kind: "fields", id, fields: [{ id: `${id}:0`, time, kind: "read", label: "Record", value: id }] });

const asked = (searchNotes: { mock: { calls: unknown[][] } }, count: number) =>
  act(async () => vi.waitFor(() => assert.equal(searchNotes.mock.calls.length, count)));
const pause = () => act(async () => { await new Promise(resolve => setTimeout(resolve, SEARCH_PAUSE_MS + 20)); });

it("asks the server for the last typed text and again only when the log has a new note", async () => {
  const searchNotes = vi.fn<SearchLogNotes>(async () => ({ runId: RunIdSchema.parse(RUN), indexedNoteIds: ["a"], matchedNoteIds: ["a"] }));
  let tools: LogTools | undefined;
  const navigation = (_jump: unknown, next: LogTools) => {
    tools = next;
    return null;
  };
  const feed = (entries: readonly LogEntry[]) => {
    const steps: readonly LogStep[] = [{ id: "step", time, title: "Look up", entries }];
    return createElement(TooltipProvider, null, createElement(LogFeed, { steps, navigation, searchNotes }));
  };
  const root = await mount(feed([note("a")]));
  for (const typed of ["r", "rec", "record"]) await act(async () => tools?.setQuery(typed));
  assert.equal(searchNotes.mock.calls.length, 0);
  await asked(searchNotes, 1);
  assert.equal(searchNotes.mock.calls[0]?.[0], "record");

  await act(async () => root.render(feed([note("a"), read("b")])));
  await act(async () => root.render(feed([note("a"), read("b"), read("c")])));
  await pause();
  assert.equal(tools?.total, 3);
  assert.equal(searchNotes.mock.calls.length, 1);

  await act(async () => root.render(feed([note("a"), read("b"), read("c"), note("d")])));
  await asked(searchNotes, 2);
});

it.each(["covered", "hidden", "showing Data"])("stops queued and active note searches while %s and resumes only the current search", async mode => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const old = Promise.withResolvers<Awaited<ReturnType<SearchLogNotes>>>();
    const searchNotes = vi.fn<SearchLogNotes>().mockReturnValueOnce(old.promise)
      .mockResolvedValue({ runId: RunIdSchema.parse(RUN), indexedNoteIds: ["a", "b"], matchedNoteIds: ["a", "b"] });
    let tools: LogTools | undefined;
    const navigation = (_jump: unknown, next: LogTools) => {
      tools = next;
      return null;
    };
    const feed = (area: { covered?: boolean; data?: string }, entries: LogEntry[]) => createElement(TooltipProvider, null, createElement(LogFeed, {
      steps: [{ id: "step", time, title: "Look up", entries }], navigation, searchNotes, area,
    }));
    const root = await mount(feed({}, [note("a")]));
    const suspend = (off: boolean, entries = [note("a")]) => act(async () => {
      if (mode === "hidden") {
        visibility.mockReturnValue(off ? "hidden" : "visible");
        document.dispatchEvent(new Event("visibilitychange"));
      }
      root.render(feed({ covered: mode === "covered" && off, data: mode === "showing Data" && off ? "Recorded values" : undefined }, entries));
    });
    const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_PAUSE_MS); });
    await act(async () => tools?.setQuery(" record "));
    await suspend(true);
    await flush();
    assert.equal(searchNotes.mock.calls.length, 0);
    await suspend(false);
    await flush();
    const signal = searchNotes.mock.calls[0]?.[1];
    assert.ok(signal && !signal.aborted);
    await suspend(true);
    assert.ok(signal.aborted);
    await suspend(true, [note("a"), note("b")]);
    await flush();
    assert.equal(searchNotes.mock.calls.length, 1);
    await suspend(false, [note("a"), note("b")]);
    await flush();
    await act(async () => old.reject(new Error("Late failure")));
    await flush();
    assert.deepEqual(searchNotes.mock.calls.map(([query]) => query), ["record", "record"]);
    assert.equal(tools?.query, " record ");
    assert.equal(tools?.searchFailed, false);
    assert.equal(tools?.total, 2);
  } finally {
    vi.useRealTimers();
    visibility.mockRestore();
  }
});

it.each([
  ["success", "cover"], ["failure", "cover"], ["success", "Data"], ["failure", "Data"],
])("keeps settled note search %s and its position across %s until notes or text change", async (outcome, over) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const searchNotes = vi.fn<SearchLogNotes>().mockResolvedValue({
      runId: RunIdSchema.parse(RUN), indexedNoteIds: ["a", "b", "c"], matchedNoteIds: ["a", "c"],
    });
    if (outcome === "failure") searchNotes.mockRejectedValueOnce(new Error("Unavailable"));
    let tools: LogTools | undefined;
    const navigation = (_jump: unknown, next: LogTools) => {
      tools = next;
      return null;
    };
    const feed = (away: boolean, ids = ["a", "b", "c"]) => createElement(TooltipProvider, null, createElement(LogFeed, {
      steps: [{ id: "step", time, title: "Look up", entries: ids.map(note) }], navigation, searchNotes, area: over === "Data" ? { data: away ? "Recorded values" : undefined } : { covered: away },
    }));
    const root = await mount(feed(false));
    const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_PAUSE_MS); });
    const show = async (away: boolean, ids?: string[]) => {
      await act(async () => root.render(feed(away, ids)));
      await flush();
    };
    await act(async () => tools?.setQuery("record"));
    await flush();
    await act(async () => tools?.step(1));
    const checkSettled = () => {
      assert.equal(searchNotes.mock.calls.length, 1);
      assert.equal(tools?.searchFailed, outcome === "failure");
      assert.equal(tools?.total, outcome === "failure" ? 3 : 2);
      assert.equal(tools?.position, 2);
    };
    checkSettled();
    await show(true);
    await show(false);
    checkSettled();

    const updated = ["a", "b", "c", "d"];
    await show(true, updated);
    assert.equal(searchNotes.mock.calls.length, 1);
    await show(false, updated);
    assert.equal(searchNotes.mock.calls.length, 2);
    assert.equal(tools?.searchFailed, false);
    await show(true, updated);
    await act(async () => tools?.setQuery("read"));
    await flush();
    assert.equal(searchNotes.mock.calls.length, 2);
    await show(false, updated);
    assert.deepEqual(searchNotes.mock.calls.map(([query]) => query), ["record", "record", "read"]);
    await show(true, updated);
    await act(async () => tools?.setQuery(""));
    await show(false, updated);
    assert.equal(tools?.total, 0);
    assert.equal(searchNotes.mock.calls.length, 3);
    await act(async () => tools?.setQuery("read"));
    await flush();
    assert.deepEqual(searchNotes.mock.calls.map(([query]) => query), ["record", "record", "read", "read"]);
    assert.equal(tools?.position, 1);
  } finally {
    vi.useRealTimers();
  }
});

it("searches both sections of a parked stage without dimming the question", async () => {
  const title = "UCPath transaction";
  const steps: LogStep[] = [
    { id: "read", time, title: "Read", entries: [note("read")] },
    { id: "action", time, title, entries: [note("action")] },
    { id: "question", time, title, header: false, entries: [{ kind: "decision", id: "park", time, decision: RUN_DECISIONS["write-parked"] }] },
  ];
  let tools: LogTools | undefined;
  const navigation = (_jump: unknown, next: LogTools) => {
    tools = next;
    return createElement(LogSearch, { tools: next, onOpenChange: () => undefined });
  };
  await mount(createElement(TooltipProvider, null, createElement(LogFeed, { steps, navigation })));
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Search logs"]')?.click());
  const field = document.querySelector<HTMLInputElement>('input[aria-label="Search logs"]');
  assert.ok(field);
  const enter = (shiftKey: boolean) => act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true }));
  });
  const scans = vi.spyOn(document, "createTreeWalker");
  await act(async () => tools?.setQuery(title));
  assert.equal(scans.mock.calls.filter(([root]) => root === document.querySelector('[aria-label="Run logs"]')).length, 1);
  scans.mockRestore();
  assert.equal(tools?.total, 2);
  assert.deepEqual(Array.from(document.querySelectorAll("section[aria-labelledby] > time"), node => node.parentElement?.classList.contains("opacity-45")), [true, false, false]);
  await enter(false);
  assert.equal(tools?.position, 2);
  await enter(true);
  assert.equal(tools?.position, 1);
  assert.ok(document.activeElement === field);
});

it("downloads logs with a fixed name independent of the subject", async () => {
  let tools: LogTools | undefined;
  const steps = [{ id: "step", time, title: "Read", entries: [note("a")] }];
  await mount(createElement(TooltipProvider, null, createElement(LogFeed, { steps, navigation: (_, next) => {
    tools = next;
    return null;
  } })));
  let name: string | undefined;
  const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    name = this.download;
  });
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL() { return "blob:sample"; }
    static override revokeObjectURL() { return undefined; }
  });
  try {
    assert.ok(tools);
    tools.download();
    assert.equal(name, "Relay logs.txt");
  } finally {
    clicked.mockRestore();
    vi.unstubAllGlobals();
  }
});
