import { closeSync, lstatSync, openSync, readdirSync, writeSync, type BigIntStats } from "node:fs";
import { basename, dirname } from "node:path";
import { privatePathRejects } from "../private-path.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { loadCustodyNative } from "../windows-backup-handles.js";
import type { copyAuthorityFilesSync } from "./readonly-authority-copy.js";

type Copy = Parameters<typeof copyAuthorityFilesSync>[0];
type Read = (chunk: Buffer) => number;
type Held = { target: string; size: bigint; read: Read };

function marker(stat: BigIntStats | undefined) {
  return stat === undefined ? null : [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function inspect({ path, expected, suffix }: Copy["sources"][number]) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (marker(stat) !== expected) throw new Error("authority-readonly-source-changed");
  if (stat === undefined) return;
  if (!stat.isFile() || stat.nlink !== 1n || privatePathRejects(path, stat, "group-write")) throw new Error("authority-readonly-source-unsafe");
  if (suffix === "-journal" && stat.size !== 0n) throw new Error("authority-readonly-source-journal-unsettled");
  return stat;
}

function writeChunk(descriptor: number, chunk: Buffer, length: number) {
  let offset = 0;
  while (offset < length) {
    const written = writeSync(descriptor, chunk, offset, length - offset);
    if (written === 0) throw new Error("authority-readonly-snapshot-write-stalled");
    offset += written;
  }
}

function copyHeld({ target, size, read }: Held) {
  const chunk = Buffer.alloc(64 * 1024);
  const descriptor = openSync(target, "wx", 0o600);
  let failure: { error: unknown } | undefined;
  try {
    let total = 0n;
    for (;;) {
      const length = read(chunk);
      if (length === 0) break;
      total += BigInt(length);
      if (total > size) throw new Error("authority-readonly-source-changed");
      writeChunk(descriptor, chunk, length);
    }
    if (total !== size) throw new Error("authority-readonly-source-changed");
  } catch (error) { failure = { error }; }
  try { closeSync(descriptor); }
  catch (error) { throw retainAuthoritySourceClosure(failure ? [failure.error, error] : [error], { descriptor: { descriptor } }); }
  if (failure) throw failure.error;
}

export function copyWindowsBackup({ path, sources }: Copy) {
  const native = loadCustodyNative();
  const root = dirname(sources[0].path);
  const directory = lstatSync(root, { bigint: true });
  if (!directory.isDirectory() || privatePathRejects(root, directory, "directory-0700")) throw new Error("authority-readonly-source-unsafe");
  const names = new Set(sources.map(source => basename(source.path).toLowerCase()));
  const membership = () => readdirSync(root).filter(name => names.has(name.toLowerCase())).sort().join("\0");
  const original = membership();

  const check = (duringCopy: boolean) => {
    const current = lstatSync(root, { bigint: true });
    if (current.dev !== directory.dev || current.ino !== directory.ino || duringCopy && marker(current) !== marker(directory)) {
      throw new Error("authority-readonly-source-changed");
    }
    if (privatePathRejects(root, current, "directory-0700") || membership() !== original) throw new Error("authority-readonly-source-changed");
    sources.forEach(inspect);
  };
  function acquire(index: number, held: Held[], publish?: () => void): void {
    const source = sources[index];
    if (!source) {
      check(!publish);
      if (publish) publish();
      else held.forEach(copyHeld);
      check(!publish);
      return;
    }
    const stat = inspect(source);
    if (!stat || source.suffix === "-shm") return acquire(index + 1, held, publish);
    native.readBackup(source.path, stat, read => {
      if (!publish && source.suffix !== "-journal") held.push({ target: path + source.suffix, size: stat.size, read });
      acquire(index + 1, held, publish);
    });
  }
  native.readBackup(root, directory, () => acquire(0, []));
  return (publish?: () => void) => {
    if (!publish) return check(false);
    native.readBackup(root, directory, () => acquire(0, [], publish));
  };
}
