import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import type { LogoutRetentionWorld } from "./logout-retention-cases.js";

type PublicationState = { phase: string | undefined; writerCommitted: boolean; closeInjected: boolean };

function observeNativeWriter({ scenario, path }: LogoutRetentionWorld, state: PublicationState, checkpoint: (phase: string) => never) {
  const exec = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).exec.value;
  assert.ok(exec);
  DatabaseSync.prototype.exec = function (this: InstanceType<typeof DatabaseSync>, sql) {
    const result = exec.call(this, sql);
    if (state.phase === "commit-intent" && sql === "COMMIT") {
      state.writerCommitted = true;
      if (scenario === "logout-after-commit") checkpoint("after-commit");
    }
    return result;
  };
  const close = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).close.value;
  assert.ok(close);
  DatabaseSync.prototype.close = function (this: InstanceType<typeof DatabaseSync>) {
    if (scenario === "logout-writer-close" && state.phase === "commit-intent" && state.writerCommitted && !state.closeInjected
      && this.prepare("PRAGMA database_list").all().some(row => row.file === path)) {
      state.closeInjected = true; throw new Error("synthetic actual logout writer close refusal");
    }
    return close.call(this);
  };
}

export function observeLogoutPublication(world: LogoutRetentionWorld, cold: boolean) {
  const { scenario, profileId, marker, nonce, operations, root, workspace, readOperation } = world;
  const state: PublicationState = { phase: undefined, writerCommitted: false, closeInjected: false };
  const checkpoint = (phase: string): never => {
    const operation = readOperation(); assert.ok(operation.settlement);
    fs.writeFileSync(marker, JSON.stringify({ nonce, scenario, operationId: operation.operationId, profileId, phase, settlement: operation.settlement }), { mode: 0o600, flag: "wx", flush: true });
    process.kill(process.pid, "SIGKILL"); throw new Error("logout crash boundary did not terminate child");
  };
  let originalOperation: ReturnType<typeof readOperation> | undefined = cold ? readOperation() : undefined;
  const observePublication = () => {
    const operation = readOperation(); originalOperation ??= operation;
    assert.equal(operation.operationId, originalOperation.operationId); assert.equal(operation.profileId, profileId);
    assert.equal(operation.sessionGeneration, originalOperation.sessionGeneration); assert.deepEqual(operation.source, originalOperation.source);
    assert.equal(operation.at, originalOperation.at);
    if (operation.settlement === undefined) return;
    assert.equal(operation.phase, "cancelling"); state.phase = operation.settlement.phase;
    if (cold) {
      assert.equal(operation.settlement.requests.length, 1);
      if (state.phase === "commit-intent") assert.notEqual(operation.settlement.before, operation.settlement.after);
    }
  };
  observeNativeWriter(world, state, checkpoint);
  const rename = fs.renameSync, unlink = fs.unlinkSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (dirname(String(to)) === operations && String(to).endsWith(".json")) observePublication();
    if (scenario === "logout-ready" && String(to) === join(root, "machine", "profiles.json")) {
      const document = z.object({ profiles: z.array(z.object({ profileId: z.uuid(), lifecycle: z.string() })) }).parse(JSON.parse(fs.readFileSync(String(to), "utf8")));
      if (state.phase === "done" && document.profiles.find(row => row.profileId === profileId)?.lifecycle === "ready") checkpoint("ready");
    }
  };
  fs.unlinkSync = target => {
    const isOperation = dirname(String(target)) === operations && String(target).endsWith(".json");
    const operation = isOperation ? readOperation() : undefined;
    unlink(target);
    if (String(target) === join(workspace, ".tracker", "control", "profile-publication.json") && state.phase !== undefined
      && (scenario === `logout-${state.phase}` || scenario === "logout-third-image" && state.phase === "commit-intent")) checkpoint(state.phase);
    if (scenario === "logout-unlink" && operation !== undefined && state.phase === "done") {
      fs.writeFileSync(marker, JSON.stringify({ nonce, scenario, operationId: operation.operationId, profileId, phase: "unlink", settlement: operation.settlement }), { mode: 0o600, flag: "wx", flush: true });
      process.kill(process.pid, "SIGKILL");
    }
  };
  syncBuiltinESMExports();
  return state;
}

export async function forkLogoutRetentionChild({ scenario, workspace, profileId, nonce, controller, workerEntry }: LogoutRetentionWorld) {
  if (scenario !== "logout-exited-process" && scenario !== "logout-live-process" && scenario !== "logout-process-observation") return undefined;
  let liveProcess: { child: ChildProcess; closed: Promise<unknown>; diagnostics: { stderrBytes: number } } | undefined;
  const { fork } = await import("node:child_process");
  const { once } = await import("node:events");
  const { testProcessImport } = await import("../compiled-process.js");
  const { scaledMs } = await import("../time-scale.js");
  const { credentialKeychainTestEnvironment } = await import("../helpers/credential-keychain-fake.js");
  const { plantOldBuildArtifact } = await import("../helpers/storage/old-build-artifact.js");
  const child = fork(workerEntry, [String(controller.port), workspace, profileId, "logout-exit-only", nonce], {
    execArgv: ["--import", testProcessImport()], env: credentialKeychainTestEnvironment(process.env), stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const closed = once(child, "close");
  const diagnostics = { stderrBytes: 0 };
  child.stderr?.on("data", (bytes: Buffer) => { diagnostics.stderrBytes += bytes.length; if (diagnostics.stderrBytes > 65_536) child.kill("SIGKILL"); });
  try {
    const ready = await Promise.race([once(child, "message", { signal: AbortSignal.timeout(scaledMs(15_000)) }), closed.then(() => { throw new Error("logout nested child closed before birth proof"); })]);
    assert.deepEqual(ready[0], { scenario: "logout-exit-only", assertionsComplete: true }); assert.ok(child.pid);
    plantOldBuildArtifact(join(workspace, rebuildRuntimeIsolation.processLockRoot), "workers");
    if (scenario === "logout-exited-process") { assert.equal(child.kill("SIGTERM"), true); assert.deepEqual(await closed, [null, "SIGTERM"]); }
    else liveProcess = { child, closed, diagnostics };
  } finally {
    if (liveProcess === undefined) {
      if (child.exitCode === null && child.signalCode === null) assert.equal(child.kill("SIGKILL"), true);
      await closed; assert.equal(child.connected, false); assert.equal(diagnostics.stderrBytes, 0);
    }
  }
  return liveProcess;
}
