import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { testProcessImport } from "../../compiled-process.js";
import { scaledMs } from "../../time-scale.js";
import { createBoundProfileFixture } from "../admission-fixture.js";
import { credentialKeychainTestEnvironment } from "../credential-keychain-fake.js";
import { startOwnedChild } from "../owned-child.js";

const DASHBOARD_CHILD = join(process.cwd(), "tests", "support", "processes", "dashboard-signal-child.ts");
const LISTENING = /dashboard BFF listening on (127\.0\.0\.1:\d+)/u;

type OwnedChild = Awaited<ReturnType<typeof startOwnedChild>>["child"];

function listeningOrigin(child: OwnedChild, output: string[]): Promise<string> {
  const listening = Promise.withResolvers<string>();
  const collect = (chunk: Buffer) => {
    output.push(chunk.toString("utf8"));
    const address = LISTENING.exec(output.join(""))?.[1];
    if (address !== undefined) listening.resolve(`http://${address}`);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  return listening.promise;
}

function storedRows(path: string) {
  const read = (sql: string) => {
    using database = new DatabaseSync(path, { readOnly: true });
    return database.prepare(sql).all();
  };
  return {
    runs: () => read("SELECT id, state, outcome FROM runs ORDER BY rowid")
      .map(row => ({ runId: String(row.id), state: String(row.state), outcome: row.outcome === null ? null : String(row.outcome) })),
    writeIntents: () => read("SELECT id FROM write_intents").length,
  };
}

export async function startDashboardJourneyProcess(cleanups: (() => Promise<void> | void)[]) {
  const profile = await createBoundProfileFixture();
  cleanups.push(() => profile.close());
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(profile.workspace, name));
  await profile.closeController();
  const controls = mkdtempSync(join(tmpdir(), "relay-journey-"));
  cleanups.push(() => { rmSync(controls, { recursive: true, force: true }); });
  writeFileSync(join(controls, "release"), "");
  const output: string[] = [];
  const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let origin = "";
  const { child, stop } = await startOwnedChild({
    command: process.execPath, args: ["--conditions=development", "--import", testProcessImport(), DASHBOARD_CHILD, profile.workspace, controls, "normal"],
    env: credentialKeychainTestEnvironment(process.env), readyMs: scaledMs(60_000), stopMs: 5_000, skipTerm: true, expectedExit: 0,
    async ready(started) {
      started.once("close", (code, signal) => { exited.resolve({ code, signal }); });
      origin = await listeningOrigin(started, output);
    },
  }).catch((cause: unknown) => { throw new Error(`the dashboard did not start\n${output.join("")}`, { cause }); });
  cleanups.push(stop, async () => {
    child.kill("SIGINT");
    assert.deepEqual(await exited.promise, { code: 0, signal: null }, output.join(""));
  });
  const searchFailure = join(controls, "fail-search");
  return { origin, output: () => output.join(""), stored: storedRows(profile.path),
    breakUcpathSearch() { writeFileSync(searchFailure, ""); },
    repairUcpathSearch() { rmSync(searchFailure); } };
}
