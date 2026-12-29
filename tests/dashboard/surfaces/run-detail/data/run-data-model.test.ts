import { expect, it } from "vitest";
import { runDataGroups } from "../../../../../src/dashboard/surfaces/run-detail/data/run-data-model.js";
import type { LogScreenshot, LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";

const TIME = "09:10:00";
const field = (label: string, value: string, extra = {}) => ({ id: `${label}-${value}`, time: TIME, kind: "read" as const, label, value, ...extra });
const shot = (src: string): LogScreenshot => ({ src, alt: "Browser capture", time: TIME, width: 850, height: 300, kind: "browser" });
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
    { id: "read", title: "Step read", system: "UCPath", fields: [{ id: "EID-10000001", label: "EID", value: "10000001", kind: "read" }], screenshots: [] },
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

it("keeps the screenshots of every kind of entry with their step, in the order they were taken", () => {
  const steps = [
    step("read", [
      { kind: "fields", id: "fields", fields: [field("EID", "10000001")], screenshots: [shot("/fields")] },
      { kind: "click", id: "click", time: TIME, label: "Search", screenshots: [shot("/click")] },
      { kind: "decision", id: "capture", time: TIME, decision: { title: "Screenshot", state: "recorded", screenshots: [shot("/capture")] } },
    ]),
    step("saved", [{ kind: "decision", id: "after", time: TIME, decision: { title: "Screenshot", state: "recorded", screenshots: [shot("/after")] } }]),
  ];
  expect(runDataGroups(steps).map(({ id, fields, screenshots }) => [id, fields.length, screenshots.map(({ src }) => src)])).toEqual([
    ["read", 1, ["/fields", "/click", "/capture"]],
    ["saved", 0, ["/after"]],
  ]);
});

it("shows a screenshot once, at its first step, and adds no group for a step left without data", () => {
  const steps = [
    step("read", [{ kind: "click", id: "click", time: TIME, label: "Search", screenshots: [shot("/same"), shot("/same")] }]),
    step("failed", [{ kind: "decision", id: "failed", time: TIME, decision: { title: "Search failed", state: "failed", screenshots: [shot("/same")] } }]),
    step("computed", [{ kind: "fields", id: "computed", fields: [field("Digest", "a1b2", { kind: "compute" })], screenshots: [] }]),
  ];
  expect(runDataGroups(steps).map(({ id, screenshots }) => [id, screenshots.map(({ src }) => src)])).toEqual([["read", ["/same"]]]);
});
