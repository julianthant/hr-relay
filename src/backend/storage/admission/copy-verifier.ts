import { createHash } from "node:crypto";
import { closeSync, constants, openSync, read, readSync, realpathSync, type BigIntStats, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { descriptorStatus, fileChanged, fileModified, fileStatus } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";

export function prepareVerifiedReadOnlyCopy(
  checked: string,
  expectedSha256: string | undefined,
  assertReadable: () => void,
  assertSnapshotUnchanged: (() => void) | undefined,
  within: (parent: string, child: string) => boolean,
) {
  const canonical = realpathSync(checked);
  const temp = resolve(tmpdir());
  if (canonical !== checked && !(within(temp, checked)
    && canonical === join(realpathSync(tmpdir()), relative(temp, checked)))) {
    throw new Error("runtime-admission: inspected copy path contains symlink");
  }
  let component = parse(canonical).root;
  for (const part of relative(component, canonical).split(/[\\/]/u)) {
    if (part === "") continue;
    component = join(component, part);
    const info = fileStatus(component);
    if (info.isSymbolicLink()) throw new Error("runtime-admission: inspected copy contains symlink");
  }
  let digest = expectedSha256;
  const unsafeShape = (status: Stats | BigIntStats) => !status.isFile() || status.isSymbolicLink()
    || (status.nlink !== 1 && status.nlink !== 1n) || privatePathRejects(canonical, status, "group-write");
  const sameMetadata = (a: Stats | BigIntStats, b: Stats | BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink;
  const sameVersion = (a: Stats | BigIntStats, b: Stats | BigIntStats) =>
    sameMetadata(a, b) && fileModified(a) === fileModified(b) && fileChanged(a) === fileChanged(b);
  const observe = () => {
    assertReadable(); assertSnapshotUnchanged?.();
    const file = fileStatus(canonical);
    if (unsafeShape(file)) {
      throw new Error("runtime-admission: inspected copy has unsafe shape");
    }
    return file;
  };
  const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const checkOpened = (opened: Stats | BigIntStats, file: Stats | BigIntStats) => {
    if (!sameMetadata(opened, file) || unsafeShape(opened)) throw new Error("runtime-admission: inspected copy changed during open");
  };
  const checkDigest = (descriptor: number, opened: Stats | BigIntStats, content: { bytes: number; digest: string } | undefined) => {
    const final = descriptorStatus(descriptor), live = fileStatus(canonical);
    if (!sameVersion(final, opened) || !sameVersion(live, final) || unsafeShape(live)
      || content !== undefined && (BigInt(content.bytes) !== BigInt(opened.size) || digest !== undefined && content.digest !== digest)) {
      throw new Error("runtime-admission: inspected copy digest changed");
    }
    digest ??= content?.digest;
    return final;
  };
  const close = (descriptor: number, identity: Stats | BigIntStats, primary: { error: unknown } | undefined) => {
    try { closeSync(descriptor); }
    catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error],
      { descriptor: { descriptor, identity } }); }
    if (primary !== undefined) throw primary.error;
    assertReadable(); assertSnapshotUnchanged?.();
  };
  const verifyBytes = (witness?: Stats | BigIntStats) => {
    const file = observe();
    const descriptor = openSync(canonical, openFlags);
    let primary: { error: unknown } | undefined;
    let descriptorIdentity = file;
    try {
      const opened = descriptorStatus(descriptor); descriptorIdentity = opened;
      checkOpened(opened, file);
      if (witness !== undefined) {
        if (!sameVersion(opened, witness)) throw new Error("runtime-admission: inspected copy digest changed");
        checkDigest(descriptor, opened, undefined);
      } else {
        const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024);
        let count: number, bytes = 0;
        while ((count = readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
          hash.update(buffer.subarray(0, count)); bytes += count;
        }
        checkDigest(descriptor, opened, { bytes, digest: hash.digest("hex") });
      }
    } catch (error) { primary = { error }; }
    close(descriptor, descriptorIdentity, primary);
  };
  const verifyAsync = async () => {
    const file = observe();
    const descriptor = openSync(canonical, openFlags);
    let descriptorIdentity = file, witness: Stats | BigIntStats | undefined;
    let primary: { error: unknown } | undefined;
    try {
      const opened = descriptorStatus(descriptor); descriptorIdentity = opened;
      checkOpened(opened, file);
      const readChunk = promisify(read), hash = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024);
      let bytes = 0;
      for (;;) {
        const { bytesRead } = await readChunk(descriptor, buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead)); bytes += bytesRead;
      }
      witness = checkDigest(descriptor, opened, { bytes, digest: hash.digest("hex") });
    } catch (error) { primary = { error }; }
    close(descriptor, descriptorIdentity, primary);
    if (witness === undefined) throw new Error("runtime-admission: inspected copy digest unproved");
    return () => verifyBytes(witness);
  };
  return { verifySync: () => verifyBytes(), verifyAsync };
}
