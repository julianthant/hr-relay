import { lstatSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, win32 } from "node:path";
import { retainAuthoritySourceClosure } from "./source-closure.js";
import type { PathStat, PrivacyRule } from "./private-path.js";
import { isNativeKoffi } from "../app/host/native-koffi.js";
import { exact, parseWindowsAcl, parseWindowsSid, requireFact, WindowsPrivatePathError, windowsSecurityRejects, type WindowsSecurity } from "./windows-path-security.js";

function nativeAsync(invoke: (callback: (error: unknown, result: unknown) => void) => void): Promise<unknown> {
  return new Promise((resolve, reject) => invoke((error, result) => {
    if (error != null) reject(error instanceof Error ? error : new WindowsPrivatePathError("native-async-call-failed"));
    else resolve(result);
  }));
}

function nativeSucceeded(result: unknown): boolean { return typeof result === "number" && result !== 0; }

function loadBindings() {
  requireFact(process.platform === "win32" && ["x64", "arm64"].includes(process.arch), "unsupported-platform");
  const loaded: unknown = createRequire(import.meta.url)("koffi");
  requireFact(isNativeKoffi(loaded), "native-version-or-interface-mismatch");
  const koffi = loaded;
  const system = "C:\\Windows\\System32";
  for (const path of ["C:\\", "C:\\Windows", system]) {
    requireFact(!lstatSync(path).isSymbolicLink() && realpathSync.native(path).toLowerCase() === path.toLowerCase(), "system-library-path-unproved");
  }
  const kernel = koffi.load(win32.join(system, "kernel32.dll"));
  const advapi = koffi.load(win32.join(system, "advapi32.dll"));
  const create = kernel.func("void * __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)");
  const close = kernel.func("int __stdcall CloseHandle(void *)");
  const information = kernel.func("int __stdcall GetFileInformationByHandle(void *, void *)");
  const informationEx = kernel.func("int __stdcall GetFileInformationByHandleEx(void *, int, void *, uint32)");
  const volume = kernel.func("int __stdcall GetVolumeInformationByHandleW(void *, void *, uint32, void *, void *, void *, void *, uint32)");
  const security = advapi.func("uint32 __stdcall GetSecurityInfo(void *, int, uint32, _Out_ void **, void *, _Out_ void **, void *, _Out_ void **)");
  const control = advapi.func("int __stdcall GetSecurityDescriptorControl(void *, _Out_ uint16 *, _Out_ uint32 *)");
  const free = kernel.func("void * __stdcall LocalFree(void *)");
  const processHandle = kernel.func("void * __stdcall GetCurrentProcess()");
  const openToken = advapi.func("int __stdcall OpenProcessToken(void *, uint32, _Out_ void **)");
  const tokenInformation = advapi.func("int __stdcall GetTokenInformation(void *, int, void *, uint32, _Out_ uint32 *)");
  const convert = advapi.func("int __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16, uint32, _Out_ void **, void *)");
  const createDirectory = kernel.func("int __stdcall CreateDirectoryW(str16, void *)");
  const flush = kernel.func("int __stdcall FlushFileBuffers(void *)");
  const move = kernel.func("int __stdcall MoveFileExW(str16, str16, uint32)");
  return { koffi, kernel, create, close, information, informationEx, volume, security, control, free,
    processHandle, openToken, tokenInformation, convert, createDirectory, flush, move };
}

type Bindings = ReturnType<typeof loadBindings>;

function nativeHandles({ kernel, close, create }: Bindings) {
  interface Resource { readonly handle: bigint; readonly library: object; state: "held" | "unproved" | "closed" }
  const retained = new Set<Resource>();
  function resource(value: unknown): Resource {
    requireFact(typeof value === "bigint" && value !== 0n && value !== -1n && value !== 0xffffffffffffffffn, "native-open-failed");
    const item: Resource = { handle: value, library: kernel, state: "held" };
    retained.add(item); return item;
  }
  function release(item: Resource): void {
    item.state = "unproved";
    requireFact(close(item.handle) !== 0, "native-close-failed");
    item.state = "closed"; retained.delete(item);
  }
  function usingHandle<T>(item: Resource, operation: (handle: bigint) => T): T {
    let result: { value: T } | undefined, primary: { error: unknown } | undefined;
    try { result = { value: operation(item.handle) }; } catch (error) { primary = { error }; }
    try { release(item); }
    catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { nativeResource: item }); }
    if (primary !== undefined) throw primary.error;
    requireFact(result !== undefined, "native-result-missing"); return result.value;
  }
  function assertNativePath(path: string): void {
    requireFact(win32.isAbsolute(path) && /^[a-z]:[\\/]/iu.test(path) && !path.includes("\0") && !path.slice(2).includes(":"), "native-path-refused");
  }
  function open(path: string, write = false): Resource {
    assertNativePath(path);
    return resource(create(path, 0x20080 | (write ? 0x40000000 : 0), 7, null, 3, 0x02200000, null));
  }
  return { resource, usingHandle, assertNativePath, open, retained };
}

