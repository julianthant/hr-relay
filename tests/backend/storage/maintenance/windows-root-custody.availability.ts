import assert from "node:assert/strict";
import { vi } from "vitest";
import { profileProcessQuery } from "../../../../src/backend/storage/maintenance/process-closure.js";
import * as handles from "../../../../src/backend/storage/windows-backup-handles.js";

export function watchQueries(resources: AsyncDisposableStack) {
  const calls = vi.spyOn(profileProcessQuery, "spawnSync");
  resources.defer(() => calls.mockRestore());
  return calls;
}

export function assumeClearAvailability(resources: AsyncDisposableStack) {
  const native = handles.loadCustodyNative();
  const path = String.raw`C:\Windows\System32\rstrtmgr.dll`;
  const library = native.koffi.load(path);
  const func = new Proxy(library.func.bind(library), {
    apply(_target, _receiver, [signature]: unknown[]) {
      assert.ok(typeof signature === "string" && / Rm(?:StartSession|RegisterResources|GetList|EndSession)\(/u.test(signature));
      return () => 0;
    },
  });
  const load = vi.spyOn(handles, "loadCustodyNative");
  resources.defer(() => load.mockRestore());
  load.mockReturnValue({
    ...native,
    custodyProbe: path => native.custodyProbe(path, false),
    koffi: { ...native.koffi, load(name) {
      assert.equal(name, path);
      return { ...library, func };
    } },
  });
}
