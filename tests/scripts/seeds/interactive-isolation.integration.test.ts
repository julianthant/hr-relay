import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, it } from "vitest";
import { workerBootstrapEnvironment } from "../../../src/models/config/secrets.js";
import { captureNode } from "../../support/helpers/owned-child.js";

const preload = new URL("../../../scripts/seeds/interactive-preload.ts", import.meta.url).href;
const at = (path: string) => JSON.stringify(new URL(`../../../${path}`, import.meta.url).href);

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function temporaryFile(name: string, content: string | Buffer): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-interactive-"));
  directories.push(directory);
  const path = join(directory, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}

function evaluate(script: string) {
  return captureNode(["--conditions=development", "--import", preload, "--input-type=module", "--eval", script],
    { env: { ...workerBootstrapEnvironment(), RELAY_RUNTIME_PROFILE: "development" }, timeoutMs: 25_000 });
}
const attempt = (call: string) => `const PRELOAD = ${JSON.stringify(preload)};
  try { await (${call}); console.log("allowed"); } catch (error) { console.log((error.cause ?? error).message); }`;
const spawned = (args: string, options = "{}") => `import("node:child_process").then(child => child.spawn(process.execPath, ${args}, ${options}))`;
const spawnedNow = (file: string, args: string, options: string) => `import("node:child_process").then(child => child.spawnSync(${file}, ${args}, ${options}))`;

it.each([
  ["an outside address", 'fetch("http://192.0.2.1/")', "interactive-rehearsal-network-refused"],
  ["an outside name", 'fetch("https://nominatim.example.test/")', "interactive-rehearsal-network-refused"],
  ["the installed Relay", 'fetch("http://127.0.0.1:" + (await import(PORTS)).runtimeProfiles.production.backendPort)', "interactive-rehearsal-network-refused"],
  ["a local socket file",
    'new Promise((resolve, reject) => import("node:net").then(net => net.connect("/tmp/agent.sock").on("connect", resolve).on("error", reject)))',
    "interactive-rehearsal-network-refused"],
  ["a name lookup", 'import("node:dns/promises").then(dns => dns.resolve4("example.test"))', "interactive-rehearsal-network-refused"],
  ["a system name lookup", 'import("node:dns/promises").then(dns => dns.lookup("example.test"))', "interactive-rehearsal-network-refused"],
  ["a loopback name resolved by the caller", `new Promise((resolve, reject) => import("node:net").then(net =>
    net.connect({ host: "localhost", port: 9, lookup: (_name, _options, done) => done(null, "192.0.2.1", 4) }).on("connect", resolve).on("error", reject)))`,
  "interactive-rehearsal-network-refused"],
  ["a shell", 'import("node:child_process").then(child => child.execSync("true"))', "interactive-rehearsal-command-refused"],
  ["a program", 'import("node:child_process").then(child => child.spawn("open", ["https://example.test"]))', "interactive-rehearsal-command-refused"],
  ["an unguarded Node process", 'import("node:child_process").then(child => child.spawn(process.execPath, ["script.js"]))', "interactive-rehearsal-command-refused"],
  ["a Node process that names the guard after its script", spawned('["/rehearsal/script.js", "--import", PRELOAD]'), "interactive-rehearsal-command-refused"],
  ["a module loaded before the guard", spawned('["--require", "/rehearsal/early.cjs", "--import", PRELOAD, "/rehearsal/script.js"]'), "interactive-rehearsal-command-refused"],
  ["a module that Node loads before a later guard", spawned('["--import", PRELOAD, "--require", "/rehearsal/early.cjs", "/rehearsal/script.js"]'),
    "interactive-rehearsal-command-refused"],
  ["Node options from the environment", spawned('["--import", PRELOAD, "/rehearsal/script.js"]', '{ env: { NODE_OPTIONS: "--require /rehearsal/early.cjs" } }'),
    "interactive-rehearsal-command-refused"],
  ["an inline module", spawned('["--input-type=module", "-e", "1", "/rehearsal/store"]'), "interactive-rehearsal-command-refused"],
  ["an inline program with more Node options", spawnedNow("process.execPath", '["--input-type=commonjs", "-e", "1", "--require", "/rehearsal/early.cjs"]', "{ env: {} }"),
    "interactive-rehearsal-command-refused"],
  ["an inline program that inherits its environment", spawnedNow("process.execPath", '["--input-type=commonjs", "-e", "1", "/rehearsal/store"]', "{}"),
    "interactive-rehearsal-command-refused"],
  ["an admitted program through a shell", spawnedNow('"/bin/ps"', "[]", "{ shell: true }"), "interactive-rehearsal-command-refused"],
  ["the system keychain", 'import("@napi-rs/keyring").then(keychain => new keychain.Entry("relay", "probe"))', "interactive-rehearsal-keychain-refused"],
])("refuses %s inside the rehearsal process", async (_title, call, message) => {
  const result = await evaluate(attempt(call.replace("PORTS", at("src/models/config/define-runtime-isolation.ts"))));
  assert.equal(result.stdout.trim(), message, result.stderr);
});

