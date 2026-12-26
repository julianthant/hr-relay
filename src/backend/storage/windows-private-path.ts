import { lstatSync } from "node:fs";
import { lstat } from "node:fs/promises";
import type { PathStat, PrivacyRule } from "./private-path.js";
import { loadNative } from "./windows-native-path.js";
import { requireFact } from "./windows-path-security.js";
export { NATIVE_BRIDGE_VERSION, parseWindowsAcl, parseWindowsSid, WindowsPrivatePathError, windowsSecurityRejects,
  type WindowsAce, type WindowsSecurity } from "./windows-path-security.js";

let native: ReturnType<typeof loadNative> | undefined;
function bridge() { return native ??= loadNative(); }
export function windowsLocalDrive(root: string): boolean {
  const driveType = bridge().kernel.func("uint32 __stdcall GetDriveTypeW(str16)");
  const type: unknown = driveType(root);
  return type === 2 || type === 3 || type === 6;
}

export function windowsPrivatePathRejects(path: string, expected: PathStat, rule: PrivacyRule): boolean {
  if (expected.isSymbolicLink()) return true;
  return bridge().inspect(path, expected, rule);
}
export function assertWindowsPrivateParent(path: string): void {
  requireFact(!bridge().inspect(path, lstatSync(path, { bigint: true }), "directory-0700", true), "native-creation-parent-unsafe");
}
export function createWindowsPrivateDirectory(path: string): void { bridge().createDirectory(path); }
export function flushWindowsPath(path: string): void { bridge().flush(path); }
export function assertWindowsNoReparse(path: string): void { bridge().rejectReparse(path); }

function loadWindowsFileLock() {
  const { koffi, kernel } = bridge();
  const fileHandle = koffi.load(null).func("intptr_t uv_get_osfhandle(int fd)");
  const lock = kernel.func("int __stdcall LockFileEx(intptr_t file, uint32 flags, uint32 reserved, uint32 sizeLow, uint32 sizeHigh, void *overlapped)");
  const unlock = kernel.func("int __stdcall UnlockFileEx(intptr_t file, uint32 reserved, uint32 sizeLow, uint32 sizeHigh, void *overlapped)");
  const exclusive = 2;
  return (fd: number, offset: number): (() => void) => {
    const handle: unknown = fileHandle(fd);
    requireFact((typeof handle === "bigint" && handle > 0n) || (typeof handle === "number" && handle > 0), "native-lock-handle-invalid");
    const overlapped = Buffer.alloc(32);
    overlapped.writeUInt32LE(offset, 16);
    requireFact(lock(handle, exclusive, 0, 1, 0, overlapped) !== 0, "native-file-lock-failed");
    return () => { requireFact(unlock(handle, 0, 1, 0, overlapped) !== 0, "native-file-unlock-failed"); };
  };
}

let windowsFileLock: ReturnType<typeof loadWindowsFileLock> | undefined;
export function lockWindowsFileDescriptor(fd: number, offset: number): () => void {
  return (windowsFileLock ??= loadWindowsFileLock())(fd, offset);
}

const WINDOWS_WITNESS_CONCURRENCY = 8;
const witnessWaiters: (() => void)[] = [];
let activeWitnesses = 0;

export async function windowsPathSecurityWitness(path: string) {
  if (activeWitnesses < WINDOWS_WITNESS_CONCURRENCY) activeWitnesses += 1;
  else await new Promise<void>(resolve => { witnessWaiters.push(resolve); });
  try {
    const stat = await lstat(path, { bigint: true });
    return { stat, security: await bridge().securityWitness(path, stat) };
  } finally {
    const next = witnessWaiters.shift();
    if (next === undefined) activeWitnesses -= 1;
    else next();
  }
}
export function publishWindowsPrivateFile(stage: string, path: string): void { bridge().publish(stage, path); }
