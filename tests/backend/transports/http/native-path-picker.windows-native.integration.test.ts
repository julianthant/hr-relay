import assert from "node:assert/strict";
import { spawn,type ChildProcess,type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll,afterEach,beforeAll,describe,it,vi } from "vitest";
import { createNativePathPicker } from "../../../../src/backend/transports/http/native-path-picker.js";
import { authorizeNativePickerDriver } from "../../../support/helpers/native-path-picker-driver.js";
import type { NativePathPickerRequest } from "../../../../src/models/dashboard/native-path-picker.js";

const launched = vi.hoisted(() => [] as Array<{ child: ChildProcess; closed: Promise<void> }>);
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: (...args: unknown[]) => {
    const child = Reflect.apply(actual.execFile, actual, args) as ChildProcess;
    const closed = new Promise<void>(resolve => { child.once("close", () => { resolve(); }); });
    launched.push({ child, closed });
    return child;
  } };
});

const driverScript = readFileSync(new URL("../../../support/fixtures/native-path-picker/drive-dialog.ps1", import.meta.url), "utf8");
const roots: string[] = [];
let shimRoot: string | undefined;
let shimPath: string | undefined;
afterEach(() => {
  launched.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function paths() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "native-picker-gui-"));
  roots.push(root);
  const folder = join(root, "Folder O'Brien café $(literal)");
  mkdirSync(folder);
  const file = join(folder, "Tracker O'Brien café.xlsx");
  writeFileSync(file, "synthetic");
  return { folder, file };
}

async function exercise(request: NativePathPickerRequest, action: "select" | "cancel" | "abort", path?: string, script = driverScript) {
  const controller = new AbortController();
  let driver: ChildProcessWithoutNullStreams | undefined;
  let driverClosed: Promise<void> | undefined;
  let ready = false;
  let bound = false;
  let requestPending = true;
  let authorizationRefused = false;
  let stdout = "";
  let stderr = "";
  let driverReady = false;
  let deadlineError: Error | undefined;
  const stopOwnedProcesses = () => {
    controller.abort();
    if (driver !== undefined && driver.exitCode === null && driver.signalCode === null) driver.kill("SIGKILL");
    for (const { child } of launched) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  const timer = setTimeout(() => {
    const reason = driverReady ? "native picker UI proof exceeded its bounded condition wait" : "NATIVE_PICKER_DRIVER_READY_DEADLINE";
    deadlineError = new Error(`${reason}: ${JSON.stringify({ stdout, stderr })}`);
    stopOwnedProcesses();
  }, 20_000);
  const pending = createNativePathPicker().pick(request, controller.signal).finally(() => { requestPending = false; });
  try {
    assert.equal(launched.length, 1, "Windows picker must launch the native helper");
    const owned = launched[0];
    assert.ok(owned);
    const { child } = owned;
    const pid = child.pid;
    assert.ok(pid);
    driver = spawn(child.spawnfile, ["-NoLogo", "-NoProfile", "-NonInteractive", "-MTA", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: "pipe" });
    const driving = driver;
    driving.stdout.setEncoding("utf8");
    driving.stderr.setEncoding("utf8");
    driving.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 8192) { controller.abort(); driving.kill("SIGKILL"); }
      const protocol = stdout.replace(/\r\n/gu, "\n");
      if (!bound && protocol.startsWith("BOUND\n")) {
        bound = true;
        authorizationRefused = !authorizeNativePickerDriver(child, driving.stdin, controller.signal, requestPending);
      }
      driverReady = protocol.startsWith("BOUND\nDRIVER_READY\n");
      if (!ready && protocol.startsWith("BOUND\nDRIVER_READY\nREADY\n")) {
        ready = true;
        if (action === "abort") controller.abort();
      }
    });
    driving.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 8192) { controller.abort(); driving.kill("SIGKILL"); }
    });
    driverClosed = new Promise((resolve, reject) => {
      let driverError: Error | undefined;
      driving.once("error", error => { driverError = error; });
      driving.once("close", code => {
        if (deadlineError !== undefined) reject(deadlineError);
        else if (authorizationRefused) reject(new Error("NATIVE_PICKER_ORIGINAL_NOT_AUTHORIZABLE_AT_BINDING"));
        else if (driverError !== undefined) reject(driverError);
        else if (code === 0) resolve();
        else reject(new Error(`Native picker UI driver failed (${String(code)}): ${stderr.slice(0, 8192)}`));
      });
    });
    driving.stdin.on("error", () => { controller.abort(); driving.kill("SIGKILL"); });
    driving.stdin.write(`${JSON.stringify({ pid, executable: child.spawnfile,
      kind: request.field === "paths.i9CheckTrackerPath" ? "file" : "folder", action, path, shim: shimPath })}\n`);
    const [result] = await Promise.all([pending, driverClosed]);
    assert.doesNotMatch(stderr, /#< CLIXML|<Obj S="progress"/iu);
    for (const line of stderr.split(/\r?\n/u)) {
      if (line.startsWith('{"nativeButton":') || line.startsWith('{"nativeCommand":')) process.stderr.write(`${line}\n`);
    }
    if (deadlineError !== undefined) throw deadlineError;
    assert.equal(bound, true, "the driver must bind a process handle before UI enumeration");
    assert.equal(authorizationRefused, false);
    assert.equal(ready, true, "the exact owned dialog and controls must be ready before acting");
    assert.equal(controller.signal.aborted, action === "abort");
    assert.equal(stdout.replace(/\r\n/gu, "\n"), "BOUND\nDRIVER_READY\nREADY\nDONE\n");
    assert.ok(child.exitCode !== null || child.signalCode !== null, "helper must exit before picker settles");
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    return result;
  } finally {
    stopOwnedProcesses();
    await Promise.allSettled([pending, driverClosed, ...launched.map(owned => owned.closed)]);
    clearTimeout(timer);
  }
}

