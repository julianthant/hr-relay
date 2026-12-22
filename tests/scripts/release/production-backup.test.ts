import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { assertNoOutstandingShutdownQuit, beginShutdownQuit, verifyStoppedShutdown } from "../../../scripts/release/production-backup.js";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { authoritySourceDatabaseIdentity } from "../../../src/backend/storage/sqlite/database-identity.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../src/models/config/authority-schema-versions.js";

vi.mock("../../../src/backend/app/config/runtime-isolation.js", async original => ({
  ...await original<typeof import("../../../src/backend/app/config/runtime-isolation.js")>(), applicationDataWorkspace: vi.fn(),
}));

const profileId = randomUUID(), installationId = randomUUID();
const requestedAt = "2025-01-01T00:00:00.000Z";
const binding = { profileId, requestedAt, epoch: 3, runtimeGeneration: 4, commandId: randomUUID() };
let workspace: string;
const holdDirectory = () => join(workspace, ".tracker", "control", "release-quit-hold");
const holdPath = () => join(holdDirectory(), "intent.json");

beforeEach(() => {
  workspace = mkdtempSync(join(realpathSync(tmpdir()), "release-backup-"));
  vi.mocked(applicationDataWorkspace).mockReturnValue(workspace);
  const control = join(workspace, ".tracker", "control");
  mkdirSync(control, { recursive: true, mode: 0o700 });
  writeFileSync(join(control, "installation.json"), JSON.stringify({ schemaVersion: 1, installationId, workspace }), { mode: 0o600 });
});

afterEach(() => rmSync(workspace, { recursive: true, force: true }));

function publish(problem = "") {
  const directory = join(workspace, rebuildRuntimeIsolation.stateRoot, "profiles", profileId, "backups", "authority");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const createdAt = problem === "stale" ? "2024-12-31T23:59:59.999Z" : requestedAt;
  const backupFileName = `authority-g3-${createdAt.replaceAll(/\D/gu, "")}-${randomUUID()}.shutdown.sqlite`;
  const path = join(directory, backupFileName);
  const binding = { profileId: problem === "workspace" ? randomUUID() : profileId, installationId: problem === "installation" ? randomUUID() : installationId };
  const identity = { ...binding, applicationId: AUTHORITY_APPLICATION_ID, schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
    authorityGeneration: 3, pageCount: 1, authorityContentFingerprint: "a".repeat(64) };
  const digest = { byteSize: 4, sha256: createHash("sha256").update("copy").digest("hex") };
  const manifest = {
    kind: "hrauto-authority-backup", manifestVersion: 4, backupFileName, createdAt, ...identity, ...digest,
    sourceDatabaseIdentity: problem === "source" ? "b".repeat(64) : authoritySourceDatabaseIdentity({ kind: "profile", binding }),
    logFiles: { timeline: digest, dashboard: digest },
    verification: { ...identity, observedAt: createdAt, state: "verified", observedFrom: "backup-copy", quickCheck: "ok",
      foreignKeyViolations: 0, invariantViolations: [], exactTableRegistry: true },
  };
  writeFileSync(path, problem === "bytes" ? "edit" : "copy", { mode: 0o600 });
  writeFileSync(path + ".timeline.db", "copy", { mode: 0o600 });
  if (problem !== "logs") writeFileSync(path + ".dashboard.db", "copy", { mode: 0o600 });
  writeFileSync(path + ".manifest.json", JSON.stringify(manifest), { mode: 0o600 });
  return backupFileName + ".manifest.json";
}

