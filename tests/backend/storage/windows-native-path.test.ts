import assert from "node:assert/strict";
import { afterEach, beforeEach, it, vi } from "vitest";
import { NATIVE_BRIDGE_VERSION } from "../../../src/backend/app/host/native-koffi.js";
import { loadNative } from "../../../src/backend/storage/windows-native-path.js";

interface ArrayType { readonly element: string; readonly size: number; readonly hint: string }
type NativeCall = (args: readonly unknown[]) => unknown;

const native = vi.hoisted(() => ({
  version: "",
  load: vi.fn<(path: string) => { func: (declaration: string) => (...args: unknown[]) => unknown }>(),
  array: vi.fn<(element: string, size: number, hint: string) => ArrayType>(),
  decode: vi.fn<(pointer: bigint, type: ArrayType) => Buffer>(),
  address: vi.fn<() => bigint>(),
}));
vi.mock("node:module", async load => ({ ...await load<typeof import("node:module")>(),
  createRequire: () => (name: string) => {
    assert.equal(name, "koffi");
    return native;
  },
}));
vi.mock("node:fs", async load => ({ ...await load<typeof import("node:fs")>(),
  lstatSync: () => ({ isSymbolicLink: () => false }),
  realpathSync: Object.assign((path: string) => path, { native: (path: string) => path }),
}));

const OWNER = 0x1000n, DACL = 0x2000n, DESCRIPTOR = 0x3000n;
const platform = Object.getOwnPropertyDescriptor(process, "platform");
beforeEach(() => {
  native.version = NATIVE_BRIDGE_VERSION;
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
});
afterEach(() => {
  if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  vi.resetAllMocks();
});

function sid(...authorities: number[]): Buffer {
  const bytes = Buffer.alloc(8 + authorities.length * 4);
  bytes[0] = 1;
  bytes[1] = authorities.length;
  bytes[7] = 5;
  authorities.forEach((value, index) => bytes.writeUInt32LE(value, 8 + index * 4));
  return bytes;
}

function acl(principal: Buffer, mask: number): Buffer {
  const bytes = Buffer.alloc(16 + principal.length);
  bytes[0] = 2;
  bytes.writeUInt16LE(bytes.length, 2);
  bytes.writeUInt16LE(1, 4);
  bytes.writeUInt16LE(8 + principal.length, 10);
  bytes.writeUInt32LE(mask, 12);
  principal.copy(bytes, 16);
  return bytes;
}

function changed(bytes: Buffer, offset: number, value: number): Buffer {
  const copy = Buffer.from(bytes);
  copy[offset] = value;
  return copy;
}

function output(slot: unknown, value: unknown): void {
  assert.ok(Array.isArray(slot));
  slot[0] = value;
}