it("keeps the refusals in a forked child and a worker thread", async () => {
  const probe = 'fetch("http://192.0.2.1/").catch(error => console.log(error.cause.message))';
  const result = await evaluate(`import { fork } from "node:child_process"; import { once } from "node:events"; import { Worker } from "node:worker_threads";
    const { workerExecArgv } = await import(${at("src/backend/app/host/backend-entry.ts")});
    await once(fork(${JSON.stringify(temporaryFile("probe.mjs", probe))}, [], { execArgv: workerExecArgv(), stdio: "inherit" }), "close");
    await once(new Worker(${JSON.stringify(probe)}, { eval: true, execArgv: workerExecArgv() }), "exit");`);
  assert.equal(result.stdout.trim(), "interactive-rehearsal-network-refused\ninteractive-rehearsal-network-refused", result.stderr);
});

it("refuses the keychain before fork and worker application code", async () => {
  const probe = `try { new (require("@napi-rs/keyring").Entry)("relay", "probe"); console.log("allowed"); }
    catch (error) { console.log(error.message); }`;
  const result = await evaluate(`import { fork } from "node:child_process";
    import { once } from "node:events";
    import { Worker } from "node:worker_threads";
    const { workerExecArgv } = await import(${at("src/backend/app/host/backend-entry.ts")});
    await once(fork(${JSON.stringify(temporaryFile("keychain.cjs", probe))}, [], { execArgv: workerExecArgv(), stdio: "inherit" }), "close");
    await once(new Worker(${JSON.stringify(probe)}, { eval: true, execArgv: workerExecArgv() }), "exit");`);
  assert.equal(result.stdout.trim(), "interactive-rehearsal-keychain-refused\ninteractive-rehearsal-keychain-refused", result.stderr);
});

it("keeps file TypeScript worker options and refuses the keychain before loading its module", async () => {
  const worker = temporaryFile("probe.ts", `import { parentPort, workerData } from "node:worker_threads";
    import { marker } from "./marker.js";
    let refusal = "allowed";
    try {
      const { Entry } = await import("@napi-rs/keyring");
      new Entry("relay", "probe");
    } catch (error) { refusal = error.message; }
    workerData.port.postMessage({ marker, token: workerData.token, conditions: process.execArgv.filter(arg => arg.startsWith("--conditions=")), refusal });
    workerData.port.close();
    parentPort.close();`);
  const directory = dirname(worker);
  writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(directory, "marker.ts"), 'export const marker: string = "typescript-sibling";');
  const keyring = join(directory, "node_modules", "@napi-rs", "keyring");
  mkdirSync(keyring, { recursive: true });
  writeFileSync(join(keyring, "package.json"), JSON.stringify({ main: "index.cjs" }));
  writeFileSync(join(keyring, "index.cjs"), 'throw new Error("synthetic-keychain-module-loaded");');
  const result = await evaluate(`import { MessageChannel, Worker } from "node:worker_threads";
    import { once } from "node:events";
    const { workerExecArgv } = await import(${at("src/backend/app/host/backend-entry.ts")});
    const { port1, port2 } = new MessageChannel();
    const message = once(port1, "message");
    const closed = once(port1, "close");
    const worker = new Worker(${JSON.stringify(worker)}, {
      execArgv: workerExecArgv(["--conditions=development", "--conditions=interactive-worker-probe", "--import", ${JSON.stringify(preload)}]),
      workerData: { token: "transferred-worker-data", port: port2 }, transferList: [port2],
    });
    const exited = once(worker, "exit");
    const [[received], , [code]] = await Promise.all([message, closed, exited]);
    console.log(JSON.stringify({ received, code }));`);
  assert.deepEqual(JSON.parse(result.stdout), {
    received: {
      marker: "typescript-sibling", token: "transferred-worker-data",
      conditions: ["--conditions=development", "--conditions=interactive-worker-probe"],
      refusal: "interactive-rehearsal-keychain-refused",
    },
    code: 0,
  }, result.stderr);
});

