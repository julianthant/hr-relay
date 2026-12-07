import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { assertBenchRunsParked } from "../../../scripts/bench/profile-clone.js";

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
