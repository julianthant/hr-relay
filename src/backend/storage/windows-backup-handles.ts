import { lstatSync } from "node:fs";
import { dirname, win32 } from "node:path";
import { LOG_DATABASE_NAMES } from "./events/log-mutations.js";
import { loadNative } from "./windows-native-path.js";
import { requireFact } from "./windows-path-security.js";

export const backupLogNames = Object.freeze(LOG_DATABASE_NAMES.map(name => `${name}.db` as const));
type NativePathTools = ReturnType<typeof loadNative>["tools"];
type Bindings = NativePathTools["bindings"];
type Handles = NativePathTools["handles"];

function custodyProbe({ kernel, create }: Bindings, handles: Handles, facts: NativePathTools["facts"]) {
  const lastError = kernel.func("uint32 __stdcall GetLastError()");
  return (path: string, exclusive: boolean) => {
    handles.assertNativePath(path);
    const value: unknown = create(path, 0x20080 | (exclusive ? 1 : 0), exclusive ? 0 : 7, null, 3, 0x02200000, null);
    if (exclusive && (value === -1n || value === 0xffffffffffffffffn) && lastError() === 32) return undefined;
    return handles.usingHandle(handles.resource(value), handle => {
      const observed = facts(handle);
      const directory = observed.security.directory;
      requireFact(directory || observed.links === 1, "native-link-count-refused");
      return { directory, device: observed.device, inode: observed.inode };
    });
  };
}

function backupReader({ create, kernel }: Bindings, handles: Handles, facts: NativePathTools["facts"]) {
  const read = kernel.func("int __stdcall ReadFile(void *, void *, uint32, _Out_ uint32 *, void *)");
  return (path: string, expected: { dev: bigint; ino: bigint; isDirectory(): boolean }, use: (next: (chunk: Buffer) => number) => void) => {
    handles.assertNativePath(path);
    const directory = expected.isDirectory();
    const opened = handles.resource(create(path, directory ? 0x20080 : 0x80000000, 1, null, 3, 0x02200000, null));
    handles.usingHandle(opened, handle => {
      const check = () => {
        const observed = facts(handle);
        requireFact(observed.device === expected.dev && observed.inode === expected.ino && observed.security.directory === directory
          && (directory || observed.links === 1), "native-backup-identity-changed");
      };
      check();
      use(chunk => {
        const bytes = [0];
        requireFact(!directory && read(handle, chunk, chunk.length, bytes, null) !== 0, "native-backup-read-failed");
        requireFact(Number.isSafeInteger(bytes[0]) && bytes[0] >= 0 && bytes[0] <= chunk.length, "native-backup-length-invalid");
        return bytes[0];
      });
      check();
    });
  };
}

function logPublisher({ move }: Bindings, inspect: NativePathTools["inspect"]) {
  return function publishBackupMember(stage: string, path: string): void {
    const folder = dirname(stage);
    const token = /^\.authority-([0-9a-f-]{36})\.logs\.tmp$/u.exec(win32.basename(folder))?.[1];
    const state = win32.basename(stage) === "state.sqlite.tmp" && path.endsWith("-" + token + ".shutdown.sqlite");
    requireFact(dirname(folder) === dirname(path) && token !== undefined
      && (state || backupLogNames.some(name => name === win32.basename(stage)) && path.endsWith("." + win32.basename(stage))), "native-backup-path-invalid");
    requireFact(!inspect(folder, lstatSync(folder, { bigint: true }), "directory-0700")
      && !inspect(stage, lstatSync(stage, { bigint: true }), "file-0600"), "native-publication-source-unsafe");
    requireFact(move(stage, path, 8) !== 0, "native-private-publication-failed");
  };
}

function backupRemover({ create, kernel }: Bindings, handles: Handles, facts: NativePathTools["facts"]) {
  const dispose = kernel.func("int __stdcall SetFileInformationByHandle(void *, int, void *, uint32)");
  return (path: string, expected: string, directory = false) => {
    handles.assertNativePath(path);
    const opened = handles.resource(create(path, 0x30080, 1, null, 3, 0x02200000, null));
    handles.usingHandle(opened, handle => {
      const observed = facts(handle);
      requireFact(observed.security.directory === directory && (directory || observed.links === 1)
        && [observed.device, observed.inode].join("/") === expected, "native-backup-identity-changed");
      requireFact(dispose(handle, 4, Buffer.from([1]), 1) !== 0, "native-backup-delete-failed");
    });
  };
}

export function loadCustodyNative() {
  const native = loadNative();
  const { bindings, handles, facts, inspect } = native.tools;
  return {
    ...native,
    removeBackup: backupRemover(bindings, handles, facts),
    readBackup: backupReader(bindings, handles, facts),
    custodyProbe: custodyProbe(bindings, handles, facts),
    publishBackupMember: logPublisher(bindings, inspect),
  };
}
