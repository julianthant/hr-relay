import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, vi } from "vitest";
import { z } from "zod";
import { openRelayWindow, startRelay, stopRelay } from "../../../scripts/dev/relay.js";
import { windowsSystemRoot } from "../../../src/models/config/secrets.js";
import { observePid } from "../../../src/backend/storage/admission/process-identity.js";
import { createPrivateDirectory } from "../../../src/backend/storage/private-path.js";
import { testProcessImport } from "../../support/compiled-process.js";
import { scaledMs } from "../../support/time-scale.js";

function systemPath(name: string): string {
  const root = windowsSystemRoot(); assert.ok(root); return join(root, "System32", name);
}

const edgeCleanupScript = `
$ErrorActionPreference='Stop'
$request=[Console]::In.ReadToEnd() | ConvertFrom-Json
$argument='--user-data-dir='+$request.profile
Add-Type -Namespace Relay -Name CommandLine -MemberDefinition '[DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr CommandLineToArgvW(string line, out int count);'
function Get-Arguments($line) {
  $count=0
  $pointer=[Relay.CommandLine]::CommandLineToArgvW($line,[ref]$count)
  if($pointer -eq [IntPtr]::Zero){throw 'owned-edge-cleanup-failed: unreadable Edge command line'}
  for($index=0; $index -lt $count; $index++){
    [Runtime.InteropServices.Marshal]::PtrToStringUni([Runtime.InteropServices.Marshal]::ReadIntPtr($pointer,$index*[IntPtr]::Size))
  }
}
function Test-Profile($process) {
  $process.Name -eq 'msedge.exe' -and $null -ne $process.CommandLine -and @(Get-Arguments $process.CommandLine) -ccontains $argument
}
function Get-Identity($process) {
  if($null -eq $process.CreationDate){throw 'owned-edge-cleanup-failed: unknown creation date for '+$process.ProcessId}
  [string]$process.ProcessId+'@'+$process.CreationDate.Ticks
}
$before=@(Get-CimInstance Win32_Process)
$owned=@($before | Where-Object {Test-Profile $_})
$browsers=@($owned | Where-Object {@(Get-Arguments $_.CommandLine | Where-Object {$_.StartsWith('--app=')}).Count -gt 0})
for($index=0; $index -lt $owned.Count; $index++){
  $parent=$owned[$index]
  $known=@($owned | ForEach-Object {$_.ProcessId})
  $owned+=@($before | Where-Object {$_.ParentProcessId -eq $parent.ProcessId -and $known -notcontains $_.ProcessId -and ($null -eq $_.CreationDate -or $_.CreationDate -ge $parent.CreationDate)})
}
$ids=@($owned | ForEach-Object {$_.ProcessId})
$identities=@($owned | ForEach-Object {Get-Identity $_})
$results=@()
foreach($browser in $browsers){
  $current=Get-CimInstance Win32_Process -Filter ('ProcessId='+$browser.ProcessId)
  if($null -eq $current -or (Get-Identity $current) -ne (Get-Identity $browser)){continue}
  & $request.taskkill /PID $browser.ProcessId /T /F
  $results+='taskkill '+$browser.ProcessId+' exit '+$LASTEXITCODE
}
$results
$clock=[Diagnostics.Stopwatch]::StartNew()
while($true){
  $now=@(Get-CimInstance Win32_Process)
  $unknown=@($now | Where-Object {$_.Name -eq 'msedge.exe' -and $null -eq $_.CommandLine} | ForEach-Object {$_.ProcessId})
  $survivors=@($now | Where-Object {
    ($ids -contains $_.ProcessId -and $identities -contains (Get-Identity $_)) -or
    (Test-Profile $_)
  } | ForEach-Object {$_.ProcessId})
  if($survivors.Count+$unknown.Count -eq 0){exit 0}
  if($clock.ElapsedMilliseconds -ge $request.limitMs){break}
  Start-Sleep -Milliseconds 100
}
[Console]::Error.WriteLine('owned-edge-cleanup-failed: survivors '+($survivors -join ',')+'; unknown '+($unknown -join ',')+'; '+($results -join ', '))
exit 1
`;

async function cleanUpOwnedEdge(request: { readonly profile: string; readonly taskkill: string; readonly limitMs: number }) {
  const child = spawn(systemPath("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", edgeCleanupScript],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += String(chunk); });
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  child.stdin.end(JSON.stringify(request));
  return { status: await closed, stdout, stderr };
}