type Handles = ReturnType<typeof nativeHandles>;

function nativeSecurity({ koffi, processHandle, openToken, tokenInformation }: Bindings,
  { usingHandle, resource }: Handles) {
  function bytes(pointer: bigint, size: number): Buffer {
    const value: unknown = koffi.decode(pointer, koffi.array("uint8", size, "Buffer"));
    requireFact(Buffer.isBuffer(value) && value.length === size, "native-buffer-unproved");
    return Buffer.from(value);
  }
  function sid(pointer: unknown): string {
    requireFact(typeof pointer === "bigint" && pointer !== 0n, "native-sid-missing");
    const header = bytes(pointer, 8);
    requireFact(header[0] === 1 && header[1] <= 15, "malformed-sid");
    return parseWindowsSid(bytes(pointer, 8 + header[1] * 4));
  }
  function currentUser(): string {
    const output: unknown[] = [null];
    requireFact(openToken(processHandle(), 8, output) !== 0, "native-token-open-failed");
    return usingHandle(resource(output[0]), handle => {
      const buffer = Buffer.alloc(4096), length = [0];
      requireFact(tokenInformation(handle, 1, buffer, buffer.length, length) !== 0
        && length[0] >= 16 && length[0] <= buffer.length, "native-token-query-failed");
      const base = koffi.address(buffer), pointer = buffer.readBigUInt64LE();
      requireFact(pointer >= base + 16n && pointer + 8n <= base + BigInt(length[0]) && pointer % 4n === 0n, "native-token-pointer-unproved");
      const offset = Number(pointer - base), size = 8 + buffer[offset + 1] * 4;
      requireFact(offset + size <= length[0], "native-token-sid-truncated");
      return parseWindowsSid(buffer.subarray(offset, offset + size));
    });
  }
  return { currentUser, bytes, sid };
}

function decodeSecurity({ kernel, control, free }: Bindings, { bytes, sid }: ReturnType<typeof nativeSecurity>) {
  function parseSecurity(owner: unknown[], dacl: unknown[], descriptor: unknown[], attributes: Buffer): WindowsSecurity {
    requireFact(typeof descriptor[0] === "bigint" && descriptor[0] !== 0n, "native-security-descriptor-missing");
    const allocation = { pointer: descriptor[0], library: kernel };
    let observed: WindowsSecurity | undefined;
    let primary: { error: unknown } | undefined;
    try {
      requireFact(typeof dacl[0] === "bigint" && dacl[0] !== 0n, "native-null-dacl");
      const flags = [0], revision = [0];
      requireFact(control(descriptor[0], flags, revision) !== 0 && (flags[0] & 4) !== 0, "native-dacl-missing");
      const head = bytes(dacl[0], 8), size = head.readUInt16LE(2);
      requireFact(size >= 8, "malformed-dacl");
      observed = { owner: sid(owner[0]), directory: (attributes.readUInt32LE(0) & 0x10) !== 0,
        aces: parseWindowsAcl(bytes(dacl[0], size)) };
    } catch (error) { primary = { error }; }
    if (free(allocation.pointer) !== null) throw retainAuthoritySourceClosure(primary === undefined
      ? [new WindowsPrivatePathError("native-security-free-failed")]
      : [primary.error, new WindowsPrivatePathError("native-security-free-failed")], { nativeResource: allocation });
    if (primary !== undefined) throw primary.error;
    requireFact(observed !== undefined, "native-security-result-missing");
    return observed;
  }
  return parseSecurity;
}

type ParseSecurity = ReturnType<typeof decodeSecurity>;