async function compileDialogShim(): Promise<void> {
  const systemRoot = process.env.SystemRoot;
  assert.ok(systemRoot);
  shimRoot = mkdtempSync(join(realpathSync(tmpdir()), "native-picker-shim-"));
  shimPath = join(shimRoot, "NativePickerDialogControl.dll");
  const source = new URL("../../../support/fixtures/native-path-picker/native-picker-dialog-control.cs", import.meta.url);
  const compiler = spawn(join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    ["/noconfig", "/nologo", "/target:library", `/out:${shimPath}`, fileURLToPath(source)], { windowsHide: true, stdio: "pipe" });
  let output = "";
  let failure: Error | undefined;
  const capture = (chunk: string) => {
    output += chunk;
    if (output.length > 8192) { output = output.slice(0, 8192); compiler.kill("SIGKILL"); }
  };
  compiler.stdout.setEncoding("utf8"); compiler.stderr.setEncoding("utf8");
  compiler.stdout.on("data", capture); compiler.stderr.on("data", capture);
  const timer = setTimeout(() => compiler.kill("SIGKILL"), 10_000);
  try {
    await new Promise<void>((resolve, reject) => {
      compiler.once("error", error => { failure = error; });
      compiler.once("close", code => {
        if (failure !== undefined) reject(failure);
        else if (code !== 0) reject(new Error(`Native picker shim compilation failed: ${output}`));
        else resolve();
      });
    });
    const pid = compiler.pid;
    assert.ok(pid);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    process.stderr.write(`${JSON.stringify({ nativePickerCompiler: { pid, code: compiler.exitCode, signal: compiler.signalCode, closed: true } })}\n`);
  } finally { clearTimeout(timer); }
}

