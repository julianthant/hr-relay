import { fileStatus, privateFileNumber } from "../file-identity.js";
import type { OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type RuntimeAdmission } from "../admission/admission.js";
import { noSymlinkAncestry, removeExactPath, type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { fsyncPath, privatePathRejects } from "../private-path.js";
import { diagnosticStageName } from "./stored-artifact.js";

function probeRecordedOwner(ownerPid: number): Readonly<{
  state: "dead" | "not-proven-dead";
}> {
  try {
    process.kill(ownerPid, 0);
    return Object.freeze({ state: "not-proven-dead" });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return Object.freeze({ state: "dead" });
    }
    if (error instanceof Error && "code" in error && error.code === "EPERM") {
      return Object.freeze({ state: "not-proven-dead" });
    }
    throw new Error(`cannot determine whether artifact temp owner ${ownerPid} is alive`, { cause: error });
  }
}

export function deadArtifactTemp(name: string) {
  const match = /^([a-f0-9]{64})\.([1-9][0-9]{0,9})\.([a-f0-9-]{36})\.tmp$/u.exec(name);
  if (match === null || !z.uuidv4().safeParse(match[3]).success) return undefined;
  const pid = Number(match[2]);
  if (pid > 0x7fff_ffff || pid === process.pid || probeRecordedOwner(pid).state !== "dead") return undefined;
  return { digest: match[1], pid };
}

export function reclaimStartupArtifactStages(machine: RuntimeAdmission, profileId: string, operation: OfflineMaintenanceOperation): number {
  const root = join(machine.stateRoot, "profiles", z.uuid().parse(profileId), "artifacts");
  const assertHeld = () => { machine.machine.assertOfflineMaintenance(operation); machine.checks.assertStateRoot(root); };
  assertHeld();
  const ancestry = new Map<string, DirectoryIdentity>();
  if (!noSymlinkAncestry(root, ancestry)) return 0;
  const names = readdirSync(root);
  let removed = 0;
  for (const name of names) {
    const owner = deadArtifactTemp(name);
    if (owner === undefined) continue;
    const path = join(root, name), status = fileStatus(path);
    if (!status.isFile() || privatePathRejects(path, status, "file-0600")) continue;
    const links = privateFileNumber(status.nlink);
    if (links !== 1) {
      if (links !== 2 || !hasPublishedSibling(root, names, owner, status)) continue;
    }
    assertHeld();
    noSymlinkAncestry(root, ancestry);
    removeExactPath(path, { device: status.dev, inode: status.ino }, false, "artifact-stage-custody-changed");
    removed++;
  }
  if (removed > 0) fsyncPath(root);
  return removed;
}

function hasPublishedSibling(root: string, names: string[], owner: NonNullable<ReturnType<typeof deadArtifactTemp>>,
  status: { dev: number | bigint; ino: number | bigint }) {
  const diagnosticPrefix = `${owner.digest}.${owner.pid}.`;
  const hasPublishedLink = (entry: string) => {
    const candidate = fileStatus(join(root, entry), true);
    return candidate?.isFile() === true && candidate.dev === status.dev && candidate.ino === status.ino;
  };
  return hasPublishedLink(`${owner.digest}.artifact`) || names.some(entry =>
    entry.startsWith(diagnosticPrefix) && diagnosticStageName.test(entry) && hasPublishedLink(entry));
}
