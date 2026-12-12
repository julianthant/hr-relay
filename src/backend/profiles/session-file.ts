import { realpathSync, openSync, constants, readFileSync, closeSync } from "node:fs";
import { resolve, relative, dirname } from "node:path";
import type { SessionContext } from "./session-context.js";
import type { ProfileRefusal } from "./profile-session.js";
import { requireSession } from "./session-authority.js";
import { withProfileLock } from "./registry.js";
import { type DirectoryIdentity, noSymlinkAncestry } from "../storage/configuration/credential-safe-file.js";
import { fileStatus, privateFileNumber, descriptorStatus, fileModified, fileChanged } from "../storage/file-identity.js";
import { privatePathRejects } from "../storage/private-path.js";

function contained(profileRoot: string, candidate: string): string {
  const root = realpathSync(profileRoot);
  const path = resolve(root, candidate);
  const remainder = relative(root, path);
  if (remainder.startsWith("..") || remainder === "") throw new Error("profile path escapes its root");
  return path;
}

export function readFile(ctx: SessionContext, token: string, relativePath: string): Uint8Array | ProfileRefusal {
  const initial = requireSession(ctx, token);
  if ("state" in initial) return initial;
  return withProfileLock(ctx.machineRoot, () => {
    const session = requireSession(ctx, token);
    if ("state" in session) return session;
    try {
      const path = contained(session.admission.stateRoot, relativePath);
      session.admission.checks.assertStateRoot(path);
      const ancestry = new Map<string, DirectoryIdentity>();
      if (!noSymlinkAncestry(dirname(path), ancestry)) throw new Error("profile file read refused");
      const expected = fileStatus(path);
      if (!expected.isFile() || expected.isSymbolicLink() || privateFileNumber(expected.nlink) !== 1
        || privatePathRejects(path, expected, "owner")) throw new Error("profile file read refused");
      const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const matches = sameFile(expected);
        if (!noSymlinkAncestry(dirname(path), ancestry) || !matches(descriptorStatus(descriptor))) throw new Error("profile file read refused");
        const bytes = readFileSync(descriptor);
        if (!matches(descriptorStatus(descriptor)) || !matches(fileStatus(path)) || bytes.byteLength !== privateFileNumber(expected.size)
          || !noSymlinkAncestry(dirname(path), ancestry)) throw new Error("profile file read refused");
        session.admission.checks.assertStateRoot(path);
        const current = requireSession(ctx, token);
        if ("state" in current) return current;
        return bytes;
      } finally { closeSync(descriptor); }
    } catch { throw new Error("profile file read refused"); }
  });
}

function sameFile(expected: ReturnType<typeof descriptorStatus>) {
  return (observed: typeof expected) => observed.isFile() && !observed.isSymbolicLink()
          && observed.dev === expected.dev && observed.ino === expected.ino && observed.size === expected.size
          && observed.mode === expected.mode && observed.uid === expected.uid && observed.nlink === expected.nlink
          && fileModified(observed) === fileModified(expected) && fileChanged(observed) === fileChanged(expected);
}
