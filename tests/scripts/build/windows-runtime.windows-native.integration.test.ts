import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { verifyWindowsRuntime, windowsRuntimeDigest } from "../../../scripts/build/windows-integrity.js";
import { verifyWindowsBrowser } from "../../../scripts/build/windows-browser.js";
import { patchWindowsDashboard } from "../../../scripts/build/windows-runtime.js";
import { fileHash } from "../../../scripts/build/windows-modules.js";
import { filesUnder } from "../../../src/backend/runtime/source-digest.js";
import { composeSelectedProfileStorage } from "../../../src/backend/app/composition/profile-runtime.js";
import * as runtimePaths from "../../../src/backend/app/config/runtime-paths.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { computeBuildId, PARENT_BUILD_ID_ENV } from "../../../src/backend/runtime/build-id.js";
import { createWorkerLogReceiver } from "../../../src/backend/runtime/workers/worker-ipc-router.js";
import { WorkerChildMessageSchema, WorkerLogMessageSchema } from "../../../src/backend/runtime/workers/worker-messages.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { readPendingShutdownBackup } from "../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { queryOutcomes } from "../../../src/backend/storage/maintenance/process-closure.js";
import { LinkedCustodyFileError } from "../../../src/backend/storage/maintenance/windows-root-custody.js";
import { backupRefusalMessage } from "../../../src/backend/storage/maintenance/windows-backup-custody.js";
import { startLogWriter } from "../../../src/backend/storage/events/log-writer.js";
import { HOST_PRIMARY_DISPLAY_ENV } from "../../../src/models/config/host-display.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { admitFixtureSlot } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { FakeKeyringEntry } from "../../support/helpers/credential-keychain-fake.js";
import { captureWindowsTree, ipcFailure, queryPhases, runWindowsIpc, type WindowsRun } from "../../support/helpers/windows-runtime-job.js";
import { createWindowsPrivateFixture } from "../../support/helpers/windows-private-path-fixture.js";

it.each([
  ["src/backend/transports/http/static-bundle.ts", "the built dashboard is not at"],
  ["src/backend/transports/http/static-bundle.ts", "has no index.html"],
  ["scripts/dev/relay-backend.ts", "The dashboard bundle is missing or stale."],
])("refuses Windows repair text drift in %s at %s", (path, phrase) => {
  const source = readFileSync(path, "utf8");
  const url = "/" + path;
  const message = "Repair the Relay installation to restore the dashboard.";
  expect(patchWindowsDashboard(url, source).split(message)).toHaveLength(path.startsWith("src/") ? 3 : 2);
  const line = source.split("\n").find(value => value.includes(phrase));
  if (!line) throw new Error("missing original dashboard instruction");
  const drift = line.replace("npm run web:build", "another command");
  expect(() => patchWindowsDashboard(url, source.replace(line, drift))).toThrow("windows-repair-message-layout-changed");
  expect(() => patchWindowsDashboard(url, source + line)).toThrow("windows-repair-message-layout-changed");
});

