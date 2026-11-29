import { expect, it } from "vitest";
import { summarizeLogWindow } from "../../../scripts/bench/logs-window-samples.js";

it("keeps every measurement unrun when setup fails", () => {
  const startup = summarizeLogWindow("baseline", [
    { state: "error", phase: "setup", error: "startup-failed", load: 0 },
  ], 20);
  expect(startup).toMatchObject({ attempted: 0, failures: 1, unrun: 20 });
});

it("counts a started measurement separately from teardown", () => {
  const measured = { state: "measured", openMs: 40, searchMs: 20, matches: 2, load: 0 } as const;
  const failed = summarizeLogWindow("baseline", [
    measured,
    { state: "error", phase: "measurement", error: "search-failed", load: 0 },
  ], 20);
  expect(failed).toMatchObject({ attempted: 2, failures: 1, unrun: 18 });
  const teardown = summarizeLogWindow("candidate", [
    measured,
    { state: "error", phase: "teardown", error: "shutdown-failed", load: 0 },
  ], 1);
  expect(teardown).toMatchObject({ attempted: 1, failures: 1, unrun: 0 });
});
