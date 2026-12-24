import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it, vi } from "vitest";
import { RELAY_NOT_RUNNING, runRelayCommand, startRelay, stopRelay } from "../../../scripts/dev/relay.js";
import { z } from "zod";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { profileLauncherPort as startLauncherPort, RELAY_PUBLISHED, startRelayFromCheckout, type BundledLauncher, type RelayStartOptions } from "../../../scripts/dev/relay-start.js";
import { profileLauncherPort } from "../../../scripts/dev/launcher-bind.js";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";
import { testProcessImport } from "../../support/compiled-process.js";
import { createPrivateDirectory, writePrivateStage } from "../../../src/backend/storage/private-path.js";
import { observeProcessIdentity } from "../../../src/backend/storage/admission/process-identity.js";

const lockPort = await new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => { const address = probe.address(); probe.close(); if (address === null || typeof address === "string") reject(new Error("probe")); else resolve(address.port); });
});

async function deadOwner() {
  const old = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  assert.ok(old.pid);
  const identity = observeProcessIdentity(old.pid); assert.ok(identity.state === "alive");
  old.stdin.end(); await new Promise<void>(resolve => { old.once("close", () => { resolve(); }); });
  return { pid: old.pid, identity: identity.identity };
}

function brokerBytes(owner: { pid: number; identity: unknown }): Buffer {
  return Buffer.from(JSON.stringify({ port: 1, token: randomBytes(32).toString("hex"), ...owner }));
}

async function fixture(mode = "clean") {
  const root = mkdtempSync(join(tmpdir(), "relay-launcher-"));
  const directory = join(root, "launcher");
  const signals = new EventEmitter();
  const output: string[] = [];
  const errors: string[] = [];
  if (mode === "stale") {
    createPrivateDirectory(directory, { mode: 0o700 });
    writePrivateStage(join(directory, "broker.json"), brokerBytes(await deadOwner()));
    writeFileSync(join(directory, "keep"), "unrelated");
  }
  if (mode === "reused-pid") {
    createPrivateDirectory(directory, { mode: 0o700 });
    const live = observeProcessIdentity(process.pid); assert.ok(live.state === "alive");
    writePrivateStage(join(directory, "broker.json"), Buffer.from(JSON.stringify({ port: 1, token: randomBytes(32).toString("hex"), pid: process.pid,
      identity: { ...live.identity, startToken: `${live.identity.startToken}0` } })));
  }
  if (mode === "partial-stage") {
    createPrivateDirectory(directory, { mode: 0o700 });
    writePrivateStage(join(directory, "broker.interrupted.stage"), Buffer.from("{"));
  }
  const running = startRelay({ lockPort, directory, signals, prepare: async () => undefined,
    backendArguments: ["--import", testProcessImport(), fileURLToPath(new URL("../../support/processes/relay-drain-child.ts", import.meta.url)), root, mode],
    openWindow: async () => { output.push("opened"); if (mode === "window-failure") throw new Error("relay-microsoft-edge-not-found"); },
    write: message => { output.push(message); }, writeError: message => { errors.push(message); },
  });
  await vi.waitFor(() => { assert.ok(mode === "disconnected" ? existsSync(join(root, "draining")) : output.includes("opened")); });
  return { root, directory, signals, output, errors, running,
    release: () => { writeFileSync(join(root, "release"), "release"); },
    async close() {
      signals.emit("SIGTERM"); writeFileSync(join(root, "release"), "release");
      await running; rmSync(root, { recursive: true, force: true });
    },
  };
}

it("fails a queued stop at the deadline and releases the launcher port without starting a backend", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-stop-pending-"));
  const directory = join(root, "launcher");
  const signals = new EventEmitter();
  const preparing = Promise.withResolvers<void>();
  const preparation = Promise.withResolvers<void>();
  const errors: string[] = [];
  const running = startRelay({
    directory, lockPort, signals, write: () => undefined, writeError: message => errors.push(message),
    prepare: () => {
      preparing.resolve();
      return preparation.promise;
    },
  });
  try {
    await preparing.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    signals.emit("SIGTERM");
    assert.equal(vi.getTimerCount(), 1);
    vi.advanceTimersToNextTimer();
    assert.equal(await running, 1);
    assert.ok(errors.some(line => line.includes("did not complete a verified clean stop")));
    assert.equal(signals.listenerCount("SIGTERM"), 0);
    await assert.rejects(startRelay({
      directory, lockPort, writeError: message => errors.push(message),
      prepare: async () => { throw new Error("next launch"); },
    }), /next launch/u);
    assert.equal(errors.filter(line => line.includes("The last stop did not finish.")).length, 1);
  } finally {
    vi.useRealTimers();
    preparation.reject(new Error("preparation cancelled"));
    await Promise.allSettled([running]);
    rmSync(root, { recursive: true, force: true });
  }
});