it("attributes only fixed custody stages to the matching packaged refusal", () => {
  const events: unknown[] = [];
  const diagnostics = channel("relay.windows.backup-refusal");
  const record = (stage: unknown) => { events.push(stage); };
  diagnostics.subscribe(record);
  try {
    const error = new LinkedCustodyFileError("private text");
    const message = "[dashboard] " + backupRefusalMessage(new Error("outer", { cause: error }));
    expect(events).toEqual(["inventory"]);
    expect(message).toBe("[dashboard] Backup not made. Windows could not confirm that the files were closed.");
    for (const stage of ["inventory", "process-query", "process-query 50", "process-query timeout", "protected-set-drift", "restart-manager"]) {
      expect(backupWarning("custody:" + stage + "\r\n" + message)).toEqual({ reason: "windows-root-unproved " + stage, message });
    }
    for (const line of ["custody:process-query 39", "custody:process-query 50 private", "custody:process-query private",
      "custody:inventory private text", "custody:private text", "custody:inventory\nother"]) {
      expect(backupWarning(line + "\n" + message)).toEqual({ reason: "windows-root-unproved", message });
    }
    const pending = "[dashboard] " + backupRefusalMessage(new Error("windows-backup-pending", { cause: error }));
    expect(pending).toBe("[dashboard] Backup could not be confirmed. Relay will try again.");
    expect(backupWarning("custody:process-query 53\n" + pending)).toEqual({ reason: "windows-backup-pending process-query 53", message: pending });
    expect(backupWarning("custody:process-query 539\n" + pending)).toEqual({ reason: "windows-backup-pending", message: pending });
    const protectedProcess = "[dashboard] " + backupRefusalMessage(new Error("windows-root-protected-process"));
    expect(protectedProcess).toBe("[dashboard] Backup not made. Windows could not inspect a protected process for mapped files.");
    expect(backupWarning(protectedProcess)).toEqual({ reason: "windows-root-protected-process", message: protectedProcess });
    const busy = "[dashboard] " + backupRefusalMessage(new Error("windows-root-busy", { cause: error }));
    expect(backupWarning("custody:process-query 53\n" + busy)).toEqual({ reason: "busy-or-command", message: busy });
    expect(events).toEqual(["inventory"]);
  } finally {
    diagnostics.unsubscribe(record);
  }
});

it("reports the packaged worker step and code without its private diagnostics", () => {
  const warning = "[dashboard] Backup not made. Windows could not confirm that the files were closed.";
  expect(backupWarning("private text\r\n" + warning + "\r\n")).toEqual({ reason: "windows-root-unproved", message: warning });
  expect(backupWarning(warning + " private text")).toBeUndefined();
  expect(backupWarning("[dashboard] Backup not made. Windows private text")).toBeUndefined();
  for (const [alias, reason] of [
    ["windows-root-command", "busy-or-command"],
    ["windows-root-busy", "busy-or-command"],
    ["authority-readonly-source-changed", "source-or-root-changed"],
    ["windows-root-changed", "source-or-root-changed"],
  ] as const) {
    const message = "[dashboard] " + backupRefusalMessage(new Error(alias));
    expect(backupWarning("private text\n" + message)).toEqual({ reason, message });
  }
  const stderr = [
    "private text",
    "worker-step:openWorker:124:8",
    "worker-origin:17:3",
    JSON.stringify({ code: "WORKER_EXIT_FAILED", causes: [{ name: "Error", code: "INTERNAL_FAILURE" }] }),
  ].join("\n");
  expect(ipcFailure(stderr, "before-ready")).toBe("before-ready openWorker:124:8 WORKER_EXIT_FAILED INTERNAL_FAILURE Error origin 17:3");
  expect(ipcFailure("worker-refusal:worker-slot-unavailable\n" + stderr, "before-ready"))
    .toBe("before-ready openWorker:124:8 WORKER_EXIT_FAILED INTERNAL_FAILURE Error worker-slot-unavailable origin 17:3");
  const missing = JSON.stringify({ code: "WORKER_EXIT_FAILED", causes: [{ name: "Error", code: "ERR_MODULE_NOT_FOUND" }] });
  expect(ipcFailure("worker-step:runCli:22:6\nworker-package:@napi-rs/keyring\n" + missing, "before-ready"))
    .toBe("before-ready runCli:22:6 WORKER_EXIT_FAILED ERR_MODULE_NOT_FOUND Error @napi-rs/keyring");
  expect(ipcFailure("worker-package:C:\\private\\file\n" + missing, "before-ready"))
    .toBe("before-ready WORKER_EXIT_FAILED ERR_MODULE_NOT_FOUND Error");
  expect(ipcFailure("worker-step:private:12:34\n/private/folder", "after-ready")).toBe("after-ready IPC_EXIT");
});

