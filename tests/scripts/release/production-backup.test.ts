import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareShutdownVerification } from "../../../scripts/release/production-backup.js";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { authoritySourceDatabaseIdentity } from "../../../src/backend/storage/sqlite/database-identity.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../src/models/config/authority-schema-versions.js";

vi.mock("../../../src/backend/app/config/runtime-isolation.js", async original => ({
  ...await original<typeof import("../../../src/backend/app/config/runtime-isolation.js")>(), applicationDataWorkspace: vi.fn(),
}));

const profileId = randomUUID(), installationId = randomUUID();
const requestedAt = "2025-01-01T00:00:00.000Z";
let workspace: string;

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
}

it("confirms a newly verified shutdown copy and its logs beside an older receipt", async () => {
  publish("stale");
  const verify = prepareShutdownVerification(profileId);
  publish();
  await expect(verify(requestedAt)).resolves.toBeUndefined();
});

it.each(["missing", "preexisting", "stale", "workspace", "installation", "source", "bytes", "logs"])(
  "refuses shutdown evidence with a %s problem", async problem => {
    if (problem === "preexisting") publish();
    const verify = prepareShutdownVerification(profileId);
    if (problem !== "missing" && problem !== "preexisting") publish(problem);
    await expect(verify(requestedAt)).rejects.toThrow();
  },
);
