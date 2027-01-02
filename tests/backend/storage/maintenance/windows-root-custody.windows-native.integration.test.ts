import assert from "node:assert/strict";
import { once } from "node:events";
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, vi } from "vitest";
import { z } from "zod";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { isOfflineMaintenanceOperationActive, type OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { profileProcessQuery } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { custodyFailureStage, withWindowsRootCustody } from "../../../../src/backend/storage/maintenance/windows-root-custody.js";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery, hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import * as windowsPath from "../../../../src/backend/storage/windows-native-path.js";
import { checkAntimalwareCensus, checkFixtureCensus, assertQueryRefusal, assumeClearAvailability, checkQueryRaces, watchQueries } from "./windows-root-custody.availability.js";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";
import { createWindowsPrivateFixture, holdMappedView } from "../../../support/helpers/windows-private-path-fixture.js";

const holder = String.raw`
const assert = require("node:assert/strict")
const koffi = require("koffi")
const kernel = koffi.load("kernel32.dll")
const open = kernel.func("void * __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)")
const close = kernel.func("int __stdcall CloseHandle(void *)")
const mode = process.env.HOLD_MODE
let release = () => {}
const path = process.env.HOLD_PATH
if (mode === "wal") {
  const db = new (require("node:sqlite").DatabaseSync)(path)
  assert.equal(db.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal")
  db.exec("INSERT INTO sample VALUES(1)")
  db.exec("BEGIN IMMEDIATE")
  db.exec("INSERT INTO sample VALUES(2)")
  assert.ok(db.isTransaction)
  release = () => {
    db.exec("ROLLBACK")
    db.close()
  }
} else if (mode === "cwd") {
  process.chdir(path)
  assert.equal(process.cwd(), path)
} else if (mode !== "command") {
  const access = { reader: 0x80000000, writer: 0x40000000, directory: 0x80000000, mapping: 0x80000000,
    read: 1, list: 1, write: 2, addFile: 2, append: 4, addDirectory: 4, execute: 32, traverse: 32, delete: 65536, attributes: 128 }
  assert.ok(access[mode])
  const file = open(path, access[mode], 7, null, 3, 0x02000000, null)
  assert.ok(file && file !== -1n && file !== 0xffffffffffffffffn)
  release = () => assert.equal(close(file), 1)
  if (mode === "mapping") {
    const create = kernel.func("void * __stdcall CreateFileMappingW(void *, void *, uint32, uint32, uint32, str16)")
    const map = kernel.func("void * __stdcall MapViewOfFile(void *, uint32, uint32, uint32, size_t)")
    const unmap = kernel.func("int __stdcall UnmapViewOfFile(void *)")
    const section = create(file, null, 2, 0, 0, null)
    assert.ok(section)
    const view = map(section, 4, 0, 0, 0)
    assert.ok(view)
    assert.equal(close(section), 1)
    release()
    assert.equal(koffi.decode(view, "uint8"), Number(process.env.FIRST_BYTE))
    release = () => {
      assert.equal(koffi.decode(view, "uint8"), Number(process.env.FIRST_BYTE))
      assert.equal(unmap(view), 1)
    }
  }
}
process.on("message", message => {
  if (message === "release" || message === "stop") {
    release()
    release = () => {}
    if (message === "stop") process.disconnect()
  }
})
process.send("ready")
`;
async function hold(path: string, mode: string) {
  return startOwnedChild({
    command: process.execPath,
    args: ["-e", holder, ...(mode === "command" ? [path] : [])],
    env: { ...process.env, HOLD_PATH: path, HOLD_MODE: mode, FIRST_BYTE: mode === "mapping" && path.endsWith("-shm") ? String(readFileSync(path)[0]) : "83" },
    readyMs: 5000,
    stopMs: 3000,
    stdio: "ipc",
    async ready(child, signal) {
      z.tuple([z.literal("ready"), z.undefined()]).parse(await once(child, "message", { signal }));
    },
  });
}
async function setup(resources: AsyncDisposableStack) {
  const fixture = createWindowsPrivateFixture();
  resources.defer(fixture.close);
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  resources.defer(() => lifetime.close());
  const admission = acquireEntrypointAdmission(fixture.root, "exclusive", lifetime);
  resources.defer(() => admission.release());
  const root = join(fixture.root, "stopped");
  const nested = join(root, "nested");
  mkdirSync(nested, { recursive: true });
  const file = join(nested, "sample.db");
  {
    using database = new DatabaseSync(file);
    database.exec("CREATE TABLE sample(value INTEGER)");
  }
  const run = (step: Parameters<typeof withWindowsRootCustody>[2]) => withWindowsRootCustody(admission, root, step);
  return { root, nested, file, lifetime, admission, workspace: fixture.root, run };
}
function failFinalQuery(fault: string, work: Error) {
  const native = windowsPath.loadNative();
  let active = false;
  let failed = false;
  let closed = false;
  const stream = fault === "FindNextStreamW";
  const library = stream ? native.kernel : native.koffi.load(String.raw`C:\Windows\System32\rstrtmgr.dll`);
  const func = new Proxy(library.func.bind(library), {
    apply(_target, _receiver, args: unknown[]) {
      const signature = z.string().parse(args[0]);
      const real = library.func(signature);
      if (signature.includes(fault)) return (...inputs: unknown[]) => {
        if (!active) {
          const status: unknown = real(...inputs);
          return status;
        }
        failed = true;
        if (stream) throw work;
        return 5;
      };
      if (signature.includes(stream ? "FindClose" : "RmEndSession")) return (...inputs: unknown[]) => {
        const status: unknown = real(...inputs);
        if (!failed) return status;
        assert.equal(status, stream ? 1 : 0);
        closed = true;
        return stream ? 0 : 5;
      };
      return real;
    },
  });
  const binding = { ...library, func };
  const load = vi.spyOn(windowsPath, "loadNative").mockReturnValue(stream
    ? { ...native, kernel: binding }
    : { ...native, koffi: { ...native.koffi, load: () => binding } });
  return {
    activate() { active = true; },
    restore() { load.mockRestore(); },
    closed: () => closed,
  };
}
describe.skipIf(process.platform !== "win32")("Windows stopped root custody", () => {
  it("proves the fixture command census with the real Windows query", async () => {
    await using resources = new AsyncDisposableStack();
    const { run } = await setup(resources);
    const calls = watchQueries(resources);
    checkFixtureCensus(run, calls);
  });
  it("requires two clear queries before the callback and two more after it without contention", async () => {
    await using resources = new AsyncDisposableStack();
    const { run, lifetime } = await setup(resources);
    const calls = watchQueries(resources);
    const clear = { pid: 1, output: [], status: 0, signal: null, stdout: "clear", stderr: "" };
    calls.mockReturnValue(clear);
    assumeClearAvailability(resources);
    const observations: number[] = [];
    run(() => { observations.push(calls.mock.calls.length); });
    assert.deepEqual(observations, [2]);
    assert.equal(calls.mock.calls.length, 4);
    checkQueryRaces(run, calls);
    const refused = (status: number | null) => ({ ...clear, status, stdout: "" });
    const timeout = { ...refused(null), error: Object.assign(new Error("query"), { code: "ETIMEDOUT" }) };
    for (const [answers, stage] of [
      [[refused(60)], "process-query 60"], [[clear, refused(60)], "process-query 60"],
      [[refused(61)], "process-query 61"],
      [[{ ...clear, stdout: "clear|42:124:3:sample.exe" }, refused(53)], "process-query 53"],
      [[{ ...clear, stdout: "clear|42:124:3:sample.exe" }, refused(68)], "process-query 68"],
      [[refused(62)], "process-query 62"], [[clear, refused(62)], "process-query 62"],
      [[clear, timeout], "process-query timeout"],
      [[clear, clear, { ...clear, stdout: "clear|42:124:4:sample.exe" }], "protected-set-drift"],
      [[clear, { ...clear, stdout: "clear|42:124:3:sample.exe" }, { ...clear, stdout: "clear|42:124:4:sample.exe" }], "protected-set-drift"],
    ] as const) {
      calls.mockClear();
      for (const answer of answers) calls.mockReturnValueOnce(answer);
      assertQueryRefusal(run, calls, stage, answers.length);
      lifetime.assertRuntimeAvailable();
    }
  });
  it.each(["stable", "start and stop", "mixed", "drift", 0, 1, 2, 4, 8])("checks Windows backup protection for %s", async mode => {
    await using resources = new AsyncDisposableStack();
    const { run } = await setup(resources);
    assumeClearAvailability(resources);
    checkAntimalwareCensus(run, watchQueries(resources), mode);
  });
  it.each(["busy", "alternating mappings", "lost", "changed", "unknown", "none", "failed", "stable", "timeout"])("checks protected process evidence for %s", async mode => {
    await using resources = new AsyncDisposableStack();
    const { file, run } = await setup(resources);
    if (mode === "busy") resources.defer((await hold(file, "writer")).stop);
    const calls = watchQueries(resources);
    const answer = (stdout: string, status = 0) => ({ pid: 1, output: [], status, signal: null, stdout, stderr: "" });
    calls.mockReturnValue(answer("clear|42:123:4:sample.exe"));
    if (mode === "alternating mappings") {
      assumeClearAvailability(resources);
      const clear = answer("clear"), mapped = answer("", 45);
      calls.mockReturnValueOnce(clear).mockReturnValueOnce(mapped).mockReturnValueOnce(clear).mockReturnValueOnce(mapped).mockReturnValueOnce(clear);
    }
    if (mode === "lost" || mode === "changed") calls.mockReturnValueOnce(answer("clear|42:123:4:sample.exe")).mockReturnValueOnce(answer(mode === "lost" ? "clear" : "clear|42:123:2:sample.exe"));
    if (mode === "unknown" || mode === "none") calls.mockReturnValueOnce(answer("clear|42:123:" + (mode === "none" ? "4294967294" : "99") + ":sample.exe"));
    if (mode === "failed") calls.mockReturnValueOnce(answer("", 50));
    if (mode === "timeout") calls.mockReturnValueOnce({ ...answer(""), status: null, error: Object.assign(new Error("query"), { code: "ETIMEDOUT" }) });
    const step = vi.fn(() => undefined);
    if (mode === "stable") assert.throws(() => run(step), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "windows-root-protected-process");
      assert.equal(custodyFailureStage(error), "protected-process sample.exe level=4");
      return true;
    });
    else assert.throws(() => run(step), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, mode === "busy" || mode === "alternating mappings" ? "windows-root-busy" : "windows-root-unproved");
      if (mode === "timeout") assert.equal(custodyFailureStage(error), "process-query timeout");
      return true;
    });
    assert.equal(step.mock.calls.length, 0);
    if (mode === "timeout") assert.equal(calls.mock.calls.length, 1);
    if (mode === "alternating mappings") assert.equal(calls.mock.calls.length, 5);
  });
  it.each(["same", "changed", "mapped same", "mapped changed", "mapped final same", "mapped queued same"])("checks an exited process with a %s creation time", async identity => {
    const mapped = identity.startsWith("mapped"), queued = identity === "mapped queued same";
    const same = identity.endsWith("same");
    await using resources = new AsyncDisposableStack();
    const { run } = await setup(resources);
    const query = profileProcessQuery.spawnSync;
    const calls = watchQueries(resources);
    calls.mockImplementationOnce((command, args, options) => {
      const script = args?.at(-1);
      assert.ok(args && script);
      const hooked = script.replace("public static class CommandReader {", "$&\n    public static System.Diagnostics.Process Child;")
        .replace(queued ? "if (Inspect(handles[i]" : mapped ? identity === "mapped final same" ? "Stage = 52;" : "Stage = 51;" : "long before, after;", `${queued ? "" : "$&"}
            if (Child != null && ${queued ? "i == 0 && handles[1] != IntPtr.Zero" : "Child.Id == id"}) {
                Child.StandardInput.WriteLine("exit 0");
                Child.StandardInput.Close();
                if (!Child.WaitForExit(3000)) throw new TimeoutException();
                Child.Dispose();
                Child = null;
            } ${queued ? "$&" : ""}`);
      const changed = hooked.replace("foreach ($p in (Get-CimInstance", String.raw`
$start = New-Object Diagnostics.ProcessStartInfo
$start.FileName = "${mapped ? "C:\\Windows\\System32\\cmd.exe" : "C:\\Windows\\SysWOW64\\cmd.exe"}"
$start.Arguments = "/d /q"
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$child = [Diagnostics.Process]::Start($start)
$listed = [pscustomobject]@{
  ProcessId = $child.Id; SessionId = $session; Name = "cmd.exe"
  CreationDate = $child.StartTime.AddMilliseconds(${same ? 0 : 1})
  CommandLine = $null
}
$line = [CommandReader]::Read($child.Id, $child.StartTime.ToFileTimeUtc())
if (!$line -or !$line.Contains("/d /q") -or [CommandReader]::Failure) { exit 40 }
[CommandReader]::Child = $child
${mapped ? `$starts[[uint32]$child.Id] = $listed.CreationDate.ToFileTimeUtc()
$starts[[uint32]$PID] = [Diagnostics.Process]::GetCurrentProcess().StartTime.ToFileTimeUtc()
try { if ([CommandReader]::Mapped(@(${queued ? "$PID, " : ""}$child.Id), $starts, $root)) { exit 45 } } catch { if ([CommandReader]::Failure -ne "ProcessIdentity:-1") { exit 40 }; exit ([CommandReader]::Stage) }
if ([CommandReader]::Child -or ![CommandReader]::Exited) { exit 40 }
foreach ($p in (Get-CimInstance` : "foreach ($p in @($listed) + (Get-CimInstance"}`);
      assert.notEqual(changed, hooked);
      return query(command, [...args.slice(0, -1), changed], options);
    });
    const step = vi.fn(() => undefined);
    if (same) run(step);
    else assert.throws(() => run(step), { message: "windows-root-unproved" });
    assert.ok(calls.mock.calls.length >= (same ? 4 : 1));
    for (const result of calls.mock.results) {
      assert.ok(result.type === "return");
      assert.equal(result.value.status, same ? 0 : mapped ? 51 : 38);
    }
    assert.equal(step.mock.calls.length, same ? 1 : 0);
  });
  it.each(["match", "reused", "unreadable"])("checks a hidden command against its process identity for %s", async scenario => {
    await using resources = new AsyncDisposableStack();
    const { file, run } = await setup(resources);
    const visitor = await hold(file, "command");
    resources.defer(visitor.stop);
    assert.ok(visitor.child.pid);
    const query = profileProcessQuery.spawnSync;
    const calls = watchQueries(resources);
    calls.mockImplementationOnce((command, args, options) => {
      const script = args?.at(-1);
      assert.ok(args && script);
      const target = `$p.ProcessId -eq ${String(visitor.child.pid)}`;
      const masked = script.replace("$command = $p.CommandLine", `$command = if (${target}) { $null } else { $p.CommandLine }`);
      assert.notEqual(masked, script);
      const changed = scenario === "reused" ? masked.replace("$p.CreationDate.ToFileTimeUtc()", `$p.CreationDate.ToFileTimeUtc() + $(if (${target}) { 10000 } else { 0 })`)
        : scenario === "unreadable" ? masked.replace("Read($p.ProcessId,", `Read($(if (${target}) { 0 } else { $p.ProcessId }),`) : masked;
      if (scenario !== "match") assert.notEqual(changed, masked);
      return query(command, [...args.slice(0, -1), changed], options);
    });
    const error = scenario === "match" ? "windows-root-command" : "windows-root-unproved";
    assert.throws(() => run(() => assert.fail()), { message: error });
    assert.equal(calls.mock.calls.length, 1);
  });
  it.each([
    ["reader", "file"], ["writer", "file"], ["directory", "folder"], ["mapping", "file"], ["command", "file"],
    ["read", "file"], ["write", "file"], ["append", "file"], ["execute", "file"], ["delete", "file"],
    ["list", "folder"], ["addFile", "folder"], ["addDirectory", "folder"], ["traverse", "folder"], ["delete", "folder"],
    ["cwd", "folder"], ["wal", "file"], ["mapping", "-shm"], ["reader", "-wal"],
  ])("refuses a persistent %s on %s and releases custody", async (mode, target) => {
    await using resources = new AsyncDisposableStack();
    const { nested, file, run, lifetime } = await setup(resources);
    const path = target === "folder" ? nested : target === "file" ? file : file + target;
    if (target.startsWith("-")) {
      const db = new DatabaseSync(file);
      let bytes: Buffer;
      try {
        db.exec("PRAGMA journal_mode=WAL; INSERT INTO sample VALUES(3)");
        bytes = readFileSync(path);
        assert.ok(bytes.length > 0);
      } finally { db.close(); }
      writeFileSync(path, bytes);
    }
    const visitor = await hold(path, mode);
    resources.defer(visitor.stop);
    if (mode === "wal") for (const suffix of ["-wal", "-shm"]) assert.ok(statSync(file + suffix).size > 0);
    const calls = watchQueries(resources);
    const step = vi.fn(() => undefined);
    const probe = (phase: "held" | "released") => {
      try { run(step); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "windows-root-unproved") throw error;
        assert.fail(`windows-root-unproved ${phase} ${custodyFailureStage(error) ?? "unknown"}`);
      }
    };
    assert.throws(() => probe("held"), { message: mode === "command" ? "windows-root-command" : "windows-root-busy" });
    assert.equal(step.mock.calls.length, 0);
    assert.equal(calls.mock.calls.length, mode === "command" ? 1 : 5);
    lifetime.assertRuntimeAvailable();
    await visitor.stop();
    calls.mockClear();
    probe("released");
    assert.ok(calls.mock.calls.length >= 4);
    assert.equal(step.mock.calls.length, 1);
  });
  it("blocks a view held by Relay after both handles close without changing the file", async () => {
    await using resources = new AsyncDisposableStack();
    const { file, run } = await setup(resources);
    const { kernel } = windowsPath.loadNative();
    const original = readFileSync(file);
    const open = kernel.func("void * __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)");
    const close = kernel.func("int __stdcall CloseHandle(void *)");
    const lastError = kernel.func("uint32 __stdcall GetLastError()");
    const release = holdMappedView(kernel, file);
    const before = statSync(file, { bigint: true });
    const step = vi.fn(() => undefined);
    try {
      for (const access of [0x40000000, 0x10000]) {
        const handle: unknown = open(file, access, 0, null, 3, 0x00200000, null);
        const refused = handle === -1n || handle === 0xffffffffffffffffn;
        const code: unknown = refused ? lastError() : 0;
        if (!refused) assert.equal(close(handle), 1);
        assert.ok(code === 0 || code === 32 || code === 1224);
      }
      assert.throws(() => run(step), { message: "windows-root-busy" });
      assert.equal(step.mock.calls.length, 0);
      assert.deepEqual(statSync(file, { bigint: true }), before);
      assert.deepEqual(readFileSync(file), original);
    } finally {
      release();
    }
    run(step);
    assert.equal(step.mock.calls.length, 1);
  });
  it("allows a folder handle with only FILE_READ_ATTRIBUTES", async () => {
    await using resources = new AsyncDisposableStack();
    const { nested, run } = await setup(resources);
    const visitor = await hold(nested, "attributes");
    resources.defer(visitor.stop);
    const step = vi.fn(() => undefined);
    run(step);
    assert.equal(step.mock.calls.length, 1);
  });
  it.each(["file", "folder", "root"])("refuses a named stream on a %s even after its writer leaves", async target => {
    await using resources = new AsyncDisposableStack();
    const { root, nested, file, run, lifetime } = await setup(resources);
    const stream = target === "file" ? file + ":Zone.Identifier" : (target === "root" ? root : nested) + ":extra";
    const clear = vi.fn(() => undefined);
    run(clear);
    assert.equal(clear.mock.calls.length, 1);
    writeFileSync(stream, "synthetic");
    const visitor = await hold(stream, "writer");
    resources.defer(visitor.stop);
    const step = vi.fn(() => undefined);
    assert.throws(() => run(step), { message: "windows-root-unproved" });
    await visitor.stop();
    assert.throws(() => run(step), { message: "windows-root-unproved" });
    assert.equal(step.mock.calls.length, 0);
    lifetime.assertRuntimeAvailable();
    unlinkSync(stream);
    run(clear);
    assert.equal(clear.mock.calls.length, 2);
  });
  it.each(["substitution", "network", "incomplete streams"])("refuses a native answer showing %s", async fault => {
    await using resources = new AsyncDisposableStack();
    const { run, lifetime } = await setup(resources);
    const native = windowsPath.loadNative();
    let injected = false;
    const func = new Proxy(native.kernel.func.bind(native.kernel), {
      apply(_target, _receiver, args: unknown[]) {
        const signature = z.string().parse(args[0]);
        if (fault !== "incomplete streams" && signature.includes("QueryDosDeviceW")) {
          return (_drive: string, buffer: Buffer) => {
            injected = true;
            const target = fault === "substitution" ? "\\??\\C:\\folder" : "\\Device\\Mup\\server\\share";
            return buffer.write(target + "\0\0", "utf16le") / 2;
          };
        }
        const real = native.kernel.func(signature);
        if (signature.includes("FindNextStreamW")) return (handle: bigint, data: Buffer) => {
          injected = true;
          const status: unknown = real(handle, data);
          return status;
        };
        if (signature.includes("GetLastError")) return () => {
          const status: unknown = real();
          return injected ? 5 : status;
        };
        return real;
      },
    });
    const load = vi.spyOn(windowsPath, "loadNative").mockReturnValue({ ...native, kernel: { ...native.kernel, func } });
    resources.defer(() => load.mockRestore());
    const step = vi.fn(() => undefined);
    assert.throws(() => run(step), { message: "windows-root-unproved" });
    assert.equal(injected, true);
    assert.equal(step.mock.calls.length, 0);
    lifetime.assertRuntimeAvailable();
  });
  it.each(["RmRegisterResources", "RmGetList", "FindNextStreamW"])("retains custody when %s and its close fail together", async fault => {
    await using resources = new AsyncDisposableStack();
    const { run, admission, lifetime, workspace } = await setup(resources);
    const work = new Error("stream call failed");
    const injection = failFinalQuery(fault, work);
    resources.defer(() => injection.restore());
    const callback = new Error("callback failed");
    let operation: OfflineMaintenanceOperation | undefined;
    let retained: unknown;
    const recovery = createBrowserSourceRecovery();
    assert.throws(() => run(() => {
      operation = admission.machine.maintenanceOperation();
      injection.activate();
      throw callback;
    }), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      const errors: readonly unknown[] = error.errors;
      assert.equal(errors[0], callback);
      const final = errors[1];
      assert.equal(error.cause, final);
      assert.ok(final instanceof Error && "error" in final && "suppressed" in final);
      assert.ok(final.error instanceof AuthoritySourceClosureUnprovedError);
      assert.ok(final.error.cause instanceof Error);
      assert.equal(final.error.cause.message, "windows-root-unproved");
      assert.ok(final.suppressed instanceof Error);
      if (fault === "FindNextStreamW") assert.equal(final.suppressed, work);
      else assert.equal(final.suppressed.message, "windows-root-unproved");
      assert.notEqual(final.error.cause, final.suppressed);
      assert.ok(hasUnprovedSourceClosure(error));
      recovery.retain(final.error);
      retained = final;
      return true;
    });
    assert.ok(injection.closed());
    assert.ok(operation && isOfflineMaintenanceOperationActive(operation));
    assert.throws(() => lifetime.assertRuntimeAvailable(), error => error === retained);
    assert.throws(() => lifetime.beginOfflineMaintenance(workspace), error => error === retained);
    assert.throws(() => admission.machine.beginOfflineMaintenance(), { reason: "offline-maintenance-busy" });
    assert.throws(() => admission.release(), error => error === retained);
    const held = operation;
    await recovery.prove(async () => held.release());
    lifetime.assertRuntimeAvailable();
    admission.machine.beginOfflineMaintenance().release();
  });
  it.each(["clear", "changed"])("retains an unproved callback close with a %s final census", async final => {
    await using resources = new AsyncDisposableStack();
    const { file, run, lifetime, admission, workspace } = await setup(resources);
    const failure = new AuthoritySourceClosureUnprovedError([new Error("synthetic close")]);
    const recovery = createBrowserSourceRecovery();
    recovery.retain(failure);
    const calls = watchQueries(resources);
    let before = 0;
    let retained: unknown;
    assert.throws(() => run(() => {
      const operation = admission.machine.maintenanceOperation();
      resources.defer(() => recovery.prove(async () => {
        assert.ok(isOfflineMaintenanceOperationActive(operation));
        operation.release();
      }));
      before = calls.mock.calls.length;
      if (final === "changed") writeFileSync(file + "-wal", "synthetic");
      throw failure;
    }), (error: unknown) => {
      assert.ok(hasUnprovedSourceClosure(error));
      retained = error;
      if (final === "clear") assert.equal(error, failure);
      else {
        assert.ok(error instanceof AggregateError);
        const errors: readonly unknown[] = error.errors;
        assert.equal(errors[0], failure);
        assert.ok(errors[1] instanceof Error);
        assert.equal(errors[1].message, "windows-root-changed");
      }
      return true;
    });
    if (final === "clear") assert.ok(calls.mock.calls.length >= before + 2);
    assert.throws(() => lifetime.assertRuntimeAvailable(), error => error === retained);
    assert.throws(() => lifetime.beginOfflineMaintenance(workspace), error => error === retained);
    assert.throws(() => admission.machine.beginOfflineMaintenance(), { reason: "offline-maintenance-busy" });
    assert.throws(() => admission.release(), error => error === retained);
  });
  it("rechecks a visitor who leaves after the first probe", async () => {
    await using resources = new AsyncDisposableStack();
    const { file, run } = await setup(resources);
    const visitor = await hold(file, "reader");
    resources.defer(visitor.stop);
    const query = profileProcessQuery.spawnSync;
    const calls = watchQueries(resources);
    calls.mockImplementationOnce((...args) => {
      visitor.child.send("release");
      return query(...args);
    });
    run(() => {
      assert.ok(calls.mock.calls.length >= 3 && calls.mock.calls.length <= 5);
    });
  });
  it("rejects a sidecar created between the first two inventories", async () => {
    await using resources = new AsyncDisposableStack();
    const { file, run } = await setup(resources);
    const query = profileProcessQuery.spawnSync;
    const calls = watchQueries(resources);
    calls.mockImplementationOnce((...args) => {
      writeFileSync(file + "-shm", "synthetic");
      return query(...args);
    });
    assert.throws(() => run(() => assert.fail()), /windows-root-changed/u);
  });
  it.each([0, 1, 23, 31, 32, 33, 34, 35, 41, 42, 43, 44])("refuses incomplete process output without disclosing the root at exit %i", async status => {
    await using resources = new AsyncDisposableStack();
    const { file, run, lifetime } = await setup(resources);
    const calls = watchQueries(resources);
    calls.mockReturnValue({ pid: 1, output: [], status, signal: null, stdout: status === 0 ? file : "", stderr: "" });
    assertQueryRefusal(run, calls, status === 0 ? "process-query malformed" : "process-query " + status, 1);
    lifetime.assertRuntimeAvailable();
  });
  it.each(["sidecar", "replacement", "junction", "hardlink"])("refuses a %s across the step", async change => {
    await using resources = new AsyncDisposableStack();
    const { root, file, run, lifetime } = await setup(resources);
    let entered = false;
    assert.throws(() => run(() => {
      entered = true;
      if (change === "sidecar") writeFileSync(file + "-wal", "synthetic");
      if (change === "junction") symlinkSync(root, join(root, "alias"), "junction");
      if (change === "hardlink") linkSync(file, join(root, "other"));
      if (change === "replacement") {
        renameSync(file, root + ".old");
        writeFileSync(file, "replacement");
      }
    }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /windows-root-(changed|unproved)/u);
      assert.equal(entered, true, custodyFailureStage(error) ?? "Custody failed before the step ran");
      return true;
    });
    lifetime.assertRuntimeAvailable();
  });
  it("holds Relay locks across SQLite, repeats the census and releases after an exception", async () => {
    await using resources = new AsyncDisposableStack();
    const { file, run, lifetime } = await setup(resources);
    const calls = watchQueries(resources);
    run(check => {
      assert.throws(() => lifetime.assertRuntimeAvailable(), { reason: "offline-maintenance-busy" });
      const db = new DatabaseSync(file);
      try {
        db.exec("INSERT INTO sample VALUES(7)");
      } finally {
        db.close();
      }
      const before = calls.mock.calls.length;
      check();
      assert.ok(calls.mock.calls.length >= before + 2);
      assert.throws(() => run(() => assert.fail()), /windows-root-unproved/u);
    });
    lifetime.assertRuntimeAvailable();
    const beforeFailure = calls.mock.calls.length;
    assert.throws(() => run(() => {
      throw new Error("step failed");
    }), /step failed/u);
    assert.ok(calls.mock.calls.length >= beforeFailure + 4);
    lifetime.assertRuntimeAvailable();
    const db = new DatabaseSync(file);
    try {
      assert.equal(db.prepare("SELECT value FROM sample").get()?.value, 7);
    } finally {
      db.close();
    }
  });
});