it.each([
  ["reach its own machine", 'require("node:net").connect(9, "127.0.0.1")', "interactive-rehearsal-network-refused"],
  ["look up a name", 'require("node:dns").lookup("localhost", () => {})', "interactive-rehearsal-network-refused"],
  ["send a datagram", 'require("node:dgram").createSocket("udp4").send("x", 9, "192.0.2.1")', "interactive-rehearsal-network-refused"],
  ["start a program", 'require("node:child_process").spawn(process.execPath, ["--version"])', "interactive-rehearsal-command-refused"],
  ["run a program and wait", 'require("node:child_process").execFileSync(process.execPath, ["--version"])', "interactive-rehearsal-command-refused"],
  ["start a thread", 'new (require("node:worker_threads").Worker)("1", { eval: true })', "interactive-rehearsal-command-refused"],
])("lets no inline store observer %s", async (_title, call, message) => {
  const program = `try { ${call}; console.log("allowed"); } catch (error) { console.log(error.message); } process.exit();`;
  const result = await evaluate(`import { spawn, spawnSync } from "node:child_process"; import { once } from "node:events";
    const args = ["--input-type=commonjs", "-e", ${JSON.stringify(program)}, "/rehearsal/store"];
    console.log(spawnSync(process.execPath, args, { encoding: "utf8", env: {} }).stdout.trim());
    await once(spawn(process.execPath, args, { stdio: "inherit", env: {} }), "close");`);
  assert.equal(result.stdout.trim(), `${message}\n${message}`, result.stderr);
});

it("lets the store observers read and copy their files", async () => {
  const source = temporaryFile("authority.sqlite", Buffer.alloc(4096, 1));
  const result = await evaluate(`import { lstatSync, readFileSync } from "node:fs";
    const { observeStartupFile, readStartupFile } = await import(${at("src/backend/storage/sqlite/startup-file-proof.ts")});
    const { copyAuthorityFilesSync } = await import(${at("src/backend/storage/sqlite/readonly-authority-copy.ts")});
    const path = ${JSON.stringify(source)}, stat = lstatSync(path, { bigint: true });
    const expected = [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    console.log(readStartupFile(path).state, (await observeStartupFile(path)).state);
    console.log(copyAuthorityFilesSync({ path: path + ".copy", sources: [{ path, suffix: "", expected }] }).stdout, readFileSync(path + ".copy").length);`);
  assert.equal(result.stdout.trim(), "observed observed\ncopied 4096", result.stderr);
});

it("lets the rehearsal reach its own loopback server", async () => {
  const result = await evaluate(`import { createServer } from "node:http";
    const server = createServer((_request, response) => response.end("own")).listen(0, "127.0.0.1", async () => {
      console.log(await (await fetch("http://127.0.0.1:" + server.address().port)).text()); server.close(); server.closeAllConnections(); });`);
  assert.equal(result.stdout.trim(), "own", result.stderr);
});