it("counts packaged warning receipts across the stop request without exposing child output", () => {
  const replay = "[dashboard] finishing the last quit-time backup.";
  const warning = "[dashboard] Backup not made. Windows could not confirm that the files were closed.";
  const pending = "[dashboard] Backup could not be confirmed. Relay will try again.";
  const before = replay + "\r\n" + pending + "\ncustody:process-query timeout\r\n" + warning.slice(0, 12);
  const after = warning.slice(12) + "\r\nprivate text\n" + pending;
  expect(backupReceipt(before + after, before.length))
    .toBe("windows-root-unproved process-query timeout startup-replay=present warnings=3 before-ready=1 across-stop=1 after-stop=1");
  const noise = replay + " private text\n" + warning + " private text\n";
  expect(backupReceipt(noise + "custody:process-query timeout\r\n" + warning + "\r\n", noise.length))
    .toBe("windows-root-unproved process-query timeout startup-replay=absent warnings=1 before-ready=0 across-stop=0 after-stop=1");
  expect(backupReceipt(noise + "custody:process-query timeout private text\n" + warning, noise.length))
    .toBe("windows-root-unproved startup-replay=absent warnings=1 before-ready=0 across-stop=0 after-stop=1");
  expect(backupReceipt(replay + "\r\n" + warning, 10))
    .toBe("windows-root-unproved startup-replay=present warnings=1 before-ready=0 across-stop=0 after-stop=1");
  expect(backupReceipt(noise, 0)).toBeUndefined();
  expect(readerPhase("reader:compiled\r\nreader:query\nreader:protected-process\nreader:private")).toBe("protected-process");
  expect(readerPhase("reader:query-timeout private")).toBe("unobserved");
  expect(readerPhase("startup:2,10,11,90\nstartup:5,20,21,-\r\nreader:compile-timeout\nstartup:private"))
    .toBe("compile-timeout starts=2 workerMs=5 powershellMs=20 compileStartMs=21 compileEndMs=-");
  expect(readerPhase("startup:1,2,3,4 private\nreader:compiled")).toBe("compiled");
});

const custodyStages = ["inventory", "process-query", "protected-set-drift", "restart-manager", ...queryOutcomes.map(value => "process-query " + value)];
const backupWarnings = ["windows-root-protected-process", "windows-root-unproved", "windows-root-busy", "windows-root-changed", "authority-readonly-source-journal-unsettled",
  "windows-backup-stage-changed", "windows-backup-pending", "windows-backup-published", "unclassified"]
  .map(code => ({ code, message: "[dashboard] " + backupRefusalMessage(new Error(code)) }));

function backupWarning(stderr: string) {
  const lines = stderr.split(/\r?\n/u);
  for (const { code, message } of backupWarnings) {
    const index = lines.indexOf(message);
    if (index < 0) continue;
    const stage = custodyStages.find(value => lines[index - 1] === "custody:" + value);
    if (stage && (code === "windows-root-unproved" || (code === "windows-backup-pending" && stage.startsWith("process-query ")))) {
      return { reason: code + " " + stage, message };
    }
    const reason = code === "windows-root-busy" ? "busy-or-command"
      : code === "windows-root-changed" ? "source-or-root-changed" : code;
    return { reason, message };
  }
  return undefined;
}

function readerPhase(stderr: string) {
  const starts = [...stderr.matchAll(/^startup:(\d{1,6}|-),(\d{1,6}|-),(\d{1,6}|-),(\d{1,6}|-)$/gmu)];
  const last = starts.at(-1);
  const phase = stderr.split(/\r?\n/u).filter(line => line.startsWith("reader:")).map(line => line.slice(7))
    .findLast(value => queryPhases.includes(value)) ?? "unobserved";
  return last ? `${phase} starts=${starts.length} workerMs=${last[1]} powershellMs=${last[2]} compileStartMs=${last[3]} compileEndMs=${last[4]}` : phase;
}

function backupReceipt(stderr: string, stopOffset: number) {
  const warning = backupWarning(stderr);
  if (!warning) return undefined;
  const lines = stderr.split(/\r?\n/u);
  const replay = lines.includes("[dashboard] finishing the last quit-time backup.") ? "present" : "absent";
  const prefix = stderr.slice(0, stopOffset);
  const boundary = prefix.split("\n").length - 1;
  let before = 0;
  let across = 0;
  let after = 0;
  for (const [index, line] of lines.entries()) {
    if (!backupWarnings.some(entry => entry.message === line)) continue;
    if (index < boundary || stopOffset === stderr.length) before++;
    else if (index === boundary && stopOffset > 0 && !prefix.endsWith("\n")) across++;
    else after++;
  }
  return `${warning.reason} startup-replay=${replay} warnings=${before + across + after} before-ready=${before} across-stop=${across} after-stop=${after}`;
}