describe.runIf(process.platform === "win32")("Windows native picker dialogs", () => {
  beforeAll(compileDialogShim);
  afterAll(() => { if (shimRoot !== undefined) rmSync(shimRoot, { recursive: true, force: true }); });
  it("starts the UI clock at driver readiness after loading the assemblies", () => {
    const signal = driverScript.indexOf("[Console]::WriteLine('DRIVER_READY')");
    const lastLoad = driverScript.lastIndexOf("Add-Type");
    assert.ok(lastLoad >= 0 && lastLoad < signal);
    assert.match(driverScript.slice(signal), /^\[Console\]::WriteLine\('DRIVER_READY'\)\s+\[Console\]::Out\.Flush\(\)\s+\$watch = \[Diagnostics\.Stopwatch\]::StartNew\(\)/u);
    assert.equal(driverScript.indexOf("[Diagnostics.Stopwatch]::StartNew()") > signal, true);
  });

  it("stops a driver that never signals readiness at the original total deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = exercise({ field: "paths.reportsDir" }, "cancel");
      vi.advanceTimersByTime(19_999);
      assert.equal(launched[0]?.child.killed, false);
      vi.advanceTimersByTime(1);
      await assert.rejects(pending, /NATIVE_PICKER_DRIVER_READY_DEADLINE/u);
    } finally {
      vi.useRealTimers();
    }
  });

  it("selects the hinted Unicode and quoted folder through the actual OK control", async () => {
    const p = paths();
    assert.deepEqual(await exercise({ field: "paths.reportsDir", initialPath: p.folder }, "select"),
      { state: "selected", field: "paths.reportsDir", path: p.folder });
  });

  it("selects a Unicode and quoted file by setting the actual filename control", async () => {
    const p = paths();
    assert.deepEqual(await exercise({ field: "paths.i9CheckTrackerPath", initialPath: p.file }, "select", p.file),
      { state: "selected", field: "paths.i9CheckTrackerPath", path: p.file });
  });

  it.each([["file", "paths.i9CheckTrackerPath"], ["folder", "paths.reportsDir"]] as const)(
    "selects the owned %s when the desktop UI Automation search returns no dialog", async (kind, field) => {
      const path = paths()[kind];
      const script = driverScript.replace("$phase = 'acquire'", `$phase = 'acquire'
  $desktop = [System.Windows.Automation.AutomationElement]::RootElement
  $condition = [System.Windows.Automation.Condition]::FalseCondition`)
        .replace("$phase = 'filename'", `$phase = 'filename'
      if ($desktop.FindAll([System.Windows.Automation.TreeScope]::Children, $condition).Count -ne 0) {
        throw 'NATIVE_PICKER_EXPECTED_EMPTY_SEARCH'
      }`);
      assert.ok(script.includes("::FalseCondition"));
      assert.ok(script.includes("NATIVE_PICKER_EXPECTED_EMPTY_SEARCH"));
      assert.deepEqual(await exercise({ field, initialPath: path }, "select", path, script), { state: "selected", field, path });
    });

  it("refuses to enter the filename after losing the acquired dialog handle", async () => {
    const p = paths();
    const script = driverScript.replace("$phase = 'filename'", "$phase = 'filename'\n      $dialogHandle = [IntPtr]::Zero");
    assert.notEqual(script, driverScript);
    await assert.rejects(exercise({ field: "paths.i9CheckTrackerPath", initialPath: p.file }, "select", p.file, script),
      /phase=filename exited=False acquired=True[\s\S]*NATIVE_PICKER_OWNED_DIALOG_UNAVAILABLE/u);
  });

  it.each(["paths.reportsDir", "paths.i9CheckTrackerPath"] as const)("returns explicit user Cancel for %s", async field => {
    const p = paths();
    assert.deepEqual(await exercise({ field, initialPath: field === "paths.reportsDir" ? p.folder : p.file }, "cancel"),
      { state: "cancelled", field });
  });

  it("aborts only after the actual owned dialog and controls are ready", async () => {
    const p = paths();
    assert.deepEqual(await exercise({ field: "paths.reportsDir", initialPath: p.folder }, "abort"),
      { state: "unavailable", field: "paths.reportsDir", reason: "dialog-failed" });
  });
});
