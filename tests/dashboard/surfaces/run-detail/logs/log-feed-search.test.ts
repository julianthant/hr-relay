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
