import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { z } from "zod";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { UcpathContactPageSnapshotSchema } from "../../../../src/models/ui/ucpath-emergency-contact.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { type BoundProfileStorageFixture } from "../admission-fixture.js";
import { registerBoundProfile, unregisterBoundProfile } from "../synthetic-database-admission.js";
const MemberStageSeedSchema = z.strictObject({
  ticks: z.number(), approvedReadFailed: z.boolean(), failuresRemaining: z.number(), failAfterSave: z.boolean(),
  snapshotReads: z.number(), recordReads: z.number(), wall: z.string(), monotonic: z.number(), mintedIds: z.int().nonnegative(),
  contacts: z.array(z.strictObject({ emplId: z.string(), persisted: UcpathContactPageSnapshotSchema,
    submissions: z.array(UcpathContactPageSnapshotSchema) })),
});
export const MemberStageTemplateSchema = z.strictObject({
  workspace: z.string(), profileId: z.string(), dbRelative: z.string(), seed: MemberStageSeedSchema,
});
export type MemberStageSeed = z.infer<typeof MemberStageSeedSchema>;
export type MemberStageTemplate = z.infer<typeof MemberStageTemplateSchema>;
export type ProfileLocation = Pick<MemberStageTemplate, "workspace" | "profileId" | "dbRelative">;
export function profileLocation(profile: BoundProfileStorageFixture): ProfileLocation {
  const { workspace, path, admission } = profile;
  const dbRelative = relative(workspace, path);
  assert.equal(dbRelative.startsWith(".."), false);
  return { workspace, profileId: admission.profileBinding.profileId, dbRelative };
}
function replaceBytes(bytes: Buffer, from: string, to: string) {
  const needle = Buffer.from(from), next = Buffer.from(to), chunks: Buffer[] = [];
  let start = 0, index = bytes.indexOf(needle);
  if (index === -1) return bytes;
  while (index !== -1) {
    chunks.push(bytes.subarray(start, index), next);
    start = index + needle.length;
    index = bytes.indexOf(needle, start);
  }
  chunks.push(bytes.subarray(start));
  return Buffer.concat(chunks);
}

export function retargetFiles(root: string, databasePath: string, from: string, to: string) {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop(); assert.ok(current);
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!entry.isFile() || path === databasePath || path.endsWith("-wal") || path.endsWith("-shm")) continue;
      const bytes = readFileSync(path), replaced = replaceBytes(bytes, from, to);
      if (replaced !== bytes) writeFileSync(path, replaced);
    }
  }
}
export function resetProcessLocks(workspace: string) {
  const locks = join(workspace, rebuildRuntimeIsolation.processLockRoot);
  rmSync(locks, { recursive: true, force: true });
  mkdirSync(locks, { recursive: true, mode: 0o700 });
}

export async function copyWorkspace(template: ProfileLocation, retargetWorkspace: (root: string, from: string, to: string, dbRelative: string) => void): Promise<BoundProfileStorageFixture> {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-ec-copy-")));
  let lifetime: Awaited<ReturnType<typeof RuntimeLifetimeLock.acquire>> | undefined;
  let machine: ReturnType<typeof acquireEntrypointAdmission> | undefined;
  let admission: ReturnType<ReturnType<typeof acquireEntrypointAdmission>["profiles"]["admitProfile"]> | undefined;
  let registered = false;
  try {
    cpSync(template.workspace, workspace, { recursive: true });
    resetProcessLocks(workspace);
    retargetWorkspace(workspace, template.workspace, workspace, template.dbRelative);
    lifetime = await RuntimeLifetimeLock.acquire(0);
    machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    admission = machine.profiles.admitProfile(template.profileId);
    assert.equal(join(admission.stateRoot, "state.db"), join(workspace, template.dbRelative));
    registerBoundProfile(admission, machine);
    registered = true;
  } catch (error) {
    await discardCopy(error, workspace, { registered, admission, machine, lifetime });
    throw error;
  }
  assert.ok(lifetime !== undefined && machine !== undefined && admission !== undefined);
  const openedLifetime = lifetime, openedMachine = machine, openedAdmission = admission;
  let closed = false;
  return { workspace, get machine() { return openedMachine; }, get admission() { return openedAdmission; }, stateRoot: openedAdmission.stateRoot, path: join(openedAdmission.stateRoot, "state.db"),
    async close() {
      if (closed) return;
      closed = true;
      unregisterBoundProfile(openedAdmission); openedAdmission.release(); openedMachine.release(); await openedLifetime.close();
      rmSync(workspace, { recursive: true, force: true });
    } };
}

async function discardCopy(error: unknown, workspace: string, state: {
  lifetime: Awaited<ReturnType<typeof RuntimeLifetimeLock.acquire>> | undefined;
  machine: ReturnType<typeof acquireEntrypointAdmission> | undefined;
  admission: ReturnType<ReturnType<typeof acquireEntrypointAdmission>["profiles"]["admitProfile"]> | undefined;
  registered: boolean;
}) {
  const { registered, admission, machine, lifetime } = state;
  const failures = [error];
  if (registered && admission !== undefined) try { unregisterBoundProfile(admission); } catch (cleanup) { failures.push(cleanup); }
  if (admission !== undefined) try { admission.release(); } catch (cleanup) { failures.push(cleanup); }
  if (machine !== undefined) try { machine.release(); } catch (cleanup) { failures.push(cleanup); }
  if (lifetime !== undefined) try { await lifetime.close(); } catch (cleanup) { failures.push(cleanup); }
  try { rmSync(workspace, { recursive: true, force: true }); } catch (cleanup) { failures.push(cleanup); }
  if (failures.length > 1) throw new AggregateError(failures, "copied profile admission failed");
}
