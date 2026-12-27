import { closeSync, fstatSync, lstatSync, openSync, writeFileSync, type BigIntStats } from "node:fs";
import { dirname } from "node:path";
import { readPrivateFile } from "./configuration/credential-safe-file.js";
import { sameDirectory } from "./file-identity.js";
import { privatePathRejects, replacePrivateFile, syncPrivateDescriptor } from "./private-path.js";
import { retainAuthoritySourceClosure } from "./source-closure.js";
import { assertWindowsPrivateParent } from "./windows-private-path.js";

function createStage(stage: string, bytes: Buffer, mode?: "barrier") {
  if (process.platform === "win32") assertWindowsPrivateParent(dirname(stage));
  const descriptor = openSync(stage, "wx", 0o600);
  let identity: BigIntStats | undefined, primary: { error: unknown } | undefined;
  try {
    identity = fstatSync(descriptor, { bigint: true });
    if (privatePathRejects(stage, identity, "file-0600")) throw new Error("fixed-layout-stage-changed");
    writeFileSync(descriptor, bytes);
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
  const identity = prior ? { device: prior.dev, inode: prior.ino } : createStage(stage, bytes, options.mode);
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
}