type StartStandIn = (profileArgument: string, appArgument?: string) => Promise<{ browser: number; child: number }>;

async function withEdgeStandIns(run: (root: string, start: StartStandIn) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "relay-edge-stand-in-"));
  const executable = join(root, "msedge.exe"), script = join(root, "stand-in.cjs"), release = join(root, "release");
  copyFileSync(process.execPath, executable);
  writeFileSync(script, [
    'const { spawn } = require("node:child_process");',
    'if (process.argv[2] !== "child") {',
    '  const child = spawn(process.execPath, [__filename, "child"], { detached: true, windowsHide: true, stdio: "ignore" });',
    '  child.once("spawn", () => { process.stdout.write(String(child.pid)); });',
    "}",
    `setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(release)})) process.exit(); }, 50);`,
    ""].join("\n"));
  const started: number[] = [];
  const start: StartStandIn = async (profileArgument, appArgument = "--app=http://127.0.0.1/") => {
    const standIn = spawn(executable, [`"${script}"`, profileArgument, appArgument], {
      argv0: `"${executable}"`, windowsVerbatimArguments: true,
      env: { ...process.env, NODE_OPTIONS: "" }, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    const child = z.coerce.number().int().positive().parse(String((await once(standIn.stdout, "data"))[0]));
    const browser = z.number().int().positive().parse(standIn.pid);
    started.push(browser, child);
    return { browser, child };
  };
  try { await run(root, start); }
  finally {
    writeFileSync(release, "release");
    await vi.waitFor(() => { for (const pid of started) assert.equal(observePid(pid).state, "gone"); }, { timeout: scaledMs(5000) });
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

describe.skipIf(process.platform !== "win32")("Windows launcher surface", () => {
  it("survives closing the launcher console and finishes a held write in its detached backend", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-console-"));
    const parent = spawn(systemPath("conhost.exe"), ["--headless", "--", process.execPath, "--import", testProcessImport(),
      fileURLToPath(new URL("../../support/processes/relay-launcher-parent.ts", import.meta.url)), root, testProcessImport()],
    { detached: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    parent.stdout.resume(); parent.stderr.resume();
    let backendPid: number | undefined;
    try {
      await vi.waitFor(() => { assert.ok(existsSync(join(root, "ready"))); }, { timeout: scaledMs(5000) });
      const owner = z.strictObject({ pid: z.number().int().positive(), consolePid: z.number().int().positive() })
        .parse(JSON.parse(readFileSync(join(root, "console.json"), "utf8")));
      const backend = z.strictObject({ pid: z.number().int().positive(), consoleProcesses: z.array(z.number().int().positive()) })
        .parse(JSON.parse(readFileSync(join(root, "child.json"), "utf8")));
      backendPid = backend.pid;
      assert.equal(owner.consolePid, parent.pid);
      parent.stdin.end();
      await vi.waitFor(() => { assert.equal(observePid(owner.pid).state, "gone"); }, { timeout: scaledMs(5000) });
      assert.equal(backend.consoleProcesses.includes(owner.pid), false, "the backend must not share the launcher's console");
      await vi.waitFor(() => { assert.ok(existsSync(join(root, "draining"))); }, { timeout: scaledMs(5000) });
      assert.equal(observePid(backendPid).state, "alive");
      assert.equal(existsSync(join(root, "committed")), false);
      writeFileSync(join(root, "release"), "release");
      await vi.waitFor(() => { assert.equal(readFileSync(join(root, "committed"), "utf8"), "drained and synced"); }, { timeout: scaledMs(5000) });
      await vi.waitFor(() => { assert.equal(observePid(backendPid!).state, "gone"); }, { timeout: scaledMs(5000) });
    } finally {
      writeFileSync(join(root, "release"), "release");
      if (!parent.stdin.writableEnded) parent.stdin.end();
      if (parent.exitCode === null && parent.signalCode === null) parent.kill();
      if (backendPid !== undefined) await vi.waitFor(() => { assert.equal(observePid(backendPid!).state, "gone"); }, { timeout: scaledMs(5000) });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains a missing-Node error until the command receives input, then returns nonzero", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-cmd-"));
    const command = fileURLToPath(new URL("../../../relay.cmd", import.meta.url));
    const child = spawn(systemPath("cmd.exe"), ["/d", "/c", command], {
      env: { ...process.env, RELAY_NODE: join(root, "missing-node.exe") }, stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { output += String(chunk); });
    const closed = new Promise<number | null>(resolve => { child.once("close", code => { resolve(code); }); });
    try {
      await vi.waitFor(() => { assert.match(output, /Set RELAY_NODE to the full path/u); }, { timeout: scaledMs(5000) });
      assert.equal(child.exitCode, null);
      child.stdin.end("\r\n");
      assert.equal(await closed, 1);
      assert.equal(output.includes(" at "), false);
    } finally { if (!child.stdin.writableEnded) child.stdin.end("\r\n"); if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; rmSync(root, { recursive: true, force: true }); }
  });

  it("hands every valid command to relay-start.ts under plain Node and refuses anything else", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-cmd-start-"));
    mkdirSync(join(root, "scripts", "dev"), { recursive: true });
    copyFileSync(fileURLToPath(new URL("../../../relay.cmd", import.meta.url)), join(root, "relay.cmd"));
    const started = join(root, "started");
    writeFileSync(join(root, "scripts", "dev", "relay-start.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(started)}, JSON.stringify({ args: process.argv.slice(2), execArgv: process.execArgv }));\n`);
    const run = async (args: readonly string[]) => {
      const child = spawn(systemPath("cmd.exe"), ["/d", "/c", join(root, "relay.cmd"), ...args],
        { env: { ...process.env, RELAY_NODE: process.execPath, NODE_OPTIONS: "" }, stdio: ["pipe", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", chunk => { output += String(chunk); });
      child.stderr.on("data", chunk => { output += String(chunk); });
      child.stdin.end("\r\n");
      const code = await new Promise<number | null>(resolve => { child.once("close", resolve); });
      return { code, output };
    };
    try {
      for (const args of [["stop"], [], ["start"]]) {
        const valid = await run(args);
        assert.equal(valid.code, 0, valid.output);
        assert.deepEqual(JSON.parse(readFileSync(started, "utf8")), { args, execArgv: [] }, "plain Node, no tsx");
        rmSync(started);
      }
      for (const args of [["start", "extra"], ["other"], [""], ["start", ""], ["", "start"], ["stop", ""], ["", "stop"], ["START"], ["Stop"]]) {
        const invalid = await run(args);
        assert.equal(invalid.code, 1, invalid.output);
        assert.match(invalid.output, /Relay accepts no argument, start or stop/u);
        assert.equal(existsSync(started), false);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("shows each exact backup warning once through the last stderr line and returns a clean stop receipt", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-backup-notice-"));
    const directory = join(root, "launcher");
    const busy = "[dashboard] Backup not made. A file is busy.";
    const pending = "[dashboard] Backup could not be confirmed. Relay will try again.";
    const lines = ["private text", busy + " private", "private " + busy, busy.slice(12), busy, busy, pending];
    const backend = [
      'process.once("message", message => {',
      '  if (message.type !== "relay-dashboard-stop") throw new Error("unexpected command");',
      '  process.send({ type: "relay-dashboard-stopped", state: "clean" }, () => {',
      '    process.disconnect();',
      '    process.stderr.write(' + JSON.stringify(lines.join("\r\n")) + ');',
      '  });',
      '});',
      'process.send({ type: "hrauto-dashboard-ready" });',
    ].join("\n");
    const signals = new EventEmitter();
    const opened = Promise.withResolvers<void>();
    const events: { stream: "stdout" | "stderr"; line: string }[] = [];
    const running = startRelay({
      directory, signals, lockPort: 0, backendArguments: ["-e", backend],
      openWindow: async () => { opened.resolve(); },
      write: line => { events.push({ stream: "stdout", line }); },
      writeError: line => { events.push({ stream: "stderr", line }); },
    });
    try {
      await Promise.race([opened.promise, running]);
      assert.deepEqual(await stopRelay(directory), { type: "relay-dashboard-stopped", state: "clean" });
      assert.equal(await running, 0);
      const errors = events.filter(event => event.stream === "stderr").map(event => event.line);
      const output = events.filter(event => event.stream === "stdout").map(event => event.line);
      assert.deepEqual(errors, [busy, pending]);
      assert.equal(output.at(-1), "Relay stopped.");
      assert.deepEqual(events.filter(event => event.stream === "stderr" || event.line === "Relay stopped.").map(event => event.line),
        [busy, pending, "Relay stopped."]);
      assert.ok(output.every(line => !line.includes("private") && !line.includes("Backup")));
    } finally {
      signals.emit("SIGTERM");
      await Promise.allSettled([running]);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lets exactly one of two simultaneous cold batch starts build and launch while the other reopens it", { timeout: 120_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-cmd-cold-"));
    const directory = join(root, "launcher"), events = join(root, "events");
    mkdirSync(join(root, "scripts", "dev"), { recursive: true });
    copyFileSync(fileURLToPath(new URL("../../../relay.cmd", import.meta.url)), join(root, "relay.cmd"));
    const lockPort = await new Promise<number>((resolve, reject) => {
      const probe = createNetServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => { const address = probe.address(); probe.close(); if (address === null || typeof address === "string") reject(new Error("probe")); else resolve(address.port); });
    });
    const outdir = mkdtempSync(join(fileURLToPath(new URL("../../../node_modules/.cache/relay/", import.meta.url)), "relay-cmd-cold-"));
    const backend = join(root, "backend.js");
    writeFileSync(backend, [
      `require("node:fs").appendFileSync(${JSON.stringify(events)}, "launched\\n");`,
      'process.send({ type: "hrauto-dashboard-ready" });',
      'process.on("message", message => { if (message.type === "relay-dashboard-stop") process.send({ type: "relay-dashboard-stopped", state: "clean" }, () => { process.disconnect(); }); });',
      ""].join("\n"));
    writeFileSync(join(root, "scripts", "dev", "relay-start.ts"), [
      'const { appendFileSync } = require("node:fs");',
      `void import(${JSON.stringify(new URL("../../../scripts/dev/relay-start.ts", import.meta.url).href)}).then(async ({ startRelayFromCheckout }) => {`,
      `  process.exitCode = await startRelayFromCheckout(process.argv.slice(2), { lockPort: ${String(lockPort)}, directory: ${JSON.stringify(directory)}, outdir: ${JSON.stringify(outdir)},`,
      `    backendArguments: [${JSON.stringify(backend)}], openWindow: async () => { appendFileSync(${JSON.stringify(events)}, "opened\\n"); } });`,
      "});", ""].join("\n"));
    const start = () => {
      const child = spawn(systemPath("cmd.exe"), ["/d", "/c", join(root, "relay.cmd")],
        { env: { ...process.env, RELAY_NODE: process.execPath, NODE_OPTIONS: "" }, stdio: ["pipe", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", chunk => { output += String(chunk); });
      child.stderr.on("data", chunk => { output += String(chunk); });
      child.stdin.end("\r\n");
      return new Promise<{ code: number | null; output: string }>(resolve => { child.once("close", code => { resolve({ code, output }); }); });
    };
    try {
      const starts = [start(), start()];
      const loser = await Promise.race(starts);
      assert.equal(loser.code, 0, loser.output);
      assert.equal(readFileSync(events, "utf8"), "launched\nopened\nopened\n", "one backend, and the loser reopened its window");
      assert.deepEqual(await stopRelay(directory), { type: "relay-dashboard-stopped", state: "clean" });
      const results = await Promise.all(starts);
      assert.deepEqual(results.map(result => result.code), [0, 0], results.map(result => result.output).join("\n"));
      assert.equal(results.map(result => result.output).join("\n").match(/Relay built its backend/gu)?.length, 1, "one build");
      assert.equal(readFileSync(events, "utf8"), "launched\nopened\nopened\n");
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(outdir, { recursive: true, force: true }); }
  });

  it("locates actual Edge and loads the app URL in its dedicated profile", async ({ signal, onTestFailed }) => {
    const start = performance.now();
    const trace: string[] = [];
    function phase(name: string): void {
      trace.push(`${name} at ${Math.round(performance.now() - start)}ms`);
    }
    onTestFailed(() => {
      process.stderr.write(`[Edge launcher error] ${trace.join(" -> ")}\n`);
    });
    phase("private directory");
    const root = mkdtempSync(join(tmpdir(), "relay-edge-"));
    const directory = join(root, "launcher");
    createPrivateDirectory(directory, { mode: 0o700 });
    const profile = join(directory, "edge", "Default");
    const watchProfile = setInterval(() => {
      if (existsSync(profile)) {
        phase("profile created");
        clearInterval(watchProfile);
      }
    }, 50);
    signal.addEventListener("abort", () => {
      phase(existsSync(profile) ? "aborted with profile" : "aborted without profile");
      clearInterval(watchProfile);
    }, { once: true });
    try {
      phase("server listen");
      let loaded = false;
      await using app = createServer((request, response) => {
        if (request.method === "GET" && request.url === "/") loaded = true;
        response.end("<title>Relay native launcher test</title>");
      });
      app.listen(0, "127.0.0.1");
      await once(app, "listening");
      const address = app.address();
      assert.ok(address !== null && typeof address !== "string");
      const connected = once(app, "connection", { signal });
      phase("Edge discovery");
      const opened = openRelayWindow(directory, address.port);
      phase("process start");
      await Promise.all([connected, opened.then(() => phase("first navigation"))]);
      phase("URL load");
      await vi.waitFor(() => { assert.equal(loaded, true); }, { timeout: scaledMs(5000) });
      phase("server shutdown");
    } finally {
      clearInterval(watchProfile);
      phase("process cleanup");
      const cleanup = await cleanUpOwnedEdge({ profile: join(directory, "edge"), taskkill: systemPath("taskkill.exe"), limitMs: scaledMs(5000) });
      phase(`cleanup result ${cleanup.stdout.trim()}`);
      assert.equal(cleanup.status, 0, cleanup.stderr);
      phase("profile removal");
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it.each([
    { quoted: "argument", profileArgument: (profile: string) => `"--user-data-dir=${profile}"` },
    { quoted: "path", profileArgument: (profile: string) => `--user-data-dir="${profile}"` },
  ])("accepts a failed cleanup command once every owned Edge process is gone and leaves a sibling profile running with a quoted $quoted", async ({ profileArgument }) => {
    await withEdgeStandIns(async (root, start) => {
      const profile = join(root, "owned profile"), taskkill = join(root, "taskkill-fails.cmd");
      writeFileSync(taskkill, '@"%SystemRoot%\\System32\\taskkill.exe" %*\r\n@exit 128\r\n');
      const owned = await start(profileArgument(profile));
      const unrelated = await start(profileArgument(`${profile}-other`));
      const cleanup = await cleanUpOwnedEdge({ profile, taskkill, limitMs: scaledMs(5000) });
      assert.equal(cleanup.status, 0, cleanup.stderr);
      assert.ok(cleanup.stdout.includes(`taskkill ${owned.browser} exit 128`), cleanup.stdout);
      assert.deepEqual([owned.browser, owned.child].map(pid => observePid(pid).state), ["gone", "gone"]);
      assert.deepEqual([unrelated.browser, unrelated.child].map(pid => observePid(pid).state), ["alive", "alive"]);
    });
  });

  it.each([
    { survivor: "browser", command: "@exit 0\r\n" },
    { survivor: "child", command: '@"%SystemRoot%\\System32\\taskkill.exe" /PID %2 /F\r\n@exit 0\r\n' },
  ] as const)("rejects a successful cleanup command that leaves the owned Edge $survivor running", async ({ survivor, command }) => {
    await withEdgeStandIns(async (root, start) => {
      const profile = join(root, "owned"), taskkill = join(root, "taskkill-succeeds.cmd");
      writeFileSync(taskkill, command);
      const owned = await start(`"--user-data-dir=${profile}"`);
      const cleanup = await cleanUpOwnedEdge({ profile, taskkill, limitMs: scaledMs(1000) });
      assert.equal(observePid(owned[survivor]).state, "alive");
      assert.equal(cleanup.status, 1, cleanup.stdout);
      assert.match(cleanup.stderr, new RegExp(`owned-edge-cleanup-failed: .*survivors [^;]*\\b${owned[survivor]}\\b`, "u"));
      assert.ok(cleanup.stderr.includes(`taskkill ${owned.browser} exit 0`), cleanup.stderr);
    });
  });

  it("reports an Edge process on the owned profile without killing it when its app switch is only text in another argument", async () => {
    await withEdgeStandIns(async (root, start) => {
      const profile = join(root, "owned");
      const owned = await start(`"--user-data-dir=${profile}"`, '"--note=text --app=http://127.0.0.1/"');
      const cleanup = await cleanUpOwnedEdge({ profile, taskkill: systemPath("taskkill.exe"), limitMs: scaledMs(1000) });
      assert.deepEqual([owned.browser, owned.child].map(pid => observePid(pid).state), ["alive", "alive"]);
      assert.equal(cleanup.status, 1, cleanup.stdout);
      assert.match(cleanup.stderr, new RegExp(`owned-edge-cleanup-failed: .*survivors [^;]*\\b${owned.browser}\\b`, "u"));
    });
  });
});
