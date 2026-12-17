import { createHash } from "node:crypto";
import { closeSync, constants, openSync, read, readSync, realpathSync, type BigIntStats, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { descriptorStatus, fileChanged, fileModified, fileStatus } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";

type FileVersion = Stats | BigIntStats;

function copyPath(checked: string, within: (parent: string, child: string) => boolean) {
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
  return canonical;
}

function fileChecks(canonical: string) {
  const unsafeShape = (status: FileVersion) => !status.isFile() || status.isSymbolicLink()
    || (status.nlink !== 1 && status.nlink !== 1n) || privatePathRejects(canonical, status, "group-write");
  const sameMetadata = (a: FileVersion, b: FileVersion) => a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink;
  const sameVersion = (a: FileVersion, b: FileVersion) =>
    sameMetadata(a, b) && fileModified(a) === fileModified(b) && fileChanged(a) === fileChanged(b);
  return { unsafeShape, sameMetadata, sameVersion };
}

function descriptorReader(canonical: string, { unsafeShape, sameMetadata }: ReturnType<typeof fileChecks>,
  assertReadable: () => void, assertSnapshotUnchanged: (() => void) | undefined) {
  function withCheckedDescriptor<T>(inspect: (descriptor: number, opened: FileVersion) => Promise<T>): Promise<T>;
  function withCheckedDescriptor<T>(inspect: (descriptor: number, opened: FileVersion) => T): T;
  function withCheckedDescriptor<T>(inspect: (descriptor: number, opened: FileVersion) => T | Promise<T>): T | Promise<T> {
    assertReadable();
    assertSnapshotUnchanged?.();
    const file = fileStatus(canonical);
    if (unsafeShape(file)) throw new Error("runtime-admission: inspected copy has unsafe shape");
    const descriptor = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let opened = file;
    const finish = <R>(outcome: { value: R } | { error: unknown }): R => {
      try { closeSync(descriptor); }
      catch (error) {
        throw retainAuthoritySourceClosure("error" in outcome ? [outcome.error, error] : [error],
          { descriptor: { descriptor, identity: opened } });
      }
      if ("error" in outcome) throw outcome.error;
      assertReadable();
      assertSnapshotUnchanged?.();
      return outcome.value;
    };
    let result: T | Promise<T>;
    try {
      opened = descriptorStatus(descriptor);
      if (!sameMetadata(opened, file) || unsafeShape(opened)) throw new Error("runtime-admission: inspected copy changed during open");
      result = inspect(descriptor, opened);
    } catch (error) { return finish<T>({ error }); }
    if (result instanceof Promise) {
      return result.then(value => finish({ value }), (error: unknown) => finish<never>({ error }));
    }
    return finish({ value: result });
  }

  return withCheckedDescriptor;
}

export function prepareVerifiedReadOnlyCopy(
  checked: string,
  expectedSha256: string | undefined,
  { assertReadable, assertSnapshotUnchanged }: { assertReadable: () => void; assertSnapshotUnchanged: (() => void) | undefined },
  within: (parent: string, child: string) => boolean,
) {
  const canonical = copyPath(checked, within);
  let digest = expectedSha256;
  const checks = fileChecks(canonical);
  const { unsafeShape, sameVersion } = checks;
  const checkDigest = (descriptor: number, opened: FileVersion, content: { bytes: number; digest: string } | undefined) => {
    const final = descriptorStatus(descriptor), live = fileStatus(canonical);
    if (!sameVersion(final, opened) || !sameVersion(live, final) || unsafeShape(live)
      || content !== undefined && (BigInt(content.bytes) !== BigInt(opened.size) || digest !== undefined && content.digest !== digest)) {
      throw new Error("runtime-admission: inspected copy digest changed");
    }
    digest ??= content?.digest;
    return final;
  };

  const withCheckedDescriptor = descriptorReader(canonical, checks, assertReadable, assertSnapshotUnchanged);
  const verifyBytes = (witness?: FileVersion) => withCheckedDescriptor((descriptor, opened) => {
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
  });
  const verifyAsync = async () => withCheckedDescriptor(async (descriptor, opened) => {
    const readChunk = promisify(read), hash = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await readChunk(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead)); bytes += bytesRead;
    }
    const witness = checkDigest(descriptor, opened, { bytes, digest: hash.digest("hex") });
    return () => verifyBytes(witness);
  });
  return { verifySync: () => verifyBytes(), verifyAsync };
}
