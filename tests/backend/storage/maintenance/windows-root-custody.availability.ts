import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { vi } from "vitest";
import { profileProcessQuery } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { backupRefusalMessage } from "../../../../src/backend/storage/maintenance/windows-backup-custody.js";
import { custodyFailureStage } from "../../../../src/backend/storage/maintenance/windows-root-custody.js";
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

export function assertQueryRefusal(
  run: (step: () => undefined) => void,
  calls: ReturnType<typeof watchQueries>,
  expected: string,
  count: number,
) {
  const entries: number[] = [];
  const events: unknown[] = [];
  const diagnostics = channel("relay.windows.backup-refusal");
  const record = (stage: unknown) => { events.push(stage); };
  diagnostics.subscribe(record);
  try {
    assert.throws(() => run(() => {
      entries.push(calls.mock.calls.length);
      return undefined;
    }), error => {
      assert.ok(error instanceof Error && error.message === "windows-root-unproved");
      assert.equal(custodyFailureStage(error), expected);
      const pending = new Error("windows-backup-pending", { cause: error });
      assert.equal(backupRefusalMessage(pending), "Backup could not be confirmed. Relay will try again.");
      assert.deepEqual(events, expected === "protected-set-drift" ? [] : [expected]);
      events.length = 0;
      assert.equal(backupRefusalMessage(error), "Backup not made. Windows could not confirm that the files were closed.");
      assert.deepEqual(events, [expected]);
      return true;
    });
    assert.deepEqual(entries, expected === "protected-set-drift" ? [2] : []);
    assert.equal(calls.mock.calls.length, count);
  } finally {
    diagnostics.unsubscribe(record);
  }
}

export function checkQueryRaces(run: (step: () => undefined) => void, calls: ReturnType<typeof watchQueries>) {
  const answer = (stdout: string) => ({ pid: 1, output: [], status: 0, signal: null, stdout, stderr: "" });
  for (const outcome of ["retry:56", "retry:60", "retry:62"]) {
    calls.mockClear();
    calls.mockReturnValueOnce(answer("clear")).mockReturnValueOnce(answer(outcome));
    run(() => {
      assert.equal(calls.mock.calls.length, 4);
      return undefined;
    });
    assert.equal(calls.mock.calls.length, 6);
    calls.mockClear();
    for (let attempt = 0; attempt < 5; attempt++) calls.mockReturnValueOnce(answer(outcome));
    assert.throws(() => run(() => assert.fail()), { message: "windows-root-busy" });
    assert.equal(calls.mock.calls.length, 5);
  }
}

export function checkFixtureCensus(run: (step: () => undefined) => void, calls: ReturnType<typeof watchQueries>) {
  let stage: string | undefined;
  try {
    run(() => undefined);
  } catch (error) {
    if (error instanceof Error) stage = custodyFailureStage(error);
    if (stage?.startsWith("protected-process ")) assert.fail("windows-root-" + stage);
    throw error;
  } finally {
    for (const [, args] of calls.mock.calls) assert.ok(args?.at(-1)?.includes("exit 23"));
    for (const result of calls.mock.results) {
      assert.ok(result.type === "return");
      const { status, signal, error, stderr, stdout } = result.value;
      assert.ok(!error && signal === null && stderr === "" && status === 0 && /^clear(?:\|[1-9]\d*:[1-9]\d*:[0-48]:(?:unavailable|[A-Za-z0-9_.-]{1,128}\.[eE][xX][eE]))*$/u.test(stdout.toString()),
        stage ?? "unproved");
    }
  }
  assert.ok(calls.mock.calls.length >= 4);
}