it("authenticates a separate stop command, waits through a write, and absorbs repeated stops", async () => {
  const run = await fixture();
  try {
    const broker: unknown = JSON.parse(readFileSync(join(run.directory, "broker.json"), "utf8"));
    assert.ok(typeof broker === "object" && broker !== null && "port" in broker && typeof broker.port === "number");
    const port = broker.port;
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      socket.once("error", reject); socket.once("close", () => { resolve(); });
      socket.once("connect", () => { socket.write(`${JSON.stringify({ action: "stop", nonce: randomBytes(32).toString("hex"), proof: "0".repeat(64) })}\n`); });
    });
    assert.equal(existsSync(join(run.root, "draining")), false);
    assert.equal(await startRelay({ lockPort, directory: run.directory, prepare: async () => { throw new Error("must not start"); } }), 0);
    assert.equal(run.output.filter(value => value === "opened").length, 2);
    let settled = false;
    const stopping = stopRelay(run.directory).then(result => { settled = true; return result; });
    await vi.waitFor(() => { assert.ok(existsSync(join(run.root, "draining"))); });
    const repeated = stopRelay(run.directory);
    run.signals.emit("SIGINT");
    assert.equal(settled, false);
    assert.equal(existsSync(join(run.root, "committed")), false);
    run.release();
    assert.deepEqual(await stopping, { type: "relay-dashboard-stopped", state: "clean" });
    assert.deepEqual(await repeated, { type: "relay-dashboard-stopped", state: "clean" });
    assert.equal(await run.running, 0);
    assert.equal(readFileSync(join(run.root, "committed"), "utf8"), "drained and synced");
    assert.equal(existsSync(join(run.directory, "broker.json")), false);
    assert.equal(run.signals.listenerCount("SIGINT"), 0);
    assert.equal(run.signals.listenerCount("SIGTERM"), 0);
  } finally { await run.close(); }
});

it.skipIf(process.platform === "win32")("stops the backend once when the terminal closes and waits for its drain", async () => {
  const run = await fixture();
  try {
    run.signals.emit("SIGHUP");
    run.signals.emit("SIGHUP");
    await vi.waitFor(() => { assert.ok(existsSync(join(run.root, "draining"))); });
    assert.equal(existsSync(join(run.root, "committed")), false);
    run.release();
    assert.equal(await run.running, 0);
    assert.equal(run.output.filter(value => value.startsWith("Relay is stopping")).length, 1);
    assert.equal(run.signals.listenerCount("SIGHUP"), 0);
  } finally { await run.close(); }
});

it("answers every command from a live launcher and refuses invalid arguments without touching it", async () => {
  const run = await fixture();
  try {
    const broker = readFileSync(join(run.directory, "broker.json"));
    const opened = () => run.output.filter(value => value === "opened").length;
    for (const invalid of [["start", "extra"], ["stop", "extra"], ["other"], [""], ["start", ""], ["stop", ""], ["", "start"], ["", "stop"], ["START"], ["Stop"],
      ["reopen", "start", "extra"], ["reopen", "stop"], ["reopen", "other"], ["reopen", ""], ["reopen", "start", ""], ["reopen", "START"]])
      assert.equal(await runRelayCommand(invalid, { directory: run.directory, writeError: () => undefined }), 1);
    assert.equal(opened(), 1);
    assert.equal(existsSync(join(run.root, "draining")), false);
    assert.equal(readFileSync(join(run.directory, "broker.json")).equals(broker), true);
    assert.equal(await runRelayCommand(["start"], { lockPort, directory: run.directory, prepare: async () => { throw new Error("must not start"); } }), 0);
    assert.equal(await runRelayCommand(["reopen"], { lockPort, directory: run.directory }), 0);
    assert.equal(await runRelayCommand(["reopen", "start"], { lockPort, directory: run.directory }), 0);
    assert.equal(opened(), 4);
    const stopping = runRelayCommand(["stop"], { lockPort, directory: run.directory, write: () => undefined });
    await vi.waitFor(() => { assert.ok(existsSync(join(run.root, "draining"))); });
    run.release();
    assert.equal(await stopping, 0);
    assert.equal(await run.running, 0);
  } finally { await run.close(); }
  const empty = mkdtempSync(join(tmpdir(), "relay-launcher-"));
  try { assert.equal(await runRelayCommand(["reopen"], { lockPort, directory: join(empty, "launcher") }), RELAY_NOT_RUNNING); }
  finally { rmSync(empty, { recursive: true, force: true }); }
});

