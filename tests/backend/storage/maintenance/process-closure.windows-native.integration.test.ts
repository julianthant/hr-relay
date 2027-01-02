import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { createNativeBrowserProbe } from "../../../../src/backend/runtime/browser/native-browser.js";
import { BrowserRootsSchema } from "../../../../src/backend/storage/browser-root-contract.js";
import { createBrowserRoots } from "../../../../src/backend/storage/browser-roots.js";
import { watchQueryPhase } from "../../../support/helpers/windows-runtime-job.js";
import { custodyFailureStage } from "../../../../src/backend/storage/maintenance/windows-root-custody.js";
import { withWindowsQueryHost } from "../../../../src/backend/storage/maintenance/windows-query-host.js";
import { profileProcessQuery, windowsCommandState } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { proveWindowsProfileClosed } from "../../../../src/backend/storage/browser-root-closure.js";
import { createPrivateDirectory } from "../../../../src/backend/storage/private-path.js";
import { loadNative } from "../../../../src/backend/storage/windows-native-path.js";
import { holdMappedView } from "../../../support/helpers/windows-private-path-fixture.js";
import { manualClock, systemClock } from "../../../../src/rules/time/clock.js";
import { BrowserProfileStillClosingError } from "../../../../src/workflow-kit/session.js";
import { createBrowserSessionFactoryFixtures } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { useWindowsProfileTemplate } from "../../../support/helpers/windows-profile-template.js";
import { withOfflineMaintenance } from "../../../support/helpers/admission-fixture.js";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";

async function visitor(file: string, command: boolean) {
  return startOwnedChild({
    command: process.execPath,
    args: ["-e", `
      const fs = require("node:fs")
      const fd = process.env.HOLD ? fs.openSync(process.env.HOLD, "r") : undefined
      const limit = setTimeout(() => process.exit(2), 60000)
      process.on("disconnect", () => process.exit(0))
      process.on("message", () => {
        clearTimeout(limit)
        if (fd !== undefined) fs.closeSync(fd)
        process.disconnect()
      })
      process.send("ready")
    `, ...(command ? ["--", file.toUpperCase().replaceAll("\\", "/")] : [])],
    env: { ...process.env, HOLD: command ? "" : file },
    stdio: "ipc", readyMs: 5000, stopMs: 3000,
    async ready(child, signal) {
      assert.equal((await once(child, "message", { signal }))[0], "ready");
    },
  });
}

function maskCommand(resources: AsyncDisposableStack, pid: number, owner: string, statuses: (number | null)[]) {
  const target = `$p.ProcessId -eq ${String(pid)}`;
  const query = profileProcessQuery.spawnSync;
  const calls = vi.spyOn(profileProcessQuery, "spawnSync");
  resources.defer(() => calls.mockRestore());
  calls.mockImplementation((command, args, options) => {
    const script = args?.at(-1);
    assert.ok(args && script);
    const masked = script.replace("$command = $p.CommandLine", `$command = if (${target}) { $null } else { $p.CommandLine }`)
      .replace("Read($p.ProcessId,", `Read($(if (${target}) { 0 } else { $p.ProcessId }),`);
    const sid = owner === "unknown" ? "@{ ReturnValue = 2 }" : '@{ ReturnValue = 0; Sid = "S-1-5-18" }';
    const changed = owner === "same user" ? masked : masked.replace("Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid",
      `if (${target}) { ${sid} } else { $& }`);
    const result = query(command, [...args.slice(0, -1), changed], options);
    statuses.push(result.status);
    return result;
  });
}

let profiles: ReturnType<typeof useWindowsProfileTemplate>;

async function setup(resources: AsyncDisposableStack, closed = true) {
  const fixture = resources.use(await profiles.openProfile());
  const profileId = fixture.machine.readProfileRegistry().activeProfileId;
  assert.ok(profileId);
  const { admission } = fixture;
  assert.equal(admission.profileBinding.profileId, profileId);
  const profileRoot = join(admission.stateRoot, "browsers");
  const profileDirectory = join(profileRoot, "workflow-host");
  const roots = createBrowserRoots(admission);
  assert.deepEqual(roots.inventory().roots, []);
  const launch = roots.beginLaunch({ profileId: admission.profileBinding.profileId, profileRoot, profileDirectory,
    credentialFingerprint: null, owner: { kind: "workflow-host" } });
  createPrivateDirectory(profileDirectory, { recursive: true, mode: 0o700 });
  const file = join(profileDirectory, "sample");
  writeFileSync(file, "synthetic");
  launch.opened();
  if (closed) {
    launch.closing();
    launch.closed();
  }
  const run = (probe: (root: string, directory: string) => Promise<void>) => withOfflineMaintenance(admission,
    operation => proveWindowsProfileClosed(admission, operation, { signal: new AbortController().signal, probe }));
  return { run, file, profileRoot, profileDirectory, roots, launch, fixture };
}

