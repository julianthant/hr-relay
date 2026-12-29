import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { installShutdownMutationObserver } from "./shutdown-mutation-observer.js";

const [workspace, barrier, fault] = process.argv.slice(2);
export const shutdownRace = fault?.startsWith("shutdown-note-") === true;
export const shutdownPhase = { active: false };

if (shutdownRace) {
  if (workspace === undefined || barrier === undefined) throw new Error("dashboard-signal-child requires <workspace> <barrier>");
  const sqlite = process.getBuiltinModule("node:sqlite");
  using existing = new sqlite.DatabaseSync(":memory:");
  installShutdownMutationObserver(sqlite, event => {
    if (shutdownPhase.active || event.kind === "installed" || event.kind === "finalized") {
      appendFileSync(join(barrier, "parent-native-events"), JSON.stringify(event) + "\n");
    }
  });
  assert.throws(() => existing.exec("SELECT 1"), /shutdown-observer-install-before-connections-required/u);
}