it("starts a successor after an acquiring launcher is killed while holding the bind", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-killed-launcher-")), directory = join(root, "launcher");
  const acquiring = spawn(process.execPath, ["--import", testProcessImport(),
    fileURLToPath(new URL("../../support/processes/relay-acquiring-launcher.ts", import.meta.url)), directory, root, String(lockPort)], { stdio: "ignore" });
  const closed = new Promise<void>(resolve => { acquiring.once("close", () => { resolve(); }); });
  const signals = new EventEmitter(), output: string[] = [];
  let running: Promise<number> | undefined;
  try {
    await vi.waitFor(() => { assert.ok(existsSync(join(root, "acquired"))); }, { timeout: 10_000 });
    const abandoned = readFileSync(join(directory, "broker.json"));
    acquiring.kill("SIGKILL"); await closed;
    assert.equal(await runRelayCommand(["reopen"], { lockPort, directory }), RELAY_NOT_RUNNING);
    assert.equal(readFileSync(join(directory, "broker.json")).equals(abandoned), true, "a stale reopen leaves the dead owner's broker in place");
    running = startRelay({ lockPort, directory, signals, prepare: async () => undefined, write: () => undefined,
      backendArguments: ["--import", testProcessImport(), fileURLToPath(new URL("../../support/processes/relay-drain-child.ts", import.meta.url)), root, "clean"],
      openWindow: async () => { output.push("opened"); } });
    await vi.waitFor(() => { assert.ok(output.includes("opened")); });
    assert.equal(readFileSync(join(directory, "broker.json")).equals(abandoned), false);
    assert.equal(await runRelayCommand(["reopen"], { lockPort, directory }), 0);
  } finally {
    if (acquiring.exitCode === null && acquiring.signalCode === null) acquiring.kill("SIGKILL");
    signals.emit("SIGTERM"); writeFileSync(join(root, "release"), "release");
    if (running !== undefined) assert.equal(await running, 0);
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["failed", "silent"])("refuses success when backend stop is %s", async mode => {
  const run = await fixture(mode);
  try {
    const stopping = assert.rejects(stopRelay(run.directory), /did not prove a clean backend stop/u);
    await vi.waitFor(() => { assert.ok(existsSync(join(run.root, "draining"))); });
    run.release();
    await stopping;
    assert.equal(await run.running, 1);
    assert.equal(existsSync(join(run.directory, "broker.json")), false);
  } finally { await run.close(); }
});

it("reports backup unavailability quietly after checked child closure", async () => {
  const run = await fixture("backup-unavailable");
  try {
    const stopping = stopRelay(run.directory);
    await vi.waitFor(() => { assert.ok(existsSync(join(run.root, "draining"))); });
    run.release();
    assert.deepEqual(await stopping, { type: "relay-dashboard-stopped", state: "backup-unavailable" });
    assert.equal(await run.running, 0);
    assert.ok(run.output.includes("Relay stopped. Windows backups are unavailable."));
  } finally { await run.close(); }
});

it("drains when the parent channel disappears before readiness", async () => {
  const run = await fixture("disconnected");
  try {
    assert.equal(existsSync(join(run.root, "committed")), false);
    run.release();
    assert.equal(await run.running, 1, "a missing parent receipt remains unproved even when the drain completes");
    assert.equal(readFileSync(join(run.root, "committed"), "utf8"), "drained and synced");
    assert.equal(existsSync(join(run.directory, "broker.json")), false);
  } finally { await run.close(); }
});

it("closes the broker and removes only its capability if preparation fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-preparation-"));
  const directory = join(root, "launcher");
  createPrivateDirectory(directory, { mode: 0o700 });
  writeFileSync(join(directory, "keep"), "unrelated");
  const signals = new EventEmitter();
  try {
    await assert.rejects(startRelay({ lockPort, directory, signals, prepare: async () => { throw new Error("preparation refused"); } }), /preparation refused/u);
    assert.equal(existsSync(join(directory, "broker.json")), false);
    assert.equal(readFileSync(join(directory, "keep"), "utf8"), "unrelated");
    assert.equal(signals.listenerCount("SIGTERM"), 0);
    await assert.rejects(stopRelay(directory), /not-running/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("refuses a stop receipt from a backend that never reached readiness", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-early-stop-"));
  const directory = join(root, "launcher");
  try {
    assert.equal(await startRelay({ lockPort, directory, signals: new EventEmitter(), prepare: async () => undefined,
      backendArguments: ["-e", "process.send({type:'relay-dashboard-stopped',state:'clean'},()=>process.disconnect());"],
      openWindow: async () => { throw new Error("unready backend must not open a window"); }, write: () => undefined,
    }), 1);
    assert.equal(existsSync(join(directory, "broker.json")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each(["proof", "nonce"])("rejects a forged stop receipt with the wrong %s", async mismatch => {
  const root = mkdtempSync(join(tmpdir(), "relay-forged-receipt-"));
  const directory = join(root, "launcher");
  createPrivateDirectory(directory, { mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  let captured = "";
  const server = createServer(socket => {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      captured += chunk;
      if (!captured.endsWith("\n")) return;
      const request: unknown = JSON.parse(captured);
      assert.ok(typeof request === "object" && request !== null && "nonce" in request && typeof request.nonce === "string");
      const nonce = mismatch === "nonce" ? randomBytes(32).toString("hex") : request.nonce;
      const result = { type: "relay-dashboard-stopped", state: "clean" };
      const proof = mismatch === "proof" ? "0".repeat(64)
        : createHmac("sha256", Buffer.from(token, "hex")).update(JSON.stringify(["relay-result", "stop", nonce, result])).digest("hex");
      socket.end(`${JSON.stringify({ nonce, proof, result })}\n`);
    });
  });
  try {
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); const self = observeProcessIdentity(process.pid);
    assert.ok(address !== null && typeof address !== "string" && self.state === "alive");
    writePrivateStage(join(directory, "broker.json"), Buffer.from(JSON.stringify({ port: address.port, token, pid: process.pid, identity: self.identity })));
    await assert.rejects(stopRelay(directory), /response-unauthenticated/u);
    assert.equal(captured.includes(token), false, "the private capability never crosses the socket");
  } finally {
    await new Promise<void>((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve(); }); });
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["stale", "reused-pid", "partial-stage"])("starts past an owned %s publication without touching other files", async mode => {
  const run = await fixture(mode);
  try {
    if (mode === "stale") assert.equal(readFileSync(join(run.directory, "keep"), "utf8"), "unrelated");
    else if (mode === "partial-stage") assert.equal(readFileSync(join(run.directory, "broker.interrupted.stage"), "utf8"), "{");
    const stopping = stopRelay(run.directory);
    await vi.waitFor(() => { assert.ok(existsSync(join(run.root, "draining"))); });
    run.release(); await stopping;
    assert.equal(await run.running, 0);
  } finally { await run.close(); }
});

it("explains a window failure while retaining proof of a clean backend stop", async () => {
  const run = await fixture("window-failure");
  try {
    await vi.waitFor(() => { assert.ok(existsSync(join(run.root, "draining"))); });
    run.release();
    assert.equal(await run.running, 1);
    assert.ok(run.errors.some(reason => reason.includes("Microsoft Edge was not found")));
    assert.ok(run.output.includes("Relay backend stopped cleanly; the app window could not open."));
    assert.equal(run.errors.some(reason => reason.includes("did not complete a verified clean stop")), false);
  } finally { await run.close(); }
});

it("formats a top-level command failure as one public line without a stack or secret", async () => {
  const errors: string[] = [];
  assert.equal(await runRelayCommand(["invalid-command-with-private-value"], { writeError: reason => { errors.push(reason); } }), 1);
  assert.deepEqual(errors, ["Usage: relay.cmd [start|stop]"]);
});

it("names an invalid control file without discarding an unproved owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-invalid-control-")), directory = join(root, "launcher");
  createPrivateDirectory(directory, { mode: 0o700 });
  writePrivateStage(join(directory, "broker.json"), Buffer.from("{"));
  const errors: string[] = [];
  try {
    assert.equal(await runRelayCommand([], { lockPort, directory, writeError: reason => { errors.push(reason); } }), 1);
    assert.deepEqual(errors, ["The private launcher control file is invalid. Preserve the folder and report this error."]);
    assert.equal(readFileSync(join(directory, "broker.json"), "utf8"), "{");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("has a second launcher reopen the winner instead of publishing over it", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-publication-race-"));
  const directory = join(root, "launcher"), signals = new EventEmitter();
  let winner: Buffer | undefined;
  let prepare: (() => void) | undefined;
  const prepared = new Promise<void>(resolve => { prepare = resolve; });
  const opened: string[] = [];
  const argumentsForChild = ["--import", testProcessImport(), fileURLToPath(new URL("../../support/processes/relay-drain-child.ts", import.meta.url)), root, "clean"];
  const first = startRelay({ lockPort, directory, signals, backendArguments: argumentsForChild, openWindow: async () => { opened.push("first"); },
    prepare: () => { winner = readFileSync(join(directory, "broker.json")); return prepared; }, write: () => undefined,
  });
  const second = startRelay({ lockPort, directory, signals: new EventEmitter(), backendArguments: argumentsForChild,
    prepare: async () => { throw new Error("losing publisher must not start a backend"); }, openWindow: async () => { opened.push("second"); }, write: () => undefined,
  });
  try {
    await vi.waitFor(() => { assert.ok(winner); });
    prepare?.();
    assert.equal(await second, 0);
    assert.deepEqual(opened, ["first", "first"]);
    assert.ok(winner); assert.equal(readFileSync(join(directory, "broker.json")).equals(winner), true);
  } finally {
    prepare?.(); signals.emit("SIGTERM"); writeFileSync(join(root, "release"), "release");
    assert.equal(await first, 0); rmSync(root, { recursive: true, force: true });
  }
});

it("builds nothing in a start that loses the bind to a holder that has not published its broker", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-unpublished-holder-"));
  const directory = join(root, "launcher"), signals = new EventEmitter(), opened: string[] = [], builds: string[] = [];
  const holder = createServer();
  await new Promise<void>(resolve => { holder.listen({ host: "127.0.0.1", port: lockPort, exclusive: true }, resolve); });
  const loser = runRelayCommand(["start"], { lockPort, directory, write: () => undefined,
    prepare: async () => { builds.push("loser"); }, openWindow: async () => { opened.push("loser"); } });
  let winner: Promise<number> | undefined;
  try {
    await new Promise(resolve => { setTimeout(resolve, 500); });
    await new Promise<void>(resolve => { holder.close(() => { resolve(); }); });
    winner = startRelay({ lockPort, directory, signals, prepare: async () => undefined, write: () => undefined, openWindow: async () => { opened.push("winner"); },
      backendArguments: ["--import", testProcessImport(), fileURLToPath(new URL("../../support/processes/relay-drain-child.ts", import.meta.url)), root, "clean"] });
    assert.equal(await loser, 0);
    assert.deepEqual(opened, ["winner", "winner"]);
    assert.deepEqual(builds, [], "only the bind owner builds");
  } finally {
    if (holder.listening) await new Promise<void>(resolve => { holder.close(() => { resolve(); }); });
    signals.emit("SIGTERM"); writeFileSync(join(root, "release"), "release");
    if (winner !== undefined) assert.equal(await winner, 0);
    rmSync(root, { recursive: true, force: true });
  }
});

it("lets exactly one of two simultaneous starts build and launch while the other reopens it without building", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-simultaneous-"));
  const directory = join(root, "launcher"), signals = new EventEmitter(), opened: string[] = [], builds: string[] = [];
  const start = (name: string) => runRelayCommand(["start"], { lockPort, directory, signals, write: () => undefined,
    prepare: async () => { builds.push(name); await new Promise(resolve => { setTimeout(resolve, 300); }); },
    openWindow: async () => { opened.push(name); },
    backendArguments: ["--import", testProcessImport(), fileURLToPath(new URL("../../support/processes/relay-drain-child.ts", import.meta.url)), root, "clean"] });
  const starts = [start("first"), start("second")];
  try {
    await vi.waitFor(() => { assert.equal(opened.length, 2); }, { timeout: 10_000 });
    assert.equal(builds.length, 1, "exactly one start builds");
    assert.deepEqual(opened, [builds[0], builds[0]], "the builder's one backend serves both starts");
    assert.ok(existsSync(join(root, "child.json")));
  } finally {
    signals.emit("SIGTERM"); writeFileSync(join(root, "release"), "release");
    assert.deepEqual(await Promise.all(starts), [0, 0]);
    rmSync(root, { recursive: true, force: true });
  }
});

async function coldStarts(entry: (options: RelayStartOptions) => Promise<number>, builds = 1, publishEarlier: (outdir: string, events: string) => void = () => undefined) {
  const root = mkdtempSync(join(tmpdir(), "relay-cold-")), directory = join(root, "launcher"), events = join(root, "events");
  const outdir = mkdtempSync(join(fileURLToPath(new URL("../../../node_modules/.cache/relay/", import.meta.url)), "relay-cold-"));
  const backend = join(root, "backend.cjs");
  writeFileSync(backend, [
    `require("node:fs").appendFileSync(${JSON.stringify(events)}, "launched\\n");`,
    'process.send({ type: "hrauto-dashboard-ready" });',
    'process.on("message", message => { if (message.type === "relay-dashboard-stop") process.send({ type: "relay-dashboard-stopped", state: "clean" }, () => { process.disconnect(); }); });',
    ""].join("\n"));
  publishEarlier(outdir, events);
  const output: string[] = [];
  const start = () => entry({ lockPort, directory, outdir, backendArguments: [backend], write: message => { output.push(message); } });
  const starts = [start(), start()];
  try {
    assert.equal(await Promise.race(starts), 0, "the start that lost the bind reopens the owner and exits");
    assert.equal(readFileSync(events, "utf8"), "launched\n", "one backend launch");
    assert.equal(output.filter(line => line.startsWith("Relay built its backend")).length, builds, "builds");
    assert.deepEqual(await stopRelay(directory), { type: "relay-dashboard-stopped", state: "clean" });
    assert.deepEqual(await Promise.all(starts), [0, 0]);
    assert.equal(output.filter(line => line.startsWith("Relay built its backend")).length, builds);
    return output;
  } finally {
    if (existsSync(join(directory, "broker.json"))) await stopRelay(directory).catch(() => undefined);
    rmSync(root, { recursive: true, force: true }); rmSync(outdir, { recursive: true, force: true });
  }
}

it("launches once and builds nothing from two simultaneous starts of the bundled launcher itself", { timeout: 120_000 }, async () => {
  await coldStarts(options => runRelayCommand(["start"], { ...options, openWindow: async () => undefined }), 0);
});

it("builds and launches once from two simultaneous cold relay.cmd starts", { timeout: 120_000 }, async () => {
  await coldStarts(options => startRelayFromCheckout(["start"], { ...options, openWindow: async () => undefined }));
});

it("rebuilds an incompatible published launcher under the bind before any start imports it", { timeout: 120_000 }, async () => {
  await coldStarts(options => startRelayFromCheckout(["start"], { ...options, openWindow: async () => undefined }), 1, (outdir, events) => {
    const earlier = `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(events)}, "earlier launcher imported\\n");\nexport const runRelayCommand = async () => 7;\n`;
    const generation = join(outdir, "e".repeat(64));
    mkdirSync(join(generation, "app"), { recursive: true });
    writeFileSync(join(generation, "relay.js"), earlier);
    writeFileSync(join(generation, "app", "relay.js"), earlier);
    writeFileSync(join(outdir, "current"), "e".repeat(64));
  });
});

it("imports only the generation the owner names, reopens without launching, and returns to the bind when the owner is lost", async () => {
  const outdir = mkdtempSync(join(tmpdir(), "relay-mid-publication-")), sockets: Socket[] = [], calls: string[] = [], errors: string[] = [];
  const named = "d".repeat(64);
  let answers = [0, RELAY_NOT_RUNNING, 0];
  const holder = createServer(socket => { sockets.push(socket); socket.on("error", () => undefined); });
  await new Promise<void>(resolve => { holder.listen({ host: "127.0.0.1", port: lockPort, exclusive: true }, resolve); });
  const options: RelayStartOptions = { lockPort, outdir, write: () => undefined, writeError: message => { errors.push(message); }, load: async generation => {
    calls.push(`load ${generation}`);
    return { runRelayCommand: async (args, launcher) => { calls.push(`${args.join()} ${launcher.bind === undefined ? "without" : "with"} the bind`); return answers.shift() ?? 0; } } satisfies BundledLauncher;
  } };
  mkdirSync(join(outdir, "f".repeat(64)));
  writeFileSync(join(outdir, "f".repeat(64), "relay.js"), "");
  writeFileSync(join(outdir, "current"), "f".repeat(64));
  const loser = startRelayFromCheckout(["serve"], options);
  try {
    await vi.waitFor(() => { assert.equal(sockets.length, 1); });
    await new Promise(resolve => { setTimeout(resolve, 300); });
    assert.deepEqual(calls, [], "the files alone do not release it");
    sockets[0]?.end(`${RELAY_PUBLISHED}${named}\n`);
    assert.equal(await loser, 0);
    assert.deepEqual(calls, [`load ${join(outdir, named)}`, "reopen without the bind"], "pinned to the named generation, and reopen only");

    calls.length = 0;
    const retried = startRelayFromCheckout(["start"], options);
    await vi.waitFor(() => { assert.equal(sockets.length, 2); });
    sockets[1]?.end(`${RELAY_PUBLISHED}${named}\n`);
    await vi.waitFor(() => { assert.equal(sockets.length, 3); });
    assert.deepEqual(calls, [`load ${join(outdir, named)}`, "reopen without the bind"]);
    sockets[2]?.end(`${RELAY_PUBLISHED}${"9".repeat(64)}\n`);
    assert.equal(await retried, 0);
    assert.deepEqual(calls.slice(2), [`load ${join(outdir, "9".repeat(64))}`, "reopen without the bind"]);

    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => { holder.close(() => { resolve(); }); });
    calls.length = 0; answers = [];
    assert.equal(await startRelayFromCheckout(["stop"], options), 1);
    assert.deepEqual(errors, ["Relay is not running."]);
    assert.deepEqual(calls, [], "a stop with no owner imports nothing");
  } finally {
    for (const socket of sockets) socket.destroy();
    if (holder.listening) await new Promise<void>(resolve => { holder.close(() => { resolve(); }); });
    rmSync(outdir, { recursive: true, force: true });
  }
});

it("reads the same launcher bind port as the backend for every profile", () => {
  for (const [profile, { launcherLockPort }] of Object.entries(runtimeProfiles)) assert.equal(startLauncherPort({ RELAY_RUNTIME_PROFILE: profile }), launcherLockPort);
  assert.equal(startLauncherPort({}), runtimeProfiles.production.launcherLockPort);
  assert.equal(startLauncherPort(process.env), profileLauncherPort());
});

it("builds and launches once from two simultaneous cold npm run dashboard:prod starts, each printing the address", { timeout: 120_000 }, async () => {
  const { scripts } = z.object({ scripts: z.record(z.string(), z.string()) }).parse(JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")));
  assert.equal(scripts["dashboard:prod"], "node scripts/dev/relay-start.ts serve");
  assert.equal(Object.keys(scripts).some(name => name === "predashboard:prod" || name === "postdashboard:prod"), false);
  const output = await coldStarts(options => startRelayFromCheckout(["serve"], options));
  assert.equal(output.filter(line => line === `Relay is serving http://127.0.0.1:${String(rebuildRuntimeIsolation.backendPort)}.`).length, 2);
});
