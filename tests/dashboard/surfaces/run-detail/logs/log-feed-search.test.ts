// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, it, vi, type MockInstance } from "vitest";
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

describe("while Logs is out of view", () => {
  type FeedProps = Partial<ComponentProps<typeof LogFeed>>;
  const NOTES = ["a", "b", "c"];
  const answer = (matchedNoteIds: string[], indexedNoteIds = NOTES) => ({ runId: RunIdSchema.parse(RUN), indexedNoteIds, matchedNoteIds });
  let visibility: MockInstance<() => DocumentVisibilityState>;
  beforeEach(() => {
    visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    visibility.mockRestore();
  });

  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_PAUSE_MS); });
  const showWindow = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const openSearch = async (searchNotes: SearchLogNotes) => {
    let tools: LogTools | undefined;
    const navigation = (_jump: unknown, next: LogTools) => {
      tools = next;
      return null;
    };
    const feed = (props: FeedProps, ids: readonly string[]) => createElement(TooltipProvider, null, createElement(LogFeed, {
      steps: [{ id: "step", time, title: "Look up", entries: ids.map(note) }], navigation, searchNotes, ...props,
    }));
    const root = await mount(feed({}, NOTES));
    const current = () => {
      assert.ok(tools);
      return tools;
    };
    return {
      current,
      type: (query: string) => act(async () => current().setQuery(query)),
      show: (props: FeedProps, ids: readonly string[] = NOTES) => act(async () => root.render(feed(props, ids))),
    };
  };

  it("stops queued and active note searches in a hidden window and searches once when it shows again", async () => {
    const interrupted = Promise.withResolvers<Awaited<ReturnType<SearchLogNotes>>>();
    const searchNotes = vi.fn<SearchLogNotes>().mockReturnValueOnce(interrupted.promise).mockResolvedValue(answer(["a", "c"]));
    const search = await openSearch(searchNotes);
    await search.type("record");
    await showWindow("hidden");
    await settle();
    assert.equal(searchNotes.mock.calls.length, 0);

    await showWindow("visible");
    await settle();
    assert.equal(searchNotes.mock.calls.length, 1);
    const signal = searchNotes.mock.calls[0]?.[1];
    assert.equal(signal?.aborted, false);
    await showWindow("hidden");
    assert.equal(signal?.aborted, true);
    await settle();
    assert.equal(searchNotes.mock.calls.length, 1);

    await showWindow("visible");
    await settle();
    assert.equal(searchNotes.mock.calls.length, 2);
    await act(async () => interrupted.resolve(answer([])));
    assert.equal(search.current().total, 2);

    await showWindow("hidden");
    await showWindow("visible");
    await settle();
    assert.equal(searchNotes.mock.calls.length, 2);
    assert.equal(search.current().total, 2);
  });

  it.each<[string, FeedProps]>([
    ["the refresh cover", { area: { covered: true } }],
    ["Data", { area: { data: createElement("div") } }],
  ])("keeps a completed note search and its position behind %s until the notes or text change", async (_name, away) => {
    const searchNotes = vi.fn<SearchLogNotes>().mockResolvedValue(answer(["a", "c"]));
    const search = await openSearch(searchNotes);
    await search.type("record");
    await settle();
    await act(async () => search.current().step(1));
    const kept = () => {
      assert.equal(searchNotes.mock.calls.length, 1);
      assert.equal(search.current().total, 2);
      assert.equal(search.current().position, 2);
    };
    kept();
    await search.show(away);
    await settle();
    kept();
    await search.show({});
    await settle();
    kept();

    const longer = [...NOTES, "d"];
    await search.show(away, longer);
    await settle();
    assert.equal(searchNotes.mock.calls.length, 1);
    await search.show({}, longer);
    await settle();
    assert.equal(searchNotes.mock.calls.length, 2);

    searchNotes.mockRejectedValueOnce(new Error("Unavailable"));
    await search.type("read");
    await settle();
    assert.equal(search.current().searchFailed, true);
    await search.show(away, longer);
    await search.show({}, longer);
    await settle();
    assert.deepEqual(searchNotes.mock.calls.map(([query]) => query), ["record", "record", "read", "read"]);
    assert.equal(search.current().searchFailed, false);
  });

  it("shows neither a completed nor a late note search from another run", async () => {
    const late = Promise.withResolvers<Awaited<ReturnType<SearchLogNotes>>>();
    const first = vi.fn<SearchLogNotes>().mockResolvedValueOnce(answer([])).mockReturnValueOnce(late.promise);
    const second = vi.fn<SearchLogNotes>().mockResolvedValue(answer(["b"]));
    const search = await openSearch(first);
    await search.type("record");
    await settle();
    assert.equal(search.current().total, 0);
    await search.show({ searchNotes: second, area: { covered: true } });
    assert.equal(search.current().total, 3);

    await search.show({ searchNotes: first });
    await search.type("read");
    await settle();
    assert.equal(first.mock.calls.length, 2);
    await search.show({ searchNotes: second });
    await act(async () => late.resolve(answer([])));
    assert.equal(search.current().total, 3);
    await settle();
    assert.equal(second.mock.calls.length, 1);
    assert.equal(search.current().total, 1);
  });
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
    return createElement(LogSearch, { tools: next, onClose: () => undefined });
  };
  await mount(createElement(TooltipProvider, null, createElement(LogFeed, { steps, navigation })));
  const field = document.querySelector<HTMLInputElement>('input[aria-label="Search logs"]');
  assert.ok(field);
  const enter = (shiftKey: boolean) => act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true }));
  });
  await act(async () => tools?.setQuery(title));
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