function nativeFacts({ information, informationEx, volume, security }: Bindings, parseSecurity: ParseSecurity) {
  function facts(handle: bigint) {
    const standard = Buffer.alloc(52), id = Buffer.alloc(24), attributes = Buffer.alloc(8), fs = Buffer.alloc(64);
    requireFact(information(handle, standard) !== 0 && informationEx(handle, 18, id, id.length) !== 0
      && informationEx(handle, 9, attributes, attributes.length) !== 0, "native-identity-query-failed");
    requireFact(volume(handle, null, 0, null, null, null, fs, 32) !== 0
      && fs.toString("utf16le").split("\0")[0] === "NTFS", "native-ntfs-required");
    requireFact((attributes.readUInt32LE(0) & 0x400) === 0 && attributes.readUInt32LE(4) === 0, "native-reparse-refused");
    const device = BigInt(standard.readUInt32LE(28));
    const inode = BigInt(standard.readUInt32LE(44)) << 32n | BigInt(standard.readUInt32LE(48));
    requireFact(id.readBigUInt64LE(16) === 0n && id.readBigUInt64LE(8) === inode
      && (id.readBigUInt64LE(0) & 0xffffffffn) === device, "native-node-identity-mapping-unproved");
    const owner: unknown[] = [null], dacl: unknown[] = [null], descriptor: unknown[] = [null];
    requireFact(security(handle, 1, 5, owner, null, dacl, null, descriptor) === 0, "native-security-query-failed");
    return { device, inode, links: standard.readUInt32LE(40), security: parseSecurity(owner, dacl, descriptor, attributes) };
  }
  return facts;
}

function nativeWitness({ create, informationEx, security, close }: Bindings,
  { assertNativePath, resource, retained }: Handles, parseSecurity: ParseSecurity) {
  async function securityWitness(path: string, expected: PathStat): Promise<string> {
    assertNativePath(path);
    const item = resource(await nativeAsync(done => { create.async(path, 0x20080, 7, null, 3, 0x02200000, null, done); }));
    const observed = await Promise.allSettled([(async () => {
      const id = Buffer.alloc(24), attributes = Buffer.alloc(8);
      requireFact(nativeSucceeded(await nativeAsync(done => { informationEx.async(item.handle, 18, id, id.length, done); }))
        && nativeSucceeded(await nativeAsync(done => { informationEx.async(item.handle, 9, attributes, attributes.length, done); })), "native-identity-query-failed");
      requireFact(id.readBigUInt64LE(16) === 0n && id.readBigUInt64LE(8) === exact(expected.ino)
        && (id.readBigUInt64LE(0) & 0xffffffffn) === exact(expected.dev), "native-path-identity-changed");
      requireFact((attributes.readUInt32LE(0) & 0x400) === 0 && attributes.readUInt32LE(4) === 0, "native-reparse-refused");
      const owner: unknown[] = [null], dacl: unknown[] = [null], descriptor: unknown[] = [null];
      requireFact(await nativeAsync(done => { security.async(item.handle, 1, 5, owner, null, dacl, null, descriptor, done); }) === 0, "native-security-query-failed");
      return JSON.stringify(parseSecurity(owner, dacl, descriptor, attributes));
    })()]);
    const [result] = observed;
    try {
      item.state = "unproved";
      requireFact(nativeSucceeded(await nativeAsync(done => { close.async(item.handle, done); })), "native-close-failed");
      item.state = "closed"; retained.delete(item);
    } catch (error) {
      throw retainAuthoritySourceClosure(result.status === "fulfilled" ? [error] : [result.reason, error], { nativeResource: item });
    }
    if (result.status === "rejected") throw result.reason;
    return result.value;
  }
  return securityWitness;
}

function pathInspection({ usingHandle, open }: Handles, facts: ReturnType<typeof nativeFacts>, currentUser: () => string) {
  function ancestry(path: string): void {
    const parent = win32.dirname(path), root = win32.parse(parent).root;
    let cursor = root;
    const components = [root, ...parent.slice(root.length).split(/[\\/]/u).filter(Boolean).map(part => {
      cursor = win32.join(cursor, part); return cursor;
    })];
    for (const component of components) usingHandle(open(component), handle => {
      const observed = facts(handle), live = lstatSync(component, { bigint: true });
      requireFact(observed.security.directory && observed.device === live.dev && observed.inode === live.ino
        && !windowsSecurityRejects(observed.security, currentUser(), "ancestor"), "native-ancestry-unsafe");
    });
  }
  function inspect(path: string, expected: PathStat, rule: PrivacyRule, inheritance = false): boolean {
    const device = exact(expected.dev), inode = exact(expected.ino);
    ancestry(path);
    return usingHandle(open(path), handle => {
      const observed = facts(handle), live = lstatSync(path, { bigint: true });
      requireFact(device === observed.device && inode === observed.inode && live.dev === device && live.ino === inode,
        "native-path-identity-changed");
      if (!observed.security.directory && observed.links !== 1) return true;
      return windowsSecurityRejects(observed.security, currentUser(), rule,
        inheritance || observed.security.directory && ["directory-0700", "private", "private-read-write"].includes(rule));
    });
  }
  return { inspect, ancestry };
}

