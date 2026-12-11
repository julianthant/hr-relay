import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, it } from "vitest";
import { bundleBuildManifest } from "../../../../../src/backend/runtime/build-id.js";
import { parseProcessHandleSnapshot, windowsOwnerHandleListing } from "../../../../../src/backend/storage/sqlite/authority-database/windows-owner-handles.js";

function handleSnapshot(entries: readonly { handle: bigint; typeIndex: number }[], declared = entries.length) {
  const buffer = Buffer.alloc(16 + entries.length * 40);
  buffer.writeBigUInt64LE(BigInt(declared), 0);
  entries.forEach(({ handle, typeIndex }, index) => {
    const offset = 16 + index * 40;
    buffer.writeBigUInt64LE(handle, offset);
    buffer.writeBigUInt64LE(1n, offset + 8);
    buffer.writeBigUInt64LE(2n, offset + 16);
    buffer.writeUInt32LE(0x120089, offset + 24);
    buffer.writeUInt32LE(typeIndex, offset + 28);
    buffer.writeUInt32LE(0, offset + 32);
  });
  return buffer;
}

describe("Windows process handle snapshot", () => {
  it("reads each 40-byte entry's handle value and object type index", () => {
    const entries = [{ handle: 0x4n, typeIndex: 37 }, { handle: 0x1f4n, typeIndex: 42 }, { handle: 0xfffffffcn, typeIndex: 37 }];
    assert.deepEqual(parseProcessHandleSnapshot(handleSnapshot(entries)), entries);
  });

  it("ignores spare buffer space past the declared entries", () => {
    const buffer = Buffer.concat([handleSnapshot([{ handle: 0x8n, typeIndex: 40 }]), Buffer.alloc(120)]);
    assert.deepEqual(parseProcessHandleSnapshot(buffer), [{ handle: 0x8n, typeIndex: 40 }]);
  });

  it.each([
    ["a buffer shorter than the header", Buffer.alloc(8)],
    ["more declared entries than the buffer holds", handleSnapshot([{ handle: 0x8n, typeIndex: 40 }], 2)],
  ])("refuses %s", (_case, buffer) => {
    assert.throws(() => parseProcessHandleSnapshot(buffer), /owner-image-handle-snapshot-truncated/u);
  });
});

describe("Windows owner handle listing", () => {
  it("passes the pinned Koffi entry point to the child", () => {
    const entry = createRequire(import.meta.url).resolve("koffi");
    assert.deepEqual(windowsOwnerHandleListing().args, [entry]);
    assert.ok(isAbsolute(entry));
    assert.equal(createRequire(entry).resolve("koffi"), entry);
  });

  it("includes Koffi in the build manifest for the generated child", () => {
    const { script } = windowsOwnerHandleListing();
    const root = fileURLToPath(new URL("../../../../../", import.meta.url));
    const manifest = bundleBuildManifest(root, new Map([["owner-image.js", Buffer.from(script)]]));
    assert.match(manifest, /"packages":\["koffi"\]/u);
  });

  it("defines a self-contained parser and the descriptor listing without loading native code", () => {
    const { script } = windowsOwnerHandleListing();
    const context = { Buffer, BigInt, Math, Number, Error, require() { throw new Error("native-loaded-at-definition"); } };
    const parsed: unknown = runInNewContext(`${script}\nparseProcessHandleSnapshot(snapshot)`,
      { ...context, snapshot: handleSnapshot([{ handle: 0x10n, typeIndex: 44 }]) });
    assert.deepEqual(JSON.parse(JSON.stringify(parsed, (_key, value: unknown) => typeof value === "bigint" ? `${value}n` : value)),
      [{ handle: "16n", typeIndex: 44 }]);
    assert.equal(runInNewContext(`${script}\ntypeof regularFileDescriptors`, context), "function");
  });
});
