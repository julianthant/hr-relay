import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { observeStartupFile, readStartupFile } from "../../../../src/backend/storage/sqlite/startup-file-proof.js";

const childProcess = vi.hoisted(() => ({ spawned: [] as string[] }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => { childProcess.spawned.push(String(args[0])); return actual.spawn(...args); },
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) => { childProcess.spawned.push(String(args[0])); return actual.spawnSync(...args); },
  };
});

const folders: string[] = [];
afterEach(() => {
  childProcess.spawned.length = 0;
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function walDatabase(): string {
  const folder = mkdtempSync(join(tmpdir(), "relay-startup-file-"));
  folders.push(folder);
  const path = join(folder, "state.db");
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode=WAL; CREATE TABLE rows(id INTEGER PRIMARY KEY); INSERT INTO rows VALUES (1)");
  database.close();
  return path;
}

it("observes the same startup file with the blocking and the awaited observer, each from a child process", async () => {
  const path = walDatabase();
  const blocking = readStartupFile(path);
  const awaited = await observeStartupFile(path);
  expect(blocking.state).toBe("observed");
  expect(awaited).toEqual(blocking);
  expect(childProcess.spawned).toEqual([process.execPath, process.execPath]);
});

it("reports an unavailable observation for a missing file from both observers", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "relay-startup-file-")), "missing.db");
  folders.push(join(path, ".."));
  expect(readStartupFile(path)).toEqual({ state: "unavailable" });
  expect(await observeStartupFile(path)).toEqual({ state: "unavailable" });
});
