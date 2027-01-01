import type { fixedLayoutBindingEntries } from "./maintenance/fixed-layout.js";
import { file as backupFile, hash as backupHash } from "./maintenance/existing-data-backup-files.js";
import { constants, closeSync, fstatSync, lstatSync, openSync, writeFileSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { readPrivateFile } from "./configuration/credential-safe-file.js";
import { sameDirectory } from "./file-identity.js";
import { fsyncPath, privatePathRejects, replacePrivateFile, syncPrivateDescriptor } from "./private-path.js";
import { retainAuthoritySourceClosure } from "./source-closure.js";
import { assertWindowsPrivateParent } from "./windows-private-path.js";

function syncStage(stage: string, bytes: Buffer, prior: BigIntStats | undefined, mode?: "barrier") {
  if (process.platform === "win32") assertWindowsPrivateParent(dirname(stage));
  const descriptor = openSync(stage, prior ? constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) : "wx", 0o600);
  let identity: BigIntStats | undefined, primary: { error: unknown } | undefined;
  try {
    identity = fstatSync(descriptor, { bigint: true });
    if (privatePathRejects(stage, identity, "file-0600")) throw new Error("fixed-layout-stage-changed");
    if (prior && (identity.dev !== prior.dev || identity.ino !== prior.ino)) throw new Error("fixed-layout-stage-changed");
    if (!prior) writeFileSync(descriptor, bytes);
    syncPrivateDescriptor(descriptor, mode);
  } catch (error) { primary = { error }; }
  try { closeSync(descriptor); }
  catch (error) {
    throw retainAuthoritySourceClosure(primary ? [primary.error, error] : [error],
      { descriptor: { descriptor, ...(identity && { identity }) } });
  }
  if (primary) throw primary.error;
  if (!identity) throw new Error("fixed-layout-stage-changed");
  return { device: identity.dev, inode: identity.ino };
}

export function publishLayoutStage(stage: string, path: string, bytes: Buffer, options: {
  before(): void;
  resume?: boolean;
  mode?: "barrier" | undefined;
}) {
  const prior = options.resume ? lstatSync(stage, { bigint: true, throwIfNoEntry: false }) : undefined;
  if (prior) {
    const existing = readPrivateFile(stage, { label: "lock", maxBytes: bytes.length });
    if (!existing || !bytes.equals(existing.bytes) || !sameDirectory({ device: prior.dev, inode: prior.ino }, existing.identity)) throw new Error("fixed-layout-stage-changed");
  }
  const identity = syncStage(stage, bytes, prior, options.mode);
  const check = (name: string) => {
    const file = readPrivateFile(name, { label: "lock", maxBytes: bytes.length });
    if (!file || !sameDirectory(identity, file.identity) || !bytes.equals(file.bytes)
      || privatePathRejects(name, file.stat, "file-0600")) throw new Error("fixed-layout-stage-changed");
  };
  check(stage);
  options.before();
  check(stage);
  replacePrivateFile(stage, path);
  check(path);
  return identity;
}

export function publishLayoutBindings(bindings: ReturnType<typeof fixedLayoutBindingEntries>, options: {
  target: string; held(): void; checkStage(): void; operationId: string;
}) {
  const { target, operationId } = options;
  options.checkStage();
  const identities = new Map(bindings.map(row => [row.role, backupFile(join(target, row.tree, row.path)).identity]));
  const check = () => {
    options.held();
    for (const row of bindings) {
      const expected = identities.get(row.role);
      if (!expected || !sameDirectory(expected, backupFile(join(target, row.tree, row.path)).identity)) throw new Error("fixed-layout-binding-changed");
    }
  };
  let first = true;
  for (const binding of bindings) {
    check();
    const path = join(target, binding.tree, binding.path);
    if (backupHash(backupFile(path, "managed data").bytes) === binding.after) continue;
    const stage = join(dirname(path), `.fixed-layout-${operationId}.stage`);
    if (first) options.checkStage();
    identities.set(binding.role, publishLayoutStage(stage, path, Buffer.from(binding.content), { resume: first, before: check }));
    first = false;
    fsyncPath(dirname(path));
  }
  check();
}
