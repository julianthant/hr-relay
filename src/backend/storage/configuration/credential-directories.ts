import { sameDirectory, fileIdentityObservation, fileTimestampMilliseconds, privateFileNumber, fileStatus, type DirectoryIdentity } from "../file-identity.js";
import { createPrivateDirectory, fsyncPath, privatePathRejects } from "../private-path.js";
import { lstatSync, unlinkSync, readdirSync } from "node:fs";
import { join, parse, relative, resolve } from "node:path";

export const CREDENTIAL_DIRECTORY_MODE = 0o700;
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

export function noSymlinkAncestry(path: string, identities: Map<string, DirectoryIdentity>): boolean {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const segments = absolute.slice(root.length).split(/[/\\]+/u).filter((segment) => segment !== "");
  let cursor = root;
  const paths = [root, ...segments.map((segment) => { cursor = join(cursor, segment); return cursor; })];
  for (const component of paths) {
    const status = process.platform === "win32"
      ? lstatSync(component, { bigint: true, throwIfNoEntry: false })
      : lstatSync(component, { throwIfNoEntry: false });
    const prior = identities.get(component);
    if (status === undefined) {
      if (prior !== undefined) throw new Error("directory-integrity: credential ancestor disappeared");
      return false;
    }
    if (status.isSymbolicLink()) throw new Error("directory-integrity: credential path ancestry contains a symbolic link");
    if (!status.isDirectory()) throw new Error("directory-integrity: credential path ancestry contains a non-directory");
    if (privatePathRejects(component, status, "ancestor")) {
      throw new Error("directory-integrity: credential ancestor is group/world-writable without sticky protection or has an untrusted owner");
    }
    const observed = { device: status.dev, inode: status.ino };
    if (prior !== undefined && !sameDirectory(prior, observed)) throw new Error("directory-integrity: credential ancestor identity changed");
    identities.set(component, observed);
  }
  return true;
}

export function statDirectory(path: string, label: string, exactMode?: typeof CREDENTIAL_DIRECTORY_MODE): DirectoryIdentity {
  let status;
  try {
    status = process.platform === "win32" ? lstatSync(path, { bigint: true }) : lstatSync(path);
  } catch {
    throw new Error(`directory-integrity: ${label} is unavailable`);
  }
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new Error(`directory-integrity: ${label} is not a private directory`);
  }
  if (privatePathRejects(path, status, "owner")) {
    throw new Error(`directory-integrity: ${label} is owned by another user`);
  }
  if (exactMode !== undefined && privatePathRejects(path, status, "directory-0700")) {
    throw new Error(`directory-integrity: ${label} permissions must be 0700`);
  }
  return { device: status.dev, inode: status.ino };
}

export function removeExactPath(
  path: string,
  expected: Parameters<typeof sameDirectory>[1],
  missingIsSettled: boolean,
  changedMessage: string,
): boolean {
  let status;
  try {
    status = fileStatus(path, true);
  } catch (error) {
    throw new Error(changedMessage, { cause: error });
  }
  if (status === undefined) {
    if (missingIsSettled) return false;
    throw new Error(changedMessage);
  }
  if (!status.isFile() || status.isSymbolicLink()
    || !sameDirectory({ device: status.dev, inode: status.ino }, expected)
    || privatePathRejects(path, status, "owner")) {
    throw new Error(changedMessage);
  }
  unlinkSync(path);
  return true;
}

export function ensureChildDirectory(
  parent: string,
  child: string,
  label: string,
  modes: Readonly<{ creationMode: number; requiredMode?: typeof CREDENTIAL_DIRECTORY_MODE }>
): void {
  const { creationMode, requiredMode } = modes;
  statDirectory(parent, `${label} parent`);
  try {
    createPrivateDirectory(child, { mode: creationMode });
    fsyncPath(parent);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw new Error(`directory-integrity: ${label} could not be created`, { cause: error });
    }
  }
  statDirectory(child, label, requiredMode);
}

export function unpublishedDraftAbortMembership(root: string) {
  const entries: { path: string; directory: boolean; device: number | string; inode: number | string; size: number; mode: number; modified: number; changed: number }[] = [];
  const visit = (path: string): void => {
    const info = fileStatus(path);
    if (info.isSymbolicLink() || !info.isFile() && !info.isDirectory() || info.isFile() && privateFileNumber(info.nlink) !== 1
      || privatePathRejects(path, info, "group-write")) throw new Error("profile-draft-abort-membership-unsafe");
    entries.push({ path: relative(root, path), directory: info.isDirectory(),
      ...fileIdentityObservation({ device: info.dev, inode: info.ino }, { preserveSafeNumbers: true }), size: privateFileNumber(info.size),
      mode: privateFileNumber(info.mode), ...fileTimestampMilliseconds(info) });
    if (info.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
  };
  visit(root); return entries;
}