async function proveBrowserExit(resources: AsyncDisposableStack, file: string, root: string, directory: string) {
  const clock = manualClock(new Date("2026-12-01T00:00:00.000Z"));
  const context = createBrowserSessionFactoryFixtures(clock, randomUUID(), { schedule: () => ({ cancel() {} }) }).fakeLauncher();
  const native = createNativeBrowserProbe({
    clock, signal: new AbortController().signal, launchTimeoutMs: 5000, closeProofMs: 5000,
    launcher: { async launch(input) {
      const instance = await context.launcher.launch(input);
      const browser = await visitor(file, true);
      resources.defer(browser.stop);
      assert.ok(input.ownedProcess);
      input.ownedProcess({
        exited: () => browser.child.exitCode === 0,
        onExit(callback) { browser.child.once("exit", callback); },
        async stop() {
          await browser.stop();
          await context.page.close();
          await instance.close();
        },
      });
      return instance;
    } },
  });
  await native.probe(root, directory);
  assert.equal(context.contextClosed(), true);
}

function injectReaderFault(script: string, fault: string) {
  if (fault === "compile") return script.replace("public static class CommandReader", "invalid source");
  if (fault === "missing") return script.replace("$prefix = $volume", "$starts.Clear()\n$prefix = $volume");
  if (fault === "command exiting") return script
    .replace("$command = $p.CommandLine", "$command = if ($p.ProcessId -eq $PID) { $null } else { $p.CommandLine }")
    .replace("long before, after;", "long before, after; Stage = 36;")
    .replace("uint wait = WaitForSingleObject(handle, 0);", "uint wait = WaitForSingleObject(handle, 0); if (Stage == 36) { code = 0; wait = 258; }");
  if (fault === "unsignalled" || fault === "wait failure") return script.replace("uint wait = WaitForSingleObject(handle, 0);",
    `uint wait = WaitForSingleObject(handle, 0); if (Stage == 51) { code = 0; wait = ${fault === "unsignalled" ? "258" : "0xffffffff"}; }`);
  return script.replace("OpenProcess(0x100400, false, id)", "IntPtr.Zero")
    .replace("errors[i] = Marshal.GetLastWin32Error();", "errors[i] = " + (fault === "denied" ? "5;" : "87;"))
    .replace("handles[i] = OpenProcess(0x101000, false, id);", "handles[i] = IntPtr.Zero;")
    .replace("Marshal.GetLastWin32Error() == 87", "true");
}

