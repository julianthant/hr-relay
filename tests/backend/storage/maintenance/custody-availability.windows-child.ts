import assert from "node:assert/strict";
import { onTestFailed } from "vitest";
import type { Clock } from "../../../../src/rules/time/clock.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { credentialKeychainTestEnvironment } from "../../../support/helpers/credential-keychain-fake.js";
import { captureNode } from "../../../support/helpers/owned-child.js";
import { maskedStage } from "./custody-availability.windows-diagnostics.js";

export const childDiagnostics = `
    const { channel } = await import("node:diagnostics_channel");
    const { profileProcessQuery } = await import("./src/backend/storage/maintenance/process-closure.ts");
    const { custodyFailureStage } = await import("./src/backend/storage/maintenance/windows-root-custody.ts");
    let calls = 0, stage, matched = false, injected = false;
    channel("relay.windows.process-query").subscribe(event => { if (event === "query") calls++; });
    const query = profileProcessQuery.spawnSync;
    profileProcessQuery.spawnSync = function (...args) {
      calls++;
      return query.apply(this, args);
    };
    channel("relay.windows.backup-refusal").subscribe(value => { stage = value; });
    function report(phase, error) {
      const seen = new Set();
      while (error instanceof Error && !seen.has(error)) {
        seen.add(error);
        stage ??= custodyFailureStage(error);
        error = error.cause;
      }
      process.stdout.write(["custody", phase, calls, matched, injected, stage ?? "unknown"].join(":") + "\\n");
    }
`;

function childReport(output: unknown) {
  const lines = typeof output === "string" ? output.split(/\r?\n/u) : [];
  const reports: string[] = [];
  for (const line of lines) {
    const match = /^custody:(move-start|move-published|move-refused|backup-start|backup-closure|close-injection|lock-start|lock-closure|close-complete):(\d{1,6}):(true|false):(true|false):(.+)$/u.exec(line);
    if (match) reports.push(`${match[1]} calls=${match[2]} matched=${match[3]} injected=${match[4]} stage=${maskedStage(match[5])}`);
  }
  return reports.join(" / ") || "child phase unavailable";
}

export async function maskedChild(child: ReturnType<typeof captureNode>) {
  let report = "child phase unavailable";
  onTestFailed(() => { process.stderr.write(`Windows backup ${report}\n`); });
  try {
    const result = await child;
    report = childReport(result.stdout);
    return result;
  } catch (error) {
    report = childReport(error instanceof Error && "stdout" in error ? error.stdout : undefined);
    const code = error instanceof Error && "code" in error && error.code === 73 ? 73 : "unexpected";
    throw Object.assign(new Error(report), { code });
  }
}

const closeHook = `
    const stream = fs.createReadStream;
    const close = fs.close;
    let target;
    fs.createReadStream = (path, options) => {
      const reader = stream(path, options);
      if (String(path).endsWith(".sqlite.tmp")) reader.once("open", fd => { target = fd; });
      return reader;
    };
    function finishClose(fd, error, callback) {
      if (fd !== target) return callback(error);
      matched = true;
      if (!error) injected = true;
      target = undefined;
      callback(error ?? new Error("close failed"));
    }
    const nativeError = new Error("native close failed");
    target = -1;
    finishClose(-1, nativeError, error => assert.equal(error, nativeError));
    assert.ok(matched);
    assert.equal(injected, false);
    matched = false;
    fs.close = (fd, callback) => close(fd, error => finishClose(fd, error, callback));
`;

export async function checkCloseFailure(workspace: string) {
  const { stderr } = await maskedChild(captureNode(["--import", testProcessImport(), "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    import { backupNotedPeopleAtCleanShutdown } from "./src/backend/app/composition/shutdown-backup.ts";
    import { hasUnprovedSourceClosure } from "./src/backend/storage/source-closure.ts";
    import { systemClock } from "./src/rules/time/clock.ts";
    ${childDiagnostics}
    ${closeHook}
    syncBuiltinESMExports();
    const lock = await RuntimeLifetimeLock.acquire(0);
    report("backup-start");
    try {
      await assert.rejects(backupNotedPeopleAtCleanShutdown(process.argv[1], lock, systemClock), hasUnprovedSourceClosure, "backup-closure");
    } finally { report("backup-closure"); }
    report("close-injection");
    assert.ok(matched, "close-target");
    report("lock-start");
    try {
      await assert.rejects(lock.close(), hasUnprovedSourceClosure, "lock-closure");
    } finally { report("lock-closure"); }
    report("close-complete");
    process.exit(0);
  `, workspace], { env: credentialKeychainTestEnvironment(process.env), timeoutMs: 60_000 }));
  assert.doesNotMatch(stderr, /Backup not made|Backup made/u);
}

export async function freshStartupWarnings(workspace: string, clock: Clock) {
  const { stderr } = await captureNode(["--import", testProcessImport(), "--input-type=module", "-e", `
    import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    import { initializeRegisteredPersonStores } from "./src/backend/app/composition/startup-person-stores.ts";
    import { manualClock } from "./src/rules/time/clock.ts";
    const lock = await RuntimeLifetimeLock.acquire(0);
    try { await initializeRegisteredPersonStores(process.argv[1], lock, { primaryDisplay: null }, manualClock(new Date(process.argv[2]))); }
    finally { await lock.close(); }
  `, workspace, clock.now().toISOString()], { env: credentialKeychainTestEnvironment(process.env), timeoutMs: 60_000 });
  return stderr.split("An unfinished backup file could not be identified.").length - 1;
}
