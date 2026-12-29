import { expect, it } from "vitest";
import { runDataGroups } from "../../../../../src/dashboard/surfaces/run-detail/data/run-data-model.js";
import type { LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";

const TIME = "09:10:00";
const field = (label: string, value: string, extra = {}) => ({ id: `${label}-${value}`, time: TIME, kind: "read" as const, label, value, ...extra });
const step = (id: string, entries: LogStep["entries"]): LogStep => ({ id, title: `Step ${id}`, system: "UCPath", time: TIME, entries });

it("lists the recorded fields of each step and leaves out messages, clicks and computed values", () => {
  const steps = [
    step("read", [
      { kind: "note", id: "note", time: TIME, message: "Opened the search page" },
      { kind: "click", id: "click", time: TIME, label: "Search" },
      { kind: "fields", id: "fields", result: "1 match", fields: [field("EID", "10000001"), field("Digest", "a1b2", { kind: "compute" })] },
    ]),
    step("quiet", [{ kind: "note", id: "quiet", time: TIME, message: "Waited for the page" }]),
  ];
  expect(runDataGroups(steps)).toEqual([
    { id: "read", title: "Step read", system: "UCPath", fields: [{ id: "EID-10000001", label: "EID", value: "10000001", kind: "read" }] },
  ]);
});

it("shows a repeated value once, keeps differing values and marks what could not be read or was typed", () => {
  const steps = [step("dates", [
    { kind: "fields", id: "first", fields: [field("End date", "12/01/2026"), field("Reason", "Could not read", { unread: true })] },
    { kind: "fields", id: "second", fields: [field("End date", "12/01/2026"), field("End date", "12/04/2026", { mark: "Entered by operator" })] },
  ])];
  expect(runDataGroups(steps)[0].fields).toEqual([
    { id: "End date-12/01/2026", label: "End date", value: "12/01/2026", kind: "read" },
    { id: "Reason-Could not read", label: "Reason", value: "Could not read", kind: "read", unread: true },
    { id: "End date-12/04/2026", label: "End date", value: "12/04/2026", kind: "read", mark: "Entered by operator" },
  ]);
});

it("keeps what was filled apart from what was read back under the same label", () => {
  const steps = [step("form", [{ kind: "fields", id: "form", fields: [field("Reason", "Resign", { kind: "fill" }), field("Reason", "Retire")] }])];
  expect(runDataGroups(steps)[0].fields.map(({ kind, value }) => [kind, value])).toEqual([["fill", "Resign"], ["read", "Retire"]]);
});