it("confirms a newly verified shutdown copy and its logs beside an older receipt", async () => {
  const prior = publish("stale");
  const hold = beginShutdownQuit(binding);
  expect(JSON.parse(readFileSync(holdPath(), "utf8"))).toEqual({ schemaVersion: 1, workspace, installationId, ...binding, prior: [prior] });
  expect(assertNoOutstandingShutdownQuit).toThrow("outstanding release quit");
  publish();
  const assertStopped = vi.fn();
  await expect(hold.complete(assertStopped)).resolves.toBeUndefined();
  expect(assertStopped).toHaveBeenCalledTimes(2);
  expect(assertNoOutstandingShutdownQuit).not.toThrow();
  const next = beginShutdownQuit({ ...binding, commandId: randomUUID() });
  await expect(hold.complete(assertStopped)).rejects.toThrow("already been attempted");
  expect(next.assertHeld).not.toThrow();
});

it.each(["missing", "preexisting", "stale", "workspace", "installation", "source", "bytes", "logs", "ambiguous"])(
  "refuses shutdown evidence with a %s problem", async problem => {
    if (problem === "preexisting") publish();
    const hold = beginShutdownQuit(binding);
    if (problem !== "missing" && problem !== "preexisting") publish(problem);
    if (problem === "ambiguous") publish();
    await expect(hold.complete(vi.fn())).rejects.toThrow("Could not verify the shutdown backup");
    expect(assertNoOutstandingShutdownQuit).toThrow("outstanding release quit");
  },
);

it("refuses to clear a valid backup when stopped custody is lost during verification", async () => {
  const hold = beginShutdownQuit(binding);
  publish();
  const assertStopped = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("Custody ended"); });
  await expect(hold.complete(assertStopped)).rejects.toThrow("stopped custody");
  expect(assertStopped).toHaveBeenCalledTimes(2);
  expect(assertNoOutstandingShutdownQuit).toThrow("outstanding release quit");
});

it.each(["lost", "replaced", "changed installation"])("refuses a valid backup with %s quit proof", async problem => {
  const hold = beginShutdownQuit(binding);
  publish();
  if (problem === "changed installation") {
    writeFileSync(join(workspace, ".tracker", "control", "installation.json"),
      JSON.stringify({ schemaVersion: 1, installationId: randomUUID(), workspace }));
  } else {
    const path = holdPath();
    renameSync(path, join(workspace, "old-intent.json"));
    if (problem === "replaced") writeFileSync(path, readFileSync(join(workspace, "old-intent.json")), { mode: 0o600 });
  }
  await expect(hold.complete(vi.fn())).rejects.toThrow("Could not verify the shutdown backup");
  const refusal = problem === "lost" ? "original intent is missing" : problem === "replaced" ? "outstanding release quit" : "conflicts with the current installation";
  expect(assertNoOutstandingShutdownQuit).toThrow(refusal);
});

it("blocks a stopped retry that finds a matching backup without the original quit reply", async () => {
  const first = beginShutdownQuit(binding);
  const original = readFileSync(holdPath());
  publish();
  const assertStopped = vi.fn();
  await expect(verifyStoppedShutdown(assertStopped)).rejects.toThrow("original authenticated reply");
  expect(assertStopped).toHaveBeenCalled();
  expect(() => beginShutdownQuit({ ...binding, commandId: randomUUID() })).toThrow("outstanding release quit");
  expect(readFileSync(holdPath())).toEqual(original);
  expect(first.assertHeld).not.toThrow();
});

it("allows an ordinary stopped path with no outstanding release quit", async () => {
  const assertStopped = vi.fn();
  await expect(verifyStoppedShutdown(assertStopped)).resolves.toBeUndefined();
  expect(assertStopped).toHaveBeenCalled();
});

it.each(["malformed", "public", "symlink"])("refuses and preserves a %s hold", problem => {
  const path = holdPath();
  mkdirSync(holdDirectory(), { mode: 0o700 });
  if (problem === "symlink") symlinkSync("missing.json", path);
  else {
    writeFileSync(path, "{", { mode: 0o600 });
    if (problem === "public") chmodSync(path, 0o644);
  }
  expect(assertNoOutstandingShutdownQuit).toThrow("untrusted");
  expect(() => beginShutdownQuit(binding)).toThrow("untrusted");
  if (problem !== "symlink") expect(readFileSync(path, "utf8")).toBe("{");
});