type Profile = Awaited<ReturnType<typeof createBoundProfileFixture>>;

async function allocateWorker(profile: Profile, folder: string) {
  const duoExtensionDir = join(folder, "..", "..", "..", "fast-duo");
  const defaults = runtimePaths.defaultRuntimePaths;
  using paths = vi.spyOn(runtimePaths, "defaultRuntimePaths");
  paths.mockImplementation(pair => ({ ...defaults(pair), duoExtensionDir }));
  const storage = composeSelectedProfileStorage({
    machineAdmission: profile.machine, admission: profile.admission, clock: systemClock,
    credentials: boundProfileCredentials(profile.admission), hostFacts: { primaryDisplay: null },
  });
  try {
    return storage.database.withAuthorityTransaction(repositories => {
      const active = repositories.runtimeConfig.get();
      if (!active) throw new Error("synthetic worker config missing");
      expect(repositories.configSnapshots.get(active.configSnapshotId)?.config.paths.duoExtensionDir).toBe(duoExtensionDir);
      return admitFixtureSlot(repositories, "person-lookup", 1, systemClock.now().toISOString());
    });
  } finally {
    await storage.account.close();
    storage.database.close();
  }
}

async function runWorker(profile: Profile, folder: string, preload: string[], options: WindowsRun) {
  const slot = await allocateWorker(profile, folder);
  const { activeProfileId, sessionGeneration } = profile.machine.readProfileRegistry();
  if (!activeProfileId) throw new Error("synthetic profile inactive");
  const args = [...preload, join(folder, "secure-env-bootstrap.js"), "cli", "worker", slot.workflow, "--pool-index", String(slot.poolIndex),
    "--worker-id", slot.workerId, "--ordinal", String(slot.ordinal), "--launch-command-id", randomUUID(),
    "--profile-id", activeProfileId, "--session-generation", String(sessionGeneration)];
  let fault: Error | undefined;
  const logs = startLogWriter({ statePath: profile.path, root: profile.stateRoot, onFault: error => { fault ??= error; } });
  try {
    await logs.ready;
    let ready = false;
    const stdout = await runWindowsIpc(args, options, async (child, fail) => {
      const receiver = createWorkerLogReceiver(logs, reply => { child.send(reply); }, fail);
      child.on("message", (message: unknown) => {
        try {
          if (WorkerLogMessageSchema.safeParse(message).success) return receiver.receive(message);
          const report = WorkerChildMessageSchema.parse(message);
          if (report.kind === "worker-activity") return;
          expect(report).toMatchObject({ kind: "worker-ready", workerId: slot.workerId, pid: child.pid, profileId: activeProfileId, sessionGeneration });
          expect(ready).toBe(false);
          ready = true;
          child.send({ kind: "worker-log-enabled" });
          child.send({ kind: "worker-stop", mode: "after-run", reason: "shutdown" });
        } catch (error) { fail(error); }
      });
      await profile.lifetime.share(child);
    });
    expect(ready).toBe(true);
    const report = z.strictObject({
      workerId: z.string(), workflowId: z.string(), stopped: z.string(), closure: z.string(), outcomes: z.tuple([]),
    }).parse(JSON.parse(stdout));
    expect(report).toEqual({
      workerId: slot.workerId, workflowId: slot.workflow, stopped: "stop-directive", closure: "proved", outcomes: [],
    });
  } finally {
    await logs.close();
  }
  if (fault) throw fault;
}

