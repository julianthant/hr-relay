import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { assertBenchRunsParked, readBenchChildExit } from "../../../scripts/bench/profile-clone.js";

it.each([
  ["terminal", 0, null, true],
  ["parked-gate", 1, null, true],
  ["parked-write", 1, null, true],
  ["queued", 1, "paused", true],
  ["queued", 1, null, false],
  ["queued", 1, "requested", false],
  ["running", 1, null, false],
  ["parked-gate", 0, null, false],
])("admits only inert dry-run work (%s, dry run %s, pause %s)", (state, dryRun, pause, allowed) => {
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE runs (state TEXT, dry_run INTEGER, pause_state TEXT) STRICT");
  database.prepare("INSERT INTO runs VALUES (?, ?, ?)").run(state, dryRun, pause);
  const admit = () => assertBenchRunsParked(database);
  if (allowed) expect(admit).not.toThrow();
  else expect(admit).toThrow("bench-clone-runnable-or-live-run");
});

it.each([
  [0, null, 0, false],
  [1, null, 1, false],
  [1, null, undefined, true],
  [0, null, undefined, true],
  [1, null, 0, true],
  [null, "SIGTERM", 1, true],
] as const)("preserves custody for child exit %s, signal %s and closure receipt %s", (code, signal, receipt, retained) => {
  const retainClone = vi.fn();
  const finish = () => readBenchChildExit({ code, signal }, receipt, retainClone);
  if (code === null) expect(finish).toThrow("bench-clone-child-interrupted");
  else if (code === 0 && retained) expect(finish).toThrow("bench-clone-closure-unproved");
  else expect(finish()).toBe(code);
  expect(retainClone).toHaveBeenCalledTimes(Number(retained));
});
