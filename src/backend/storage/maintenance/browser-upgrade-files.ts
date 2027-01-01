import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { InstallationLease } from "../admission/installation.js";
import type { OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { proveProfileRootsUnused } from "./process-closure.js";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { BrowserRootUnavailableError, assertPrivateProfilePath } from "../browser-profile-probe.js";
import { fileIdentityObservation, fileStatus, sameDirectory } from "../file-identity.js";
import { noSymlinkAncestry, readPrivateFile, type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { fsyncPath, replacePrivateFile, writePrivateStage } from "../private-path.js";

export const encode = (value: unknown): Buffer => Buffer.from(canonicalJsonStringify(value));
export const hash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
export const same = (left: unknown, right: unknown): boolean => canonicalJsonStringify(left) === canonicalJsonStringify(right);
export const refuse = (message: string): never => { throw new BrowserRootUnavailableError({ cause: new Error(`browser-root-upgrade-${message}`) }); };

export function proveUnusedRoots(lease: InstallationLease, operation: OfflineMaintenanceOperation, held: () => void) {
  return (roots: readonly string[]): void => {
    held();
    try { if (roots.length > 0) proveProfileRootsUnused(roots); }
    catch (error) {
      const failure = retainAuthoritySourceClosure([error], { admission: lease, restore: operation });
      lease.retainSourceClosure(failure); throw failure;
    }
  };
}

export function upgradeFiles(state: string, held: () => void) {
  const ancestors = new Map<string, DirectoryIdentity>();
  const read = (name: string) => {
    held(); if (!noSymlinkAncestry(dirname(name), ancestors)) return undefined;
    return readPrivateFile(name, { label: "lock", maxBytes: 2 * 1024 * 1024 });
  };
  const required = (name: string) => read(name) ?? refuse("file-missing");
  const decode = (bytes: Buffer): unknown => JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  const witness = (file: NonNullable<ReturnType<typeof read>>) => ({ ...fileIdentityObservation(file.identity), digest: hash(file.bytes) });
  const assertFile = (name: string, expected: Parameters<typeof sameDirectory>[1] & { digest: string }) => {
    const file = required(name);
    if (!sameDirectory(file.identity, expected) || hash(file.bytes) !== expected.digest) refuse("file-substituted");
    return file;
  };
  const publish = (name: string, value: unknown): void => {
    const stage = `${name}.${randomUUID()}.tmp`, bytes = encode(value), before = read(name);
    writePrivateStage(stage, bytes); fsyncPath(dirname(name));
    const written = required(stage);
    if (!written.bytes.equals(bytes)) refuse("stage-changed");
    const current = read(name);
    if (before === undefined ? current !== undefined : current === undefined || !sameDirectory(before.identity, current.identity)
      || !before.bytes.equals(current.bytes)) refuse("publication-source-changed");
    replacePrivateFile(stage, name); fsyncPath(dirname(name));
    const observed = required(name);
    if (!sameDirectory(observed.identity, written.identity) || !observed.bytes.equals(bytes)) refuse("publication-unproved");
  };
  const rootPath = (relative: string) => join(state, ...relative.split("/"));
  const identityAt = (directory: string) => {
    assertPrivateProfilePath(state, directory);
    const value = fileStatus(directory, true);
    if (value === undefined) return undefined;
    if (!value.isDirectory()) refuse("directory-type");
    return fileIdentityObservation({ device: value.dev, inode: value.ino });
  };
  return { read, required, decode, witness, assertFile, publish, rootPath, identityAt };
}
