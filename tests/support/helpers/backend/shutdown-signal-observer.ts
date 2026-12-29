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

export function shutdownSignalPreload(child: string) {
  const source = `
    import assert from "node:assert/strict";
    import { isMainThread } from "node:worker_threads";
    if (isMainThread && process.argv[1] === ${JSON.stringify(child)}) {
      const sqlite = process.getBuiltinModule("node:sqlite");
      const { DatabaseSync } = sqlite;
      const exec = DatabaseSync.prototype.exec;
      const observer = await import(${JSON.stringify(import.meta.url)});
      assert.ok(sqlite.DatabaseSync === DatabaseSync && DatabaseSync.prototype.exec === exec, "shutdown-observer-import-must-be-inert");
    }
  `;
  return ["--import", `data:text/javascript,${encodeURIComponent(source)}`];
}
