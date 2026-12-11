import { createRequire } from "node:module";
import { NATIVE_BRIDGE_VERSION } from "../../windows-private-path.js";

export function parseProcessHandleSnapshot(snapshot: Buffer): { handle: bigint; typeIndex: number }[] {
  if (snapshot.length < 16) throw new Error("owner-image-handle-snapshot-truncated");
  const count = snapshot.readBigUInt64LE(0);
  if (count > BigInt(Math.floor((snapshot.length - 16) / 40))) throw new Error("owner-image-handle-snapshot-truncated");
  const entries: { handle: bigint; typeIndex: number }[] = [];
  for (let index = 0; index < Number(count); index += 1) {
    const offset = 16 + index * 40;
    entries.push({ handle: snapshot.readBigUInt64LE(offset), typeIndex: snapshot.readUInt32LE(offset + 28) });
  }
  return entries;
}

const windowsHandleListing = `
function loadWindowsHandleProof() {
  const failed = () => new Error("owner-image-handle-proof-failed");
  const require = module.require("node:module").createRequire(process.argv[6]);
  const { closeSync, lstatSync, openSync, realpathSync } = require("node:fs");
  if (require.resolve("koffi") !== process.argv[6]) throw failed();
  const koffi = require("koffi");
  if (koffi.version !== ${JSON.stringify(NATIVE_BRIDGE_VERSION)}) throw failed();
  const system = "C:\\\\Windows\\\\System32";
  for (const path of ["C:\\\\", "C:\\\\Windows", system]) {
    if (lstatSync(path).isSymbolicLink() || realpathSync.native(path).toLowerCase() !== path.toLowerCase()) throw failed();
  }
  const kernel = koffi.load(system + "\\\\kernel32.dll"), ntdll = koffi.load(system + "\\\\ntdll.dll");
  const currentProcess = kernel.func("void * __stdcall GetCurrentProcess()");
  const query = ntdll.func("uint32 __stdcall NtQueryInformationProcess(void *, int, void *, uint32, _Out_ uint32 *)");
  const fileType = kernel.func("uint32 __stdcall GetFileType(void *)");
  const information = kernel.func("int __stdcall GetFileInformationByHandle(void *, void *)");
  const informationEx = kernel.func("int __stdcall GetFileInformationByHandleEx(void *, int, void *, uint32)");
  const osHandle = koffi.load(null).func("intptr_t uv_get_osfhandle(int fd)");
  const self = currentProcess();
  function snapshot() {
    let size = 0x10000;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const buffer = Buffer.alloc(size), needed = [0];
      const status = query(self, 51, buffer, size, needed);
      if (status === 0) return parseProcessHandleSnapshot(buffer);
      if (status !== 0xc0000004) throw failed();
      size = Math.max(needed[0], size * 2);
    }
    throw failed();
  }
  function identity(handle) {
    const type = fileType(handle);
    if (type === 0) throw failed();
    if (type !== 1) return undefined;
    const standard = Buffer.alloc(52), id = Buffer.alloc(24);
    if (information(handle, standard) === 0 || informationEx(handle, 18, id, id.length) === 0) throw failed();
    if ((standard.readUInt32LE(0) & 0x10) !== 0) return undefined;
    const dev = BigInt(standard.readUInt32LE(28));
    const ino = BigInt(standard.readUInt32LE(44)) << 32n | BigInt(standard.readUInt32LE(48));
    if (id.readBigUInt64LE(16) !== 0n || id.readBigUInt64LE(8) !== ino || (id.readBigUInt64LE(0) & 0xffffffffn) !== dev) {
      throw new Error("owner-image-handle-identity-unproved");
    }
    return { dev, ino };
  }
  const reference = openSync(process.execPath, "r");
  let fileTypeIndex;
  try {
    const handle = BigInt(osHandle(reference));
    fileTypeIndex = snapshot().find(entry => entry.handle === handle)?.typeIndex;
  } finally { closeSync(reference); }
  if (fileTypeIndex === undefined) throw failed();
  const inherited = new Set(snapshot().map(entry => entry.handle));
  return () => {
    const descriptors = new Map();
    for (const { handle, typeIndex } of snapshot()) {
      if (typeIndex !== fileTypeIndex || inherited.has(handle)) continue;
      const status = identity(handle);
      if (status !== undefined) descriptors.set(handle, status);
    }
    return descriptors;
  };
}
let listWindowsHandles;
function regularFileDescriptors() {
  listWindowsHandles ??= loadWindowsHandleProof();
  return listWindowsHandles();
}
`;

export function windowsOwnerHandleListing(): { script: string; args: readonly string[] } {
  const koffi = createRequire(import.meta.url).resolve("koffi");
  return { script: `const parseProcessHandleSnapshot = (${parseProcessHandleSnapshot.toString()});\n${windowsHandleListing}`, args: [koffi] };
}