async function runSession(runtime: string, folder: string, options: WindowsRun) {
  const workspace = join(options.cwd, "Relay");
  mkdirSync(workspace);
  const fake = pathToFileURL(join(folder, "app", "fake-keyring.js")).href;
  const hook = `import { registerHooks } from "node:module";
    import { subscribe } from "node:diagnostics_channel";
    subscribe("relay.windows.reader-startup", times => {
      if (/^(?:[0-9]{1,6}|-)(?:,(?:[0-9]{1,6}|-)){3}$/u.test(times)) process.stderr.write("startup:" + times + "\\n");
    });
    subscribe("relay.windows.process-query", event => {
      if (${JSON.stringify(queryPhases)}.includes(event)) process.stderr.write("reader:" + event + "\\n");
    });
    subscribe("relay.windows.backup-refusal", stage => {
      if (${JSON.stringify(custodyStages)}.includes(stage)) process.stderr.write("custody:" + stage + "\\n");
    });
    registerHooks({resolve(name, context, next) {
      if (name === "@napi-rs/keyring") return { url: ${JSON.stringify(fake)}, shortCircuit: true };
      return next(name, context);
    }});`;
  const gate = join(folder, "windows-worker-job.js");
  const preload = ["--import=" + pathToFileURL(gate).href, "--no-global-search-paths", "--import=data:text/javascript," + encodeURIComponent(hook)];
  const marker = join(options.cwd, "browser-started");
  await runWindowsIpc([gate, options.executable, "-e", 'require("node:fs").writeFileSync(process.argv[1], "ready")', marker], options);
  expect(readFileSync(marker, "utf8")).toBe("ready");
  const lock = await RuntimeLifetimeLock.acquire(rebuildRuntimeIsolation.lockPort);
  let backupDirectory: string;
  const env: NodeJS.ProcessEnv = { ...options.env, [HOST_PRIMARY_DISPLAY_ENV]: "none" };
  try {
    const profile = await createBoundProfileFixture({ workspace, lifetime: lock, sharedMachine: true, windowsSeed: true });
    try {
      const registry = profile.machine.readProfileRegistry();
      expect(registry.profiles.find(row => row.profileId === registry.activeProfileId)).toMatchObject({
        lifecycle: "ready", credentialState: "saved", duoState: "ready",
      });
      backupDirectory = join(profile.stateRoot, "backups", "authority");
      expect(existsSync(backupDirectory)).toBe(false);
      env.RELAY_TEST_KEYCHAIN = JSON.stringify(FakeKeyringEntry.snapshot());
      const build = computeBuildId(runtime, process.version, true, folder);
      await runWorker(profile, folder, preload, { ...options, env: { ...env, [PARENT_BUILD_ID_ENV]: build } });
    } finally {
      await profile.closeController();
    }
  } finally {
    await lock.close();
  }
  const messages: unknown[] = [];
  let stderr = "";
  let stopOffset = 0;
  let requestedStop = false;
  await runWindowsIpc([...preload, join(folder, "relay-backend.js")], { ...options, env: { ...env, WINDIR: env.SystemRoot } }, child => {
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    child.on("message", (message: unknown) => {
      messages.push(message);
      if (messages.length === 1 && typeof message === "object" && message !== null && "type" in message
        && message.type === "hrauto-dashboard-ready") {
        requestedStop = true;
        stopOffset = stderr.length;
        child.send({ type: "relay-dashboard-stop" });
      }
    });
  }).catch((cause: unknown) => {
    const phase = requestedStop ? "after-stop-request" : "before-ready";
    const output = requestedStop ? stderr.slice(stopOffset) : stderr;
    throw new Error(`Packaged dashboard failed ${phase} reader=${readerPhase(output)}`, { cause });
  });
  expect(messages).toEqual([{ type: "hrauto-dashboard-ready" }, { type: "relay-dashboard-stopped", state: "clean" }]);
  const receipt = backupReceipt(stderr, stopOffset);
  expect(receipt, receipt && receipt + " reader=" + readerPhase(stderr.slice(stopOffset))).toBeUndefined();
  expect(readPendingShutdownBackup(workspace)?.size, "Packaged shutdown left a pending backup").toBeUndefined();
  expect(existsSync(backupDirectory), "Packaged dashboard skipped the profile backup").toBe(true);
  expect(readdirSync(backupDirectory).filter(name => name.endsWith(".shutdown.sqlite.manifest.json"))).toHaveLength(1);
  const reacquired = await RuntimeLifetimeLock.acquire(rebuildRuntimeIsolation.lockPort);
  await reacquired.close();
}

