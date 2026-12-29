import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { installShutdownMutationObserver, type ShutdownMutationEvent } from "./shutdown-mutation-observer.js";

export const shutdownPhase = { active: false, install: installShutdownSignalObserver };
let probe: ShutdownMutationEvent[] | undefined;

function installShutdownSignalObserver(sqlite: Parameters<typeof installShutdownMutationObserver>[0], barrier: string) {
  using existing = new sqlite.DatabaseSync(":memory:");
  installShutdownMutationObserver(sqlite, event => {
    probe?.push(event);
    if (shutdownPhase.active || event.kind === "installed" || event.kind === "finalized") {
      appendFileSync(join(barrier, "parent-native-events"), JSON.stringify(event) + "\n");
    }
  });
  assert.throws(() => existing.exec("SELECT 1"), /shutdown-observer-install-before-connections-required/u);
}

export function verifyShutdownConnection(openAndExecute: () => void) {
  probe = [];
  try {
    openAndExecute();
    const [connection, start, finish] = probe;
    assert.ok(connection?.kind === "connection");
    assert.ok(start?.kind === "sql" && start.phase === "start" && start.connection === connection.connection && start.sql === "SELECT 1");
    assert.ok(finish?.kind === "sql" && finish.phase === "finish" && finish.id === start.id && finish.status === "returned");
  } finally { probe = undefined; }
}

export function shutdownSignalPreload(child: string) {
  const source = `
    import assert from "node:assert/strict";
    import { isMainThread } from "node:worker_threads";
    if (isMainThread && process.argv[1] === ${JSON.stringify(child)}) {
      const [workspace, barrier, fault] = process.argv.slice(2);
      assert.ok(workspace !== undefined && barrier !== undefined && fault?.startsWith("shutdown-note-"), "shutdown-observer-race-required");
      const index = process.execArgv.indexOf(import.meta.url);
      assert.ok(index > 0 && process.execArgv[index - 1] === "--import");
      process.execArgv.splice(index - 1, 2);
      const sqlite = process.getBuiltinModule("node:sqlite");
      assert.ok(sqlite, "shutdown-observer-native-sqlite-required");
      const { DatabaseSync } = sqlite;
      const exec = DatabaseSync.prototype.exec;
      const observer = await import(${JSON.stringify(new URL("./shutdown-signal-observer.ts", import.meta.url).href)});
      assert.ok(sqlite.DatabaseSync === DatabaseSync && DatabaseSync.prototype.exec === exec, "shutdown-observer-import-must-be-inert");
      observer.shutdownPhase.install(sqlite, barrier);
      assert.ok(sqlite.DatabaseSync !== DatabaseSync, "shutdown-observer-registration-required");
    }
  `;
  return ["--import", `data:text/javascript,${encodeURIComponent(source)}`];
}
