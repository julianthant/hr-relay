import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, vi } from "vitest";
import { z } from "zod";
import { openRelayWindow } from "../../../scripts/dev/relay.js";
import { windowsSystemRoot } from "../../../src/models/config/secrets.js";
import { observePid } from "../../../src/backend/storage/admission/process-identity.js";
import { createPrivateDirectory } from "../../../src/backend/storage/private-path.js";
import { testProcessImport } from "../../support/compiled-process.js";
import { scaledMs } from "../../support/time-scale.js";

function systemPath(name: string): string {
  const root = windowsSystemRoot(); assert.ok(root); return join(root, "System32", name);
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

  it("hands stop and a live reopen to the launcher without building, and starts nothing when the build fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-cmd-build-"));
    mkdirSync(join(root, "scripts", "build"), { recursive: true });
    mkdirSync(join(root, "dist", "backend"), { recursive: true });
    copyFileSync(fileURLToPath(new URL("../../../relay.cmd", import.meta.url)), join(root, "relay.cmd"));
    writeFileSync(join(root, "scripts", "build", "backend.ts"), "process.exit(3);\n");
    writeFileSync(join(root, "dist", "backend", "relay.js"), [
      'const fs = require("node:fs"), path = require("node:path"), args = process.argv.slice(2);',
      'if (args[0] === "reopen" && (args.length > 2 || args[1] !== undefined && args[1] !== "start")) process.exit(1);',
      'if (args[0] === "reopen") { fs.writeFileSync(path.join(__dirname, "reopened"), "reopened"); process.exit(fs.existsSync(path.join(__dirname, "live")) ? 0 : 3); }',
      'fs.writeFileSync(path.join(__dirname, "launched"), JSON.stringify(args));', ""].join("\n"));
    const run = async (args: readonly string[]) => {
      const child = spawn(systemPath("cmd.exe"), ["/d", "/c", join(root, "relay.cmd"), ...args],
        { env: { ...process.env, RELAY_NODE: process.execPath }, stdio: ["pipe", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", chunk => { output += String(chunk); });
      child.stderr.on("data", chunk => { output += String(chunk); });
      child.stdin.end("\r\n");
      const code = await new Promise<number | null>(resolve => { child.once("close", resolve); });
      return { code, output };
    };
    const launched = join(root, "dist", "backend", "launched");
    try {
      const stop = await run(["stop"]);
      assert.equal(stop.code, 0, stop.output);
      assert.deepEqual(JSON.parse(readFileSync(launched, "utf8")), ["stop"]);
      assert.doesNotMatch(stop.output, /could not build/u);
      rmSync(launched);
      const start = await run([]);
      assert.equal(start.code, 1);
      assert.match(start.output, /Relay could not build its backend/u);
      assert.equal(existsSync(launched), false);
      assert.ok(existsSync(join(root, "dist", "backend", "reopened")));
      writeFileSync(join(root, "dist", "backend", "live"), "live");
      const reopen = await run([]);
      assert.equal(reopen.code, 0, reopen.output);
      assert.doesNotMatch(reopen.output, /could not build/u);
      assert.equal(existsSync(launched), false);
      rmSync(join(root, "dist", "backend", "reopened"));
      for (const args of [["start", "extra"], ["other"], [""], ["start", ""], ["", "start"], ["stop", ""], ["", "stop"], ["START"], ["Stop"]]) {
        const invalid = await run(args);
        assert.equal(invalid.code, 1, invalid.output);
        assert.match(invalid.output, /Relay accepts no argument, start or stop/u);
        assert.equal(existsSync(join(root, "dist", "backend", "reopened")), false);
        assert.equal(existsSync(launched), false);
      }
      rmSync(join(root, "dist", "backend", "relay.js"));
      for (const args of [["other"], [""], ["start", ""], ["", "start"], ["stop", ""], ["", "stop"], ["START"], ["Stop"]]) {
        const unbuilt = await run(args);
        assert.equal(unbuilt.code, 1, unbuilt.output);
        assert.match(unbuilt.output, /Relay accepts no argument, start or stop/u);
        assert.doesNotMatch(unbuilt.output, /could not build/u);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("lets one of two concurrent starts build and launch while the other reopens it", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-cmd-concurrent-"));
    mkdirSync(join(root, "scripts", "build"), { recursive: true });
    mkdirSync(join(root, "dist", "backend"), { recursive: true });
    copyFileSync(fileURLToPath(new URL("../../../relay.cmd", import.meta.url)), join(root, "relay.cmd"));
    symlinkSync(fileURLToPath(new URL("../../../node_modules", import.meta.url)), join(root, "node_modules"), "junction");
    const backend = join(root, "dist", "backend");
    writeFileSync(join(root, "scripts", "build", "backend.ts"), [
      'const fs = require("node:fs"), path = require("node:path"), log = path.join(__dirname, "..", "..", "builds");',
      'fs.appendFileSync(log, "start\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); fs.appendFileSync(log, "end\\n");',
      `fs.writeFileSync(${JSON.stringify(join(backend, "relay.js"))}, fs.readFileSync(${JSON.stringify(join(root, "relay.fixture.js"))}));`, ""].join("\n"));
    writeFileSync(join(root, "relay.fixture.js"), [
      'const fs = require("node:fs"), path = require("node:path"), args = process.argv.slice(2), live = path.join(__dirname, "live");',
      'if (args[0] === "reopen") { if (fs.existsSync(live)) { fs.writeFileSync(path.join(__dirname, "reopened"), "reopened"); process.exit(0); } process.exit(3); }',
      'fs.writeFileSync(live, "live");',
      'const timer = setInterval(() => { if (fs.existsSync(path.join(__dirname, "release"))) { clearInterval(timer); fs.rmSync(live); } }, 50);', ""].join("\n"));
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
      const first = start(), second = start();
      await vi.waitFor(() => { assert.ok(existsSync(join(backend, "reopened"))); }, { timeout: scaledMs(30_000) });
      writeFileSync(join(backend, "release"), "release");
      const results = await Promise.all([first, second]);
      assert.deepEqual(results.map(result => result.code), [0, 0], results.map(result => result.output).join("\n"));
      assert.equal(readFileSync(join(root, "builds"), "utf8"), "start\nend\n", "exactly one build ran");
    } finally { writeFileSync(join(backend, "release"), "release"); rmSync(root, { recursive: true, force: true }); }
  });

  it("locates actual Edge and loads the app URL in its dedicated profile", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-edge-"));
    createPrivateDirectory(join(root, "launcher"), { mode: 0o700 });
    let loaded = false;
    const server = createServer((_request, response) => { loaded = true; response.end("<title>Relay native launcher test</title>"); });
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); assert.ok(address !== null && typeof address !== "string");
    try {
      await openRelayWindow(join(root, "launcher"), address.port);
      await vi.waitFor(() => { assert.equal(loaded, true); }, { timeout: scaledMs(5000) });
    } finally {
      await new Promise<void>((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve(); }); });
      const cleanup = spawnSync(systemPath("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; $profile=[Console]::In.ReadToEnd() | ConvertFrom-Json; Get-CimInstance Win32_Process | Where-Object {$_.Name -eq 'msedge.exe' -and $_.CommandLine.Contains('--user-data-dir='+$profile) -and $_.CommandLine.Contains('--app=')} | ForEach-Object {& ($env:SystemRoot+'\\System32\\taskkill.exe') /PID $_.ProcessId /T /F; if($LASTEXITCODE -ne 0){throw 'owned-edge-cleanup-failed'}}"],
      { input: JSON.stringify(join(root, "launcher", "edge")), encoding: "utf8", windowsHide: true });
      assert.equal(cleanup.status, 0, cleanup.stderr);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
