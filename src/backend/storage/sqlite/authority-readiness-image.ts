import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { runtimeProfile } from "../../app/config/runtime-isolation.js";
import { sameDirectory, statDirectory, withOperationProof } from "../configuration/credential-safe-file.js";
import { privatePathRejects } from "../private-path.js";

export class AuthoritySourceChangedError extends Error {
  constructor() { super("authority-readonly-source-changed"); this.name = "AuthoritySourceChangedError"; }
}

export const readonlyAuthorityCopyPrefix = runtimeProfile === "production" ? "relay-readonly-authority-pid" : `relay-${runtimeProfile}-readonly-authority-pid`;

type BorrowedImage = Readonly<{ path: string; assertUnchanged(): void; dispose(): void }>;
const borrowedImages = new AsyncLocalStorage<ReadonlyMap<string, BorrowedImage>>();
const companionSuffixes = ["-wal", "-shm", "-journal"] as const;
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

function privateImageIdentity(path: string): string {
  const file = stat(path);
  if (file === undefined || !file.isFile() || file.nlink !== 1n || file.size === 0n || privatePathRejects(path, file, "group-write"))
    throw new AuthoritySourceChangedError();
  return [file.dev, file.ino, file.mode, file.size, file.mtimeNs, file.ctimeNs].join(":");
}

function safeReaderCompanions(path: string): boolean {
  return companionSuffixes.every(suffix => {
    const name = path + suffix, file = stat(name);
    return file === undefined || (suffix === "-wal" && file.size === 0n || suffix === "-shm" && file.size <= 64n * 1024n)
      && file.isFile() && file.nlink === 1n && !privatePathRejects(name, file, "group-write");
  });
}

function pinOwnedImage(path: string, preserved: boolean): BorrowedImage | undefined {
  const directory = dirname(path);
  const ownerPrefix = `${readonlyAuthorityCopyPrefix}${process.pid}-`;
  if (basename(path) !== "authority.sqlite" || dirname(directory) !== realpathSync(tmpdir())
    || !basename(directory).startsWith(ownerPrefix))
    throw new Error("authority-readiness-image-not-private");
  const owner = statDirectory(directory, "authority readiness image", 0o700);
  const wal = stat(path + "-wal");
  if (preserved && wal !== undefined && wal.size > 0n) return undefined;
  if ((!preserved && wal !== undefined) || stat(path + "-shm") !== undefined || stat(path + "-journal") !== undefined
    || !safeReaderCompanions(path)) throw new AuthoritySourceChangedError();
  const identity = privateImageIdentity(path);
  return Object.freeze({ path, dispose() {}, assertUnchanged() {
    if (!sameDirectory(statDirectory(directory, "authority readiness image", 0o700), owner)
      || privateImageIdentity(path) !== identity || !safeReaderCompanions(path)) throw new AuthoritySourceChangedError();
  } });
}

export function readinessOwnedImage(path: string): BorrowedImage | undefined {
  const image = borrowedImages.getStore()?.get(path);
  image?.assertUnchanged();
  return image;
}

export function withReadinessOwnedImage<T>(path: string | undefined, preserved: readonly string[] | undefined, work: () => T): T {
  return withOperationProof(() => {
    if (path === undefined) return work();
    const image = pinOwnedImage(path, false);
    if (image === undefined) throw new Error("authority-readiness-owner-image-unavailable");
    const images = new Map([[path, image]]);
    for (const candidate of preserved ?? []) {
      const copy = pinOwnedImage(candidate, true);
      if (copy !== undefined) images.set(candidate, copy);
    }
    const result = borrowedImages.run(images, work);
    for (const value of images.values()) value.assertUnchanged();
    return result;
  });
}
