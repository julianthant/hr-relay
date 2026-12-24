// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogFeed, type LogTools } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed.js";
import type { LogEntry, LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import type { SearchLogNotes } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-search.js";
import { RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import { RUN } from "../../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";

const mount = mountRunWiring();
const time = "10:00:00 AM";
const note = (id: string): LogEntry => ({ kind: "note", id, time, message: "Record read", indexedMessage: true });
const read = (id: string): LogEntry => ({ kind: "fields", id, fields: [{ id: `${id}:0`, time, kind: "read", label: "Record", value: id }] });

it("asks the server again only when the log has a new note", async () => {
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
  await act(async () => tools?.setQuery("record"));
  assert.equal(searchNotes.mock.calls.length, 1);

  await act(async () => root.render(feed([note("a"), read("b")])));
  await act(async () => root.render(feed([note("a"), read("b"), read("c")])));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  assert.equal(tools?.total, 3);
  assert.equal(searchNotes.mock.calls.length, 1);

  await act(async () => root.render(feed([note("a"), read("b"), read("c"), note("d")])));
  assert.equal(searchNotes.mock.calls.length, 2);
});
