import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { fileIdentityObservation } from "../configuration/credential-safe-file.js";
import { descriptorStatus, fileChanged, fileModified, fileStatus, privateFileNumber } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { fail, privateDirectory } from "./installation/control-files.js";
import type { InstallationLocator } from "./installation/locator-records.js";
import { CONTROL, MARKER, fixedLockRoot } from "./installation/root-ownership.js";
import { assertNoSymlinkComponents, lstatMaybe } from "./process-root.js";

function custodyFileStatus(path: string, maxBytes: number) {
  const parent = dirname(path), before = fileStatus(path);
  if (realpathSync(parent) !== parent || !fileStatus(parent).isDirectory() || !before.isFile() || before.isSymbolicLink()
    || (before.nlink !== 1 && before.nlink !== 1n) || before.size > maxBytes || privatePathRejects(path, before, "private")) throw new Error("worker-process-recovery-file-unsafe");
  return before;
}

function readProcessCustodyFile(path: string, maxBytes = 1_048_576) {
  const before = custodyFileStatus(path, maxBytes);
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer | undefined, primary: { error: unknown } | undefined;
  try {
    const opened = descriptorStatus(descriptor);
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("worker-process-recovery-source-changed");
    bytes = readFileSync(descriptor);
    const after = descriptorStatus(descriptor);
    const live = fileStatus(path);
    const identity = (stat: typeof before) => [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, fileModified(stat), fileChanged(stat)].map(value => typeof value === "bigint" ? value.toString() : value);
    if (canonicalJsonStringify(identity(before)) !== canonicalJsonStringify(identity(after))
      || canonicalJsonStringify(identity(before)) !== canonicalJsonStringify(identity(live)) || bytes.length !== privateFileNumber(before.size)) throw new Error("worker-process-recovery-source-changed");
  } catch (error) { primary = { error }; }
  try { closeSync(descriptor); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { descriptor: { descriptor, identity: before } }); }
  if (primary !== undefined) throw primary.error;
  if (bytes === undefined) throw new Error("worker-process-recovery-read-unproved");
  return { bytes, witness: { path, ...fileIdentityObservation({ device: before.dev, inode: before.ino }), digest: createHash("sha256").update(bytes).digest("hex") } };
}

export function inspectFlatOfflineRunMaintenance(workspacePath: string, readLocator: (control: string, workspace: string) => InstallationLocator) {
  const workspace = realpathSync(workspacePath), control = join(workspace, CONTROL);
  if (resolve(workspacePath) !== workspace) fail("worker-process-recovery-workspace-unsafe");
  assertNoSymlinkComponents(control); privateDirectory(control);
  const locator = readLocator(control, workspace), state = join(workspace, rebuildRuntimeIsolation.stateRoot),
    artifacts = join(workspace, rebuildRuntimeIsolation.artifactRoot), locks = fixedLockRoot(workspace);
  if (locator.stateRoot !== state || locator.artifactRoot !== artifacts
    || [join(state, "machine"), join(state, "profiles"), ...["journal.json", "profile-registry.json", "profile-flat-claim.json", "profile-publication.json", "profile-owner-claims"]
      .map(name => join(control, name))].some(path => lstatMaybe(path) !== undefined)) fail("worker-process-recovery-flat-source-unproved");
  const witnesses = [join(control, "installation.json"), join(control, "locator.json"), join(state, MARKER), join(artifacts, MARKER)]
    .map(path => readProcessCustodyFile(path).witness);
  return { workspace, installationId: locator.installationId, processLockRoot: locks, witnesses,
    roots: [state, artifacts, locks].map(path => {
      assertNoSymlinkComponents(path);
      const stat = fileStatus(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || privatePathRejects(path, stat, "group-write")) fail("worker-process-recovery-root-unsafe");
      return { path, ...fileIdentityObservation({ device: stat.dev, inode: stat.ino }, { preserveSafeNumbers: true }), mode: privateFileNumber(stat.mode), owner: privateFileNumber(stat.uid) };
    }) };
}