function nativeWorld() {
  const memory = new Map<bigint, Buffer>();
  const opened: unknown[] = [], closed: unknown[] = [], freed: unknown[] = [];
  const calls: Readonly<Record<string, NativeCall>> = {
    CreateFileW: () => {
      const handle = BigInt(opened.length + 1);
      opened.push(handle);
      return handle;
    },
    CloseHandle: args => {
      closed.push(args[0]);
      return 1;
    },
    GetFileInformationByHandle: () => 1,
    GetFileInformationByHandleEx: () => 1,
    GetVolumeInformationByHandleW: args => {
      assert.ok(Buffer.isBuffer(args[6]));
      args[6].write("NTFS", "utf16le");
      return 1;
    },
    GetSecurityInfo: args => {
      output(args[3], OWNER);
      output(args[5], DACL);
      output(args[7], DESCRIPTOR);
      return 0;
    },
    GetSecurityDescriptorControl: args => {
      output(args[1], 4);
      return 1;
    },
    LocalFree: args => {
      freed.push(args[0]);
      return null;
    },
  };
  native.load.mockReturnValue({ func: declaration => (...args) => {
    const call = calls[/(\w+)\(/u.exec(declaration)?.[1] ?? ""];
    assert.ok(call, declaration);
    return call(args);
  } });
  native.array.mockImplementation((element, size, hint) => ({ element, size, hint }));
  native.decode.mockImplementation((pointer, type) => {
    const bytes = memory.get(pointer);
    assert.ok(bytes);
    return Buffer.from(bytes.subarray(0, type.size));
  });
  const { tools } = loadNative();
  return {
    opened, closed, freed, retained: tools.handles.retained,
    read(owner: Buffer, dacl: Buffer) {
      memory.set(OWNER, owner);
      memory.set(DACL, dacl);
      return tools.handles.usingHandle(tools.handles.open("C:\\fixture"), handle => tools.facts(handle).security);
    },
  };
}

const SYSTEM = sid(18), ADMINISTRATORS = sid(32, 544);
const systemSecurity = { owner: "S-1-5-18", directory: false, aces: [{ type: 0, flags: 0, mask: 0x1f01ff, sid: "S-1-5-18" }] };
const administratorSecurity = { owner: "S-1-5-32-544", directory: false,
  aces: [{ type: 0, flags: 0, mask: 0x120089, sid: "S-1-5-32-544" }] };

it("reuses the security header type while decoding changed headers and full values on every read", () => {
  const world = nativeWorld();
  assert.deepEqual(world.read(SYSTEM, acl(SYSTEM, 0x1f01ff)), systemSecurity);
  assert.deepEqual(world.read(ADMINISTRATORS, acl(ADMINISTRATORS, 0x120089)), administratorSecurity);
  assert.deepEqual(native.decode.mock.calls.map(([pointer, type]) => [pointer, type.size]), [
    [DACL, 8], [OWNER, 8], [OWNER, 12], [DACL, 28],
    [DACL, 8], [OWNER, 8], [OWNER, 16], [DACL, 32],
  ]);
  assert.deepEqual(native.array.mock.calls, [
    ["uint8", 8, "Buffer"], ["uint8", 12, "Buffer"], ["uint8", 28, "Buffer"],
    ["uint8", 16, "Buffer"], ["uint8", 32, "Buffer"],
  ]);
  assert.deepEqual(world.freed, [DESCRIPTOR, DESCRIPTOR]);
  assert.deepEqual(world.closed, world.opened);
  assert.equal(world.opened.length, 2);
  assert.equal(world.retained.size, 0);
});

it.each([
  { fault: "an owner revision", reason: "malformed-sid", owner: changed(SYSTEM, 0, 2), dacl: acl(SYSTEM, 0x1f01ff) },
  { fault: "an owner authority count", reason: "malformed-sid", owner: changed(SYSTEM, 1, 16), dacl: acl(SYSTEM, 0x1f01ff) },
  { fault: "a DACL length", reason: "malformed-dacl", owner: SYSTEM, dacl: changed(acl(SYSTEM, 0x1f01ff), 2, 7) },
  { fault: "a short owner header", reason: "native-buffer-unproved", owner: SYSTEM.subarray(0, 7), dacl: acl(SYSTEM, 0x1f01ff) },
  { fault: "a short DACL header", reason: "native-buffer-unproved", owner: SYSTEM, dacl: acl(SYSTEM, 0x1f01ff).subarray(0, 7) },
])("refuses $fault through the reused header type and releases the read", ({ reason, owner, dacl }) => {
  const world = nativeWorld();
  assert.deepEqual(world.read(SYSTEM, acl(SYSTEM, 0x1f01ff)), systemSecurity);
  assert.throws(() => world.read(owner, dacl), { name: "WindowsPrivatePathError", reason });
  assert.deepEqual(world.freed, [DESCRIPTOR, DESCRIPTOR]);
  assert.deepEqual(world.closed, world.opened);
  assert.equal(world.retained.size, 0);
  assert.deepEqual(world.read(ADMINISTRATORS, acl(ADMINISTRATORS, 0x120089)), administratorSecurity);
  assert.deepEqual(world.freed, [DESCRIPTOR, DESCRIPTOR, DESCRIPTOR]);
  assert.deepEqual(world.closed, world.opened);
  assert.equal(native.array.mock.calls.filter(([, size]) => size === 8).length, 1);
});