async function expectRefusal(child: Promise<unknown>, reason: RegExp) {
  try {
    await child;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && "stderr" in error)) throw error;
    const failure = z.strictObject({ code: z.literal(1), stderr: z.string() }).parse({ code: error.code, stderr: error.stderr });
    expect(failure.stderr).toMatch(reason);
    return;
  }
  throw new Error("Expected the Windows runtime to refuse startup");
}

function reportSize(folder: string, label: string) {
  const files: string[] = [];
  filesUnder(folder, files);
  const bytes = files.reduce((sum, file) => sum + statSync(file).size, 0);
  process.stdout.write(`${label}: ${files.length} files, ${bytes} bytes\n`);
}

it.skipIf(process.platform !== "win32")("runs the packaged Windows observers offline and refuses changed files before opening SQLite", { timeout: 240_000 }, async () => {
  const fixture = createWindowsPrivateFixture();
  const deadline = AbortSignal.timeout(230_000);
  const custody = { uncertain: false };
  try {
    expect(fixture.root).toBe(realpathSync.native(fixture.root));
    const resources = join(fixture.root, "Relay 東京");
    await captureWindowsTree(["--import", "tsx", "tests/electron/bundle/windows-runtime-prepare.ts", resources], {
      executable: process.execPath, cwd: process.cwd(), env: { ...process.env, npm_config_offline: "true" },
      timeoutMs: 230_000, deadline, custody,
    });
    reportSize(resources, "Windows resources");
    reportSize(join(resources, "relay", "node_modules"), "Runtime packages");
    reportSize(join(resources, "relay", "src"), "Dashboard identity sources");
    const native = "src/backend/app/host/native-koffi.ts";
    const policyInputs = z.strictObject({ version: z.literal(1), artifact: z.string(), inputs: z.array(z.strictObject({ path: z.string(), digest: z.string() })) })
      .parse(JSON.parse(readFileSync(join(resources, "relay", "dist", "windows-observer-policy.cjs.json"), "utf8")));
    expect(policyInputs.inputs).toContainEqual({ path: native, digest: fileHash(join(resources, "relay", native)) });
    const generation = readFileSync(join(resources, "relay", "dist", "backend", "current"), "utf8");
    const cwd = join(resources, "relay");
    const entry = join(cwd, "dist", "backend", generation, "observer-probe.js");
    const options = {
      executable: join(resources, "node", "node.exe"), cwd, timeoutMs: 60_000, deadline, custody,
      env: { PATH: "", SystemRoot: "C:\\Windows", TEMP: fixture.root, TMP: fixture.root, LOCALAPPDATA: fixture.root, USERPROFILE: fixture.root },
    };
    const run = (name: string) => captureWindowsTree(["--no-global-search-paths", entry, join(fixture.root, name)], options);
    expect(existsSync(join(cwd, "node_modules", ".cache"))).toBe(false);
    expect(existsSync(join(cwd, "node_modules", "@heroui", "react"))).toBe(false);
    const backend = join(cwd, "dist", "backend", generation, "relay-backend.js");
    await expect(captureWindowsTree(["--no-global-search-paths", "--no-warnings", backend], options)).rejects.toMatchObject({ code: 1, stderr: "" });
    const digest = { inventory: windowsRuntimeDigest(resources), manifest: fileHash(join(cwd, "dist", "windows-modules.json")) };
    expect(() => verifyWindowsRuntime(resources, digest, "0".repeat(64), "3.3.8")).toThrow(/WINDOWS_PRIVATE_PATH_REFUSED/u);
    expect((await run("authority.sqlite")).stdout).toBe("observers verified");
    await runSession(cwd, join(cwd, "dist", "backend", generation), { ...options, cwd: fixture.root });
    expect(windowsRuntimeDigest(resources)).toBe(digest.inventory);
    const chrome = verifyWindowsBrowser(join(cwd, "node_modules", "playwright-core", ".local-browsers"));
    for (const asset of [join(dirname(chrome), "resources.pak"), join(cwd, "fast-duo", "relay-manifest.json")]) {
      const saved = readFileSync(asset);
      try {
        writeFileSync(asset, Buffer.concat([saved, Buffer.from(" ")]));
        await expectRefusal(captureWindowsTree(["--no-global-search-paths", "--no-warnings", backend], options),
          /WINDOWS_PRIVATE_PATH_REFUSED[\s\S]*runtime-inventory-mismatch/u);
      } finally {
        writeFileSync(asset, saved);
      }
    }
    const shell = join(resources, "app", "main.mjs");
    const inventoryOnly = join(cwd, "extra.txt");
    writeFileSync(inventoryOnly, "extra", { flag: "wx" });
    try {
      await expectRefusal(captureWindowsTree(["--no-global-search-paths", shell], options),
        /WINDOWS_PRIVATE_PATH_REFUSED[\s\S]*runtime-inventory-mismatch/u);
    } finally {
      unlinkSync(inventoryOnly);
    }
    const bytes = readFileSync(backend);
    const changed = Buffer.from(bytes);
    changed.writeUInt8(bytes.readUInt8() ^ 1);
    try {
      writeFileSync(backend, changed);
      await expectRefusal(run("unchanged-pointer.sqlite"), /WINDOWS_PRIVATE_PATH_REFUSED[\s\S]*runtime-generation-changed/u);
      expect(existsSync(join(fixture.root, "unchanged-pointer.sqlite"))).toBe(false);
    } finally {
      writeFileSync(backend, bytes);
    }
    const policy = join(cwd, "dist", "windows-observer-policy.cjs");
    const metadata = policy + ".json";
    const original = readFileSync(policy);
    const receipt = readFileSync(metadata);
    const extra = policy + ".extra";
    const refused = async () => {
      await expectRefusal(run("untouched.sqlite"), /WINDOWS_PRIVATE_PATH_REFUSED/u);
      expect(existsSync(join(fixture.root, "untouched.sqlite"))).toBe(false);
    };
    const binding = join(cwd, "node_modules", "@napi-rs", "keyring-win32-x64-msvc");
    const outside = join(fixture.root, "node_modules", "@napi-rs", "keyring-win32-x64-msvc");
    mkdirSync(outside, { recursive: true });
    const marker = join(fixture.root, "outside-loaded");
    writeFileSync(join(outside, "index.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded")`);
    renameSync(binding, binding + ".missing");
    try {
      await refused();
      expect(existsSync(marker)).toBe(false);
    } finally {
      renameSync(binding + ".missing", binding);
    }
    const pako = join(cwd, "node_modules", "pako");
    const ancestor = join(fixture.root, "node_modules", "pako");
    mkdirSync(ancestor);
    writeFileSync(join(ancestor, "index.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded")`);
    renameSync(pako, pako + ".missing");
    try {
      await expectRefusal(captureWindowsTree(["--no-global-search-paths", entry, "nested"], options),
        /WINDOWS_PRIVATE_PATH_REFUSED[\s\S]*runtime-module-mismatch/u);
      expect(existsSync(marker)).toBe(false);
    } finally {
      renameSync(pako + ".missing", pako);
    }
    const loader = join(cwd, "node_modules", "koffi", "index.cjs");
    const saved = readFileSync(loader);
    const observer = readFileSync(join(fixture.root, "authority.sqlite.observer"), "utf8");
    try {
      writeFileSync(loader, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded")\n${saved.toString("utf8")}`);
      await expect(captureWindowsTree(["--input-type=commonjs", "-e", observer], options)).rejects.toMatchObject({
        code: 1, stdout: JSON.stringify({ state: "refused", message: "WINDOWS_PRIVATE_PATH_REFUSED" }),
      });
      expect(existsSync(marker)).toBe(false);
    } finally {
      writeFileSync(loader, saved);
    }
    unlinkSync(policy);
    await refused();
    writeFileSync(policy, Buffer.concat([original, Buffer.from("\r\n")]));
    await refused();
    writeFileSync(policy, receipt);
    writeFileSync(metadata, original);
    await refused();
    writeFileSync(policy, original);
    writeFileSync(metadata, receipt);
    writeFileSync(extra, original);
    await refused();
    unlinkSync(extra);
    writeFileSync(join(cwd, "node_modules", "@koromix", "koffi-win32-x64", "index.js"), "");
    await refused();
  } finally {
    if (!custody.uncertain) fixture.close();
  }
});