function directoryCreator({ kernel, convert, free, createDirectory }: Bindings, currentUser: () => string,
  inspect: ReturnType<typeof pathInspection>["inspect"]) {
  return function createPrivateDirectory(path: string): void {
    const user = currentUser(), output: unknown[] = [null];
    const parent = dirname(path), parentStat = lstatSync(parent, { bigint: true });
    requireFact(!inspect(parent, parentStat, "ancestor"), "native-creation-parent-unsafe");
    requireFact(convert(`O:${user}D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, 1, output, null) !== 0
      && typeof output[0] === "bigint" && output[0] !== 0n, "native-creation-security-failed");
    const allocation = { pointer: output[0], library: kernel }, attributes = Buffer.alloc(24);
    attributes.writeUInt32LE(24); attributes.writeBigUInt64LE(allocation.pointer, 8);
    let primary: { error: unknown } | undefined;
    try { requireFact(createDirectory(path, attributes) !== 0, "native-directory-creation-failed"); }
    catch (error) { primary = { error }; }
    if (free(allocation.pointer) !== null) throw retainAuthoritySourceClosure(primary === undefined
      ? [new WindowsPrivatePathError("native-security-free-failed")]
      : [primary.error, new WindowsPrivatePathError("native-security-free-failed")], { nativeResource: allocation });
    if (primary !== undefined) throw primary.error;
    requireFact(!inspect(path, lstatSync(path, { bigint: true }), "directory-0700", true), "native-created-directory-unsafe");
  };
}

function custodyProbe({ kernel, create }: Bindings, handles: Handles, facts: ReturnType<typeof nativeFacts>) {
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

export function loadNative() {
  const bindings = loadBindings();
  const { koffi, kernel, flush, move } = bindings;
  const handles = nativeHandles(bindings);
  const { usingHandle, open } = handles;
  const security = nativeSecurity(bindings, handles);
  const parseSecurity = decodeSecurity(bindings, security);
  const facts = nativeFacts(bindings, parseSecurity);
  const { inspect, ancestry } = pathInspection(handles, facts, security.currentUser);
  const securityWitness = nativeWitness(bindings, handles, parseSecurity);
  return {
    inspect, securityWitness, custodyProbe: custodyProbe(bindings, handles, facts),
    koffi, kernel,
    pinIdentity(path: string, resources: DisposableStack) {
      const item = open(path);
      resources.defer(() => usingHandle(item, () => undefined));
      const observed = facts(item.handle);
      requireFact(observed.security.directory || observed.links === 1, "native-link-count-refused");
      return `${String(observed.device)}/${String(observed.inode)}`;
    },
    rejectReparse(path: string): void { ancestry(path); usingHandle(open(path), handle => { facts(handle); }); },
    flush(path: string): void {
      ancestry(path);
      const before = lstatSync(path, { bigint: true });
      usingHandle(open(path, true), handle => {
        const observed = facts(handle);
        requireFact(observed.device === before.dev && observed.inode === before.ino, "native-flush-identity-changed");
        requireFact(flush(handle) !== 0, "native-flush-failed");
        const after = lstatSync(path, { bigint: true });
        requireFact(after.dev === observed.device && after.ino === observed.inode, "native-flush-identity-changed");
      });
    },
    publish(stage: string, path: string): void {
      requireFact(dirname(stage) === dirname(path), "native-publication-parent-mismatch");
      requireFact(!inspect(stage, lstatSync(stage, { bigint: true }), "file-0600"), "native-publication-source-unsafe");
      requireFact(move(stage, path, 8) !== 0, "native-private-publication-failed");
    },
    createDirectory: directoryCreator(bindings, security.currentUser, inspect),
  };
}