describe.skipIf(process.platform !== "win32")("stopped Windows profile closure", () => {
  profiles = useWindowsProfileTemplate(systemClock);

  it.each(["compile", "command exiting", "unsignalled", "wait failure", "denied", "vanished", "missing"])("checks Windows reader evidence for %s", async fault => {
    await using resources = new AsyncDisposableStack();
    const { profileRoot } = await setup(resources);
    const query = profileProcessQuery.spawnSync;
    using calls = vi.spyOn(profileProcessQuery, "spawnSync").mockImplementationOnce((command, args, options) => {
      const script = args?.at(-1);
      assert.ok(args && script);
      const changed = injectReaderFault(script, fault);
      assert.notEqual(changed, script);
      return query(command, [...args.slice(0, -1), changed], options);
    });
    const failures: string[] = [];
    const result = windowsCommandState(profileRoot, "synthetic", stage => failures.push(stage));
    assert.equal(calls.mock.calls.length, 1);
    if (fault === "missing" || fault === "vanished" || fault === "unsignalled" || fault === "command exiting") {
      assert.equal(result, "retry");
      assert.deepEqual(failures, []);
    } else {
      assert.equal(result, "unproved");
      assert.deepEqual(failures, [fault === "compile" ? "55" : fault === "denied" ? "62" : "51"]);
    }
  });

  it("acknowledges one compilation before the first command check on an open input pipe", async () => {
    await using resources = new AsyncDisposableStack();
    const { profileRoot, file } = await setup(resources);
    resources.defer((await visitor(file, true)).stop);
    const activity = channel("relay.windows.process-query");
    const startup = channel("relay.windows.reader-startup");
    const times: unknown[] = [];
    const observe = (event: unknown) => { times.push(event); };
    startup.subscribe(observe);
    resources.defer(() => { startup.unsubscribe(observe); });
    const phases: unknown[] = [];
    const record = (event: unknown) => { phases.push(event); };
    activity.subscribe(record);
    resources.defer(() => { activity.unsubscribe(record); });
    const result = await withWindowsQueryHost(async () => windowsCommandState(profileRoot, "synthetic"));
    assert.deepEqual(phases, ["compiled", "query"]);
    assert.equal(times.length, 1);
    assert.match(String(times[0]), /^\d+,\d+,\d+,\d+$/u);
    assert.equal(result, "command");
  });

  it("finds a new command between two requests to the same Windows query host", async () => {
    await using resources = new AsyncDisposableStack();
    const { run, file } = await setup(resources);
    const probe = vi.fn(async () => {
      const child = await visitor(file, true);
      resources.defer(child.stop);
    });
    using reader = watchQueryPhase();
    await assert.rejects(withWindowsQueryHost(() => run(probe)), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "windows-root-command", `${reader.current()} ${custodyFailureStage(error) ?? "unknown"} probes=${probe.mock.calls.length}`);
      return true;
    });
    assert.equal(probe.mock.calls.length, 1);
  });

  it("requires fresh native closure under the same maintenance lease for each proof", async () => {
    await using resources = new AsyncDisposableStack();
    const { run, file, profileRoot, profileDirectory, roots, fixture } = await setup(resources);
    const before = roots.inventory();
    const probe = vi.fn(async (root: string, directory: string) => {
      assert.equal(root, profileRoot);
      assert.equal(directory, profileDirectory);
      assert.throws(() => fixture.lifetime.assertRuntimeAvailable(), { reason: "offline-maintenance-busy" });
      await proveBrowserExit(resources, file, root, directory);
    });
    await run(probe);
    await run(probe);
    assert.equal(probe.mock.calls.length, 2);
    assert.deepEqual(roots.inventory(), { ...before, revision: before.revision + 6, nextGeneration: before.nextGeneration + 2 });
    fixture.lifetime.assertRuntimeAvailable();
  });

  it.each(["command", "reader"])("refuses a live %s before probing a closed browser", async mode => {
    await using resources = new AsyncDisposableStack();
    const { run, file } = await setup(resources);
    const child = await visitor(file, mode === "command");
    resources.defer(child.stop);
    const probe = vi.fn(async () => undefined);
    await assert.rejects(run(probe), { message: mode === "command" ? "windows-root-command" : "windows-root-busy" });
    assert.equal(probe.mock.calls.length, 0);
  });

  it("refuses a view left mapped after both handles close during the browser probe", async () => {
    await using resources = new AsyncDisposableStack();
    const { run, file } = await setup(resources);
    const probe = vi.fn(async () => {
      resources.defer(holdMappedView(loadNative().kernel, file));
    });
    await assert.rejects(run(probe), { message: "windows-root-busy" });
    assert.equal(probe.mock.calls.length, 1);
  });

  it("refuses a browser without a recorded end", async () => {
    await using resources = new AsyncDisposableStack();
    const { run, launch } = await setup(resources, false);
    const probe = vi.fn(async () => undefined);
    try {
      await assert.rejects(run(probe), /windows-profile-browser-unproved/u);
      assert.equal(probe.mock.calls.length, 0);
    } finally {
      launch.closing();
      launch.closed();
    }
  });

  it("refuses a still-closing browser and leaves its probing record intact", async () => {
    await using resources = new AsyncDisposableStack();
    const { run, roots } = await setup(resources);
    const failure = new BrowserProfileStillClosingError(new Error("synthetic busy browser"));
    await assert.rejects(run(async () => { throw failure; }), error => error === failure);
    assert.equal(roots.inventory().roots[0]?.native?.phase, "probing");
    await assert.rejects(run(async () => undefined), /windows-profile-browser-unproved/u);
  });

  it("refuses a registry revision added during an otherwise successful probe", async () => {
    await using resources = new AsyncDisposableStack();
    const { run, fixture } = await setup(resources);
    const registry = join(fixture.machine.stateRoot, "machine", "browser-roots.json");
    await assert.rejects(run(async () => {
      const current = BrowserRootsSchema.parse(JSON.parse(readFileSync(registry, "utf8")));
      writeFileSync(registry, JSON.stringify({ ...current, revision: current.revision + 1 }));
    }), /windows-profile-census-changed/u);
  });

  it.each(["same user", "unknown", "system", "system reader"])("checks an unreadable command during the probe for %s", async owner => {
    await using resources = new AsyncDisposableStack();
    const { run, file } = await setup(resources);
    const statuses: (number | null)[] = [];
    const probe = vi.fn(async () => {
      const child = await visitor(file, owner !== "system reader");
      resources.defer(child.stop);
      assert.ok(child.child.pid);
      maskCommand(resources, child.child.pid, owner, statuses);
    });
    if (owner === "system") await run(probe);
    else await assert.rejects(run(probe), { message: owner === "system reader" ? "windows-root-busy" : "windows-root-unproved" });
    const expected = owner === "same user" ? 33 : owner === "unknown" ? 21 : 0;
    assert.ok(statuses.length > 0);
    assert.deepEqual(statuses, statuses.map(() => expected));
    assert.equal(probe.mock.calls.length, 1);
  });

  it.each(["replacement", "addition", "late command"])("invalidates closure after %s during the probe", async scenario => {
    await using resources = new AsyncDisposableStack();
    const { run, file, fixture } = await setup(resources);
    const probe = vi.fn(async () => {
      if (scenario === "replacement") {
        renameSync(file, join(fixture.workspace, "previous"));
        writeFileSync(file, "synthetic");
      }
      if (scenario === "addition") writeFileSync(file + ".new", "synthetic");
      if (scenario === "late command") resources.defer((await visitor(file, true)).stop);
    });
    const message = scenario === "late command" ? "windows-root-command" : "windows-root-changed";
    await assert.rejects(run(probe), { message });
    assert.equal(probe.mock.calls.length, 1);
  });
});
