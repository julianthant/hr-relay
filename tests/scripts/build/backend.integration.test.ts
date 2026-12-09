import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, it } from "vitest";
import { createServer } from "node:net";
import { BACKEND_BUILD_DIR, BACKEND_ENTRIES } from "../../../src/backend/app/host/backend-entry.js";
import { buildBackend, buildRelay, registeredWorkflowFingerprints } from "../../../scripts/build/backend.js";
import { BUILD_ID_MANIFEST, bundleBuildManifest, computeBuildId } from "../../../src/backend/runtime/build-id.js";
import { publishedGeneration } from "../../../scripts/dev/relay-start.js";
import { pinnedGenerations, pointedGeneration, startPinned, writePin } from "../../../scripts/build/output-lock.js";
import { testProcessImport } from "../../support/compiled-process.js";
import { createInterface } from "node:readline";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const cache = fileURLToPath(new URL("../../../node_modules/.cache/relay/", import.meta.url));
mkdirSync(cache, { recursive: true });
const outdir = mkdtempSync(join(cache, "backend-build-test-"));
afterAll(() => { rmSync(outdir, { recursive: true, force: true }); });

function copyPackagedFastDuo(resources: string): void {
  const target = join(resources, "fast-duo");
  mkdirSync(target, { recursive: true });
  for (const name of ["workflow-manifest.json", "relay-manifest.json", "LICENSE", "THIRD_PARTY_NOTICES.md", "src"]) {
    cpSync(join("fast-duo", name), join(target, name), { recursive: true });
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const address = probe.address(); probe.close(); if (address === null || typeof address === "string") reject(new Error("probe")); else resolve(address.port); });
  });
}

it("emits runnable entries and their shared chunks without tsx and keeps source locations", { timeout: 120_000 }, async () => {
  const id = await buildBackend(outdir);
  const generation = join(outdir, id);
  assert.equal(publishedGeneration(outdir), generation);
  const entries = Object.keys(BACKEND_ENTRIES).map(name => `${name}.js`).sort();
  assert.deepEqual(readdirSync(outdir).sort(), [id, "current", ".build.lock"].sort());
  assert.deepEqual(readdirSync(generation).sort(), [...entries, "app", BUILD_ID_MANIFEST].sort());
  const scanned = new Map(readdirSync(generation, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".js"))
    .map(name => [name.split(sep).join("/"), readFileSync(join(generation, name))] as const));
  assert.equal(readFileSync(join(generation, BUILD_ID_MANIFEST), "utf8"), bundleBuildManifest(REPO, scanned),
    "the build-time manifest matches a scan of the generation's own modules against the lock");
  assert.equal(computeBuildId(REPO, process.version, true, generation), computeBuildId(REPO, process.version, true, `${generation}${sep}`));
  const applicationFiles = readdirSync(join(generation, "app")).sort();
  assert.deepEqual(applicationFiles.filter(file => entries.includes(file)), entries);
  assert.ok(applicationFiles.length > entries.length, "dynamic modules remain separate from the entry modules");
  assert.ok(applicationFiles.every(file => entries.includes(file) || /^[\w-]+-[A-Z0-9]{8}\.js$/u.test(file)));
  assert.match(readFileSync(join(generation, "relay.js"), "utf8"), /enableCompileCache\([\s\S]*await import\("\.\/app\/relay\.js"\);/u);
  const bundle = readFileSync(join(generation, "app", "secure-env-bootstrap.js"), "utf8");
  assert.doesNotMatch(bundle, /import\.meta\.resolve\(\s*["']\./u, "relative resolves point at source");
  for (const name of Object.keys(BACKEND_ENTRIES)) {
    const loaded = spawnSync(process.execPath, ["--input-type=module", "--eval", `await import(${JSON.stringify(pathToFileURL(join(generation, `${name}.js`)).href)});`],
      { cwd: tmpdir(), encoding: "utf8" });
    assert.equal(loaded.status, 0, `${name}: ${loaded.stderr}`);
  }
  const identity = () => readdirSync(outdir, { recursive: true, encoding: "utf8" }).sort().map(name => `${name} ${String(statSync(join(outdir, name), { bigint: true }).ino)}`);
  const published = identity();
  assert.equal(await buildBackend(outdir), id, "the build is deterministic");
  assert.deepEqual(identity(), published, "a published generation and its pointer are left alone");
});

it("switches to a new immutable generation without disturbing a reader, an interrupted build or unrelated files", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(cache, "backend-publish-test-"));
  const holder = createServer();
  await new Promise<void>(resolve => { holder.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve); });
  const address = holder.address();
  assert.ok(address !== null && typeof address !== "string");
  const relay = (target: string) => buildRelay({ bind: holder, lockPort: address.port, outdir: target, write: () => undefined });
  const tree = (path: string) => existsSync(path) ? readdirSync(path, { recursive: true, encoding: "utf8" }).sort().join() : undefined;
  const loads = (generation: string) => spawnSync(process.execPath, ["--input-type=module", "--eval", `await import(${JSON.stringify(pathToFileURL(join(generation, "relay.js")).href)});`], { cwd: tmpdir(), encoding: "utf8" }).status;
  const shared = tree(BACKEND_BUILD_DIR);
  const target = join(root, "bundle");
  try {
    const first = await relay(target);
    const reader = join(target, first);
    assert.equal(publishedGeneration(target), reader);
    const before = readdirSync(reader, { recursive: true, encoding: "utf8" }).sort().map(name => `${name} ${String(statSync(join(reader, name), { bigint: true }).ino)}`);

    const unswitched = "a".repeat(64), stage = `${"b".repeat(64)}.00000000-0000-4000-8000-000000000000.next`;
    mkdirSync(join(target, stage));
    writeFileSync(join(target, stage, "relay.js"), "throw new Error('fixture-partial-stage');\n");
    mkdirSync(join(target, unswitched));
    writeFileSync(join(target, unswitched, "relay.js"), "throw new Error('fixture-unswitched');\n");
    writeFileSync(join(target, "current.00000000-0000-4000-8000-000000000000.tmp"), unswitched);
    assert.equal(publishedGeneration(target), reader, "a reader still gets the whole earlier generation");
    assert.equal(loads(reader), 0);

    for (const name of ["backend.manual.old", "notes.next", `${"c".repeat(64)}.manual.next`, "current.keep.tmp"]) writeFileSync(join(target, name), "keep");
    mkdirSync(join(root, "bundle.manual.old"));
    mkdirSync(join(root, "bundle.manual.next"));

    const second = await buildBackend(target, undefined, (url, source) => url.endsWith("/scripts/dev/relay.ts") ? `${source}\nexport const fixtureChanged = 1;\n` : source);
    assert.notEqual(second, first);
    assert.notEqual(computeBuildId(REPO, process.version, true, join(target, second)), computeBuildId(REPO, process.version, true, join(target, first)),
      "a changed module gets a new generation and a new build id");
    assert.equal(publishedGeneration(target), join(target, second));
    assert.deepEqual(readdirSync(reader, { recursive: true, encoding: "utf8" }).sort().map(name => `${name} ${String(statSync(join(reader, name), { bigint: true }).ino)}`), before,
      "the generation a reader holds is never rewritten");
    assert.equal(loads(reader), 0, "a reader pinned to the replaced generation still loads it");
    assert.equal(loads(join(target, second)), 0);
    assert.deepEqual(readdirSync(target).sort(), [first, second, ".build.lock", "backend.manual.old", "current", "current.keep.tmp", "notes.next", `${"c".repeat(64)}.manual.next`].sort(),
      "only interrupted stages and generations older than the replaced one are removed");
    assert.deepEqual(readdirSync(root).sort(), ["bundle", "bundle.manual.next", "bundle.manual.old"]);

    writeFileSync(join(target, second, "relay.js"), "changed");
    await assert.rejects(buildBackend(target, undefined, (url, source) => url.endsWith("/scripts/dev/relay.ts") ? `${source}\nexport const fixtureChanged = 1;\n` : source), /relay-build-generation-changed/u);

    const real = join(root, "real"), alias = join(root, "alias"), sharedAlias = join(root, "shared-alias");
    mkdirSync(real);
    writeFileSync(join(real, "keep"), "keep");
    symlinkSync(real, alias, "junction");
    symlinkSync(BACKEND_BUILD_DIR, sharedAlias, "junction");
    await assert.rejects(relay(alias), /relay-build-output-aliased/u);
    await assert.rejects(buildBackend(alias), /relay-build-output-aliased/u);
    await assert.rejects(buildBackend(sharedAlias), /relay-shared-bundle-build-unbound|relay-build-output-aliased/u);
    await assert.rejects(buildBackend(join(sharedAlias, "app")), /relay-shared-bundle-build-unbound|relay-build-output-aliased/u);
    assert.deepEqual(readdirSync(real), ["keep"]);
    assert.equal(tree(BACKEND_BUILD_DIR), shared, "the shared tree is untouched");
  } finally {
    holder.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("builds the shared bundles only while holding the profile bind", { timeout: 120_000 }, async () => {
  const port = await freePort();
  for (const shared of [BACKEND_BUILD_DIR, join(BACKEND_BUILD_DIR, "app"), dirname(BACKEND_BUILD_DIR), `${BACKEND_BUILD_DIR}${sep}..${sep}backend${sep}app`]) {
    await assert.rejects(buildBackend(shared), /relay-shared-bundle-build-unbound/u, shared);
  }
  const holder = createServer(), other = createServer();
  await new Promise<void>(resolve => { holder.listen({ host: "127.0.0.1", port, exclusive: true }, resolve); });
  await new Promise<void>(resolve => { other.listen({ host: "127.0.0.1", port: 0 }, resolve); });
  const built: string[] = [];
  const target = mkdtempSync(join(cache, "relay-bind-build-"));
  try {
    await assert.rejects(buildRelay({ lockPort: port, outdir: target, write: line => { built.push(line); } }), /relay-build-bind-held/u);
    await assert.rejects(buildRelay({ bind: other, lockPort: port, outdir: target, write: line => { built.push(line); } }), /relay-build-bind-unproved/u);
    assert.equal(built.length, 0);
    assert.deepEqual(readdirSync(target), []);
    await buildRelay({ bind: holder, lockPort: port, outdir: target, write: line => { built.push(line); } });
    await new Promise<void>(resolve => { holder.close(() => { resolve(); }); });
    await buildRelay({ lockPort: port, outdir: target, write: line => { built.push(line); } });
    assert.equal(built.length, 2);
    assert.ok(existsSync(join(publishedGeneration(target) ?? "", "relay.js")));
  } finally {
    if (holder.listening) holder.close();
    other.close();
    rmSync(target, { recursive: true, force: true });
  }
});

/** Whether a fresh child loads the launcher from this generation. */
function launches(generation: string): boolean {
  return spawnSync(process.execPath, ["--input-type=module", "-e",
    "await import(process.argv[1]); const launcher = await import(process.argv[2]); process.stdout.write(typeof launcher.runRelayCommand);",
    pathToFileURL(join(generation, "relay.js")).href, pathToFileURL(join(generation, "app", "relay.js")).href], { encoding: "utf8" }).stdout === "function";
}

/** A process whose stdout lines the test can wait on. */
function watched(child: ChildProcess) {
  const lines: string[] = [];
  let code: number | null | undefined;
  createInterface({ input: child.stdout! }).on("line", line => { lines.push(line); });
  const exited = new Promise<number | null>(resolve => { child.once("exit", exit => { code = exit; resolve(exit); }); });
  const line = async (match: RegExp): Promise<string> => {
    for (const deadline = Date.now() + 90_000; ;) {
      const found = lines.find(text => match.test(text));
      if (found !== undefined) return found;
      if (code !== undefined || Date.now() >= deadline) throw new Error(`no line ${String(match)}; exit ${String(code)}; saw ${JSON.stringify(lines)}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  return { child, lines, line, exited };
}

const holderProcess = fileURLToPath(new URL("../../support/processes/output-lock-holder.ts", import.meta.url));
const buildProcess = fileURLToPath(new URL("../../support/processes/relay-build.ts", import.meta.url));

/** A shared-bundle build of `target` on this profile port, in its own process. */
function buildElsewhere(target: string, port: number) {
  return watched(spawn(process.execPath, ["--import", testProcessImport(), buildProcess, target, String(port)], { stdio: ["pipe", "pipe", "inherit"] }));
}

/** Another process holding the folder's build lock until `release`. */
async function lockHolder(target: string) {
  const holder = watched(spawn(process.execPath, ["--import", testProcessImport(), holderProcess, target], { stdio: ["pipe", "pipe", "inherit"] }));
  await holder.line(/^locked$/u);
  return { release: async () => { holder.child.stdin!.write("release\n"); assert.equal(await holder.exited, 0); } };
}

const WAITING = /^Relay is waiting for another build of this folder\.$/u;

it("serializes cold builds from two profiles in separate processes into one generation", { timeout: 120_000 }, async () => {
  const [first, second] = [await freePort(), await freePort()];
  const target = mkdtempSync(join(cache, "relay-two-profiles-"));
  try {
    const holder = await lockHolder(target);
    const builds = [first, second].map(port => buildElsewhere(target, port));
    for (const build of builds) await build.line(WAITING);
    assert.equal(publishedGeneration(target), undefined, "neither build publishes while another process holds the lock");
    await holder.release();
    assert.deepEqual(await Promise.all(builds.map(build => build.exited)), [0, 0]);
    const ids = await Promise.all(builds.map(async build => (await build.line(/^published /u)).slice("published ".length)));
    assert.equal(ids[0], ids[1], "the later build reuses the identical generation");
    assert.deepEqual(readdirSync(target).sort(), [ids[0], "current", ".build.lock"].sort());
    assert.ok(launches(join(target, ids[0])), "a child loads from the final pointer");
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

it("reads the pointer under the lock and keeps the previous distinct generation and pinned ones", { timeout: 120_000 }, async () => {
  const [first, second] = [await freePort(), await freePort()];
  const target = mkdtempSync(join(cache, "relay-pinned-generation-"));
  const build = (lockPort: number) => buildRelay({ lockPort, outdir: target, write: () => undefined });
  try {
    const b = await build(first);
    const [a, c, d, e] = ["a", "c", "d", "e"].map(letter => join(target, letter.repeat(64)));
    renameSync(join(target, b), a);
    for (const copy of [c, d, e]) cpSync(a, copy, { recursive: true });
    writePin(target, basename(a), [process.pid]);
    writePin(target, basename(d), [2 ** 31 - 2]);
    writeFileSync(join(target, "current"), basename(a));
    const holder = await lockHolder(target);
    const waiting = buildElsewhere(target, second);
    await waiting.line(WAITING);
    writeFileSync(join(target, "current"), basename(c));
    await holder.release();
    assert.equal(await waiting.exited, 0);
    assert.equal(publishedGeneration(target), join(target, b));
    assert.equal(pointedGeneration(target, "previous"), c);
    assert.ok(existsSync(c), "the generation current when the build took the lock is kept as the one it replaced");
    assert.equal(existsSync(d), false, "a generation pinned only by a dead process is pruned");
    assert.equal(await build(first), b);
    assert.ok(existsSync(c), "an identical rebuild keeps the previous distinct generation");
    writeFileSync(join(target, "current"), basename(e));
    assert.equal(await build(second), b);
    assert.equal(pointedGeneration(target, "previous"), e);
    assert.equal(existsSync(c), false, "the previous distinct generation goes once a distinct one replaces the current");
    assert.ok(existsSync(a), "a pinned older generation survives every build");
    assert.ok(launches(a), "a child loads from the pinned older generation");
    assert.ok(launches(join(target, b)), "a child loads from the final pointer");
    assert.equal(readdirSync(target).filter(name => name.startsWith("pin.")).length, 1, "the dead pin is gone");
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

it("keeps the pointer pair whole when a distinct build is interrupted before its switch", { timeout: 120_000 }, async () => {
  const target = mkdtempSync(join(cache, "relay-pointer-pair-"));
  const variant = (tag: string) => (url: string, source: string) => url.endsWith("/scripts/dev/relay.ts") ? `${source}\nexport const fixtureVariant = ${JSON.stringify(tag)};\n` : source;
  try {
    const a = join(target, await buildBackend(target, undefined, variant("a")));
    const b = await buildBackend(target, undefined, variant("b"));
    assert.equal(pointedGeneration(target, "previous"), a);
    const c = await buildBackend(mkdtempSync(join(cache, "relay-pointer-pair-c-")), undefined, variant("c"));
    mkdirSync(join(target, c));
    writeFileSync(join(target, `current.${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.tmp`), `${c}\n${b}`);
    assert.equal(pointedGeneration(target, "current"), join(target, b), "an interrupted build leaves the earlier current");
    assert.equal(pointedGeneration(target, "previous"), a, "an interrupted build leaves the earlier previous");
    assert.equal(await buildBackend(target, undefined, variant("b")), b);
    assert.equal(pointedGeneration(target, "current"), join(target, b));
    assert.equal(pointedGeneration(target, "previous"), a);
    assert.deepEqual(readdirSync(target).sort(), [basename(a), b, "current", ".build.lock"].sort(), "the unswitched C and its stage are pruned");
    assert.ok(launches(a), "a child loads from the previous generation");
    assert.ok(launches(join(target, b)), "a child loads from the current generation");
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

it("keeps a generation pinned for a process's lifetime through two distinct publishes", { timeout: 120_000 }, async () => {
  const target = mkdtempSync(join(cache, "relay-lifetime-pin-"));
  try {
    const shared = join(target, await buildRelay({ lockPort: await freePort(), outdir: target, pins: [process.pid], write: () => undefined }));
    for (const tag of ["1", "2"]) {
      await buildBackend(target, undefined, (url, source) => url.endsWith("/scripts/dev/relay.ts") ? `${source}\nexport const fixtureVariant = ${tag};\n` : source);
    }
    assert.notEqual(pointedGeneration(target, "current"), shared);
    assert.notEqual(pointedGeneration(target, "previous"), shared);
    assert.ok(existsSync(shared), "two distinct publishes do not prune the pinned generation");
    assert.ok(launches(shared), "a worker still launches from the pinned generation");
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

it("kills and reaps a started sidecar when its pin cannot be written", { timeout: 120_000, skip: process.platform === "win32" }, async () => {
  const target = mkdtempSync(join(cache, "relay-pin-failure-"));
  let child: ChildProcess | undefined;
  try {
    await buildRelay({ lockPort: await freePort(), outdir: target, write: () => undefined });
    await assert.rejects(startPinned(target, () => {
      child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000);"], { stdio: "ignore", detached: true });
      chmodSync(target, 0o555);
      return child;
    }), /EACCES/u);
    assert.ok(child?.pid !== undefined);
    assert.ok(child.exitCode !== null || child.signalCode !== null, "the sidecar is reaped before the failure is reported");
    assert.throws(() => process.kill(child!.pid!, 0), /ESRCH/u, "no unpinned sidecar keeps running");
  } finally {
    chmodSync(target, 0o755);
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(target, { recursive: true, force: true });
  }
});

it("selects, starts and pins a sidecar's generation under the lock while another process builds", { timeout: 120_000 }, async () => {
  const target = mkdtempSync(join(cache, "relay-sidecar-start-"));
  let sidecar: ReturnType<typeof watched> | undefined;
  try {
    const b = await buildRelay({ lockPort: await freePort(), outdir: target, write: () => undefined });
    const a = join(target, "a".repeat(64));
    cpSync(join(target, b), a, { recursive: true });
    writeFileSync(join(target, "current"), basename(a));
    const holder = await lockHolder(target);
    let blocked = false, spawned = 0;
    const starting = startPinned(target, generation => {
      spawned += 1;
      sidecar = watched(spawn(process.execPath, ["--input-type=module", "-e",
        "await import(process.argv[1]); await import(process.argv[2]); process.stdout.write('loaded\\n'); process.stdin.resume();",
        pathToFileURL(join(generation, "relay.js")).href, pathToFileURL(join(generation, "app", "relay.js")).href], { stdio: ["pipe", "pipe", "inherit"] }));
      return sidecar.child;
    }, () => { blocked = true; });
    for (const deadline = Date.now() + 30_000; !blocked;) { assert.ok(Date.now() < deadline, "the start reaches the held lock"); await new Promise(resolve => setTimeout(resolve, 25)); }
    writeFileSync(join(target, "current"), b);
    assert.equal(spawned, 0, "nothing starts while another process holds the lock");
    await holder.release();
    const started = await starting;
    assert.ok(started !== undefined && sidecar !== undefined);
    assert.equal(started.generation, join(target, b), "the sidecar starts from the generation current under the lock");
    assert.deepEqual(JSON.parse(readFileSync(started.pin, "utf8")), { generation: b, pids: [process.pid, started.child.pid] });
    assert.ok(pinnedGenerations(target).has(b));
    await sidecar.line(/^loaded$/u);
  } finally {
    sidecar?.child.kill();
    rmSync(target, { recursive: true, force: true });
  }
});

it("composes the bundled workflow registry from build-time fingerprints without hashing a contract", { timeout: 120_000 }, async () => {
  const target = mkdtempSync(join(cache, "relay-workflow-fingerprints-"));
  try {
    const generation = join(target, await buildBackend(target, { "workflow-registry": "src/backend/app/registries/workflow-registry.ts" },
      (url, source) => url.endsWith("/src/workflow-kit/fingerprints.ts")
        ? source.replace("export function workflowContractFingerprint(", 'export function workflowContractFingerprint(..._unused: unknown[]): never { throw new Error("relay-fixture-live-fingerprint"); }\nfunction liveContractFingerprint(')
        : source));
    const registry = pathToFileURL(join(generation, "app", "workflow-registry.js")).href;
    const loaded = spawnSync(process.execPath, ["--input-type=module", "--eval",
      `const { DESCRIPTORS } = await import(${JSON.stringify(registry)}); process.stdout.write(JSON.stringify(Object.fromEntries(DESCRIPTORS.map(d => [d.id, d.contractFingerprint]))));`],
    { cwd: tmpdir(), encoding: "utf8" });
    assert.equal(loaded.status, 0, loaded.stderr);
    const built = JSON.parse(loaded.stdout) as Record<string, string>;
    const table = await registeredWorkflowFingerprints();
    assert.ok(Object.keys(built).length > 0);
    for (const [id, fingerprint] of Object.entries(built)) assert.equal(fingerprint, table[id], id);
  } finally { rmSync(target, { recursive: true, force: true }); }
});

it("loads the runtime registry after relocating the resource root without creating a compile cache", { timeout: 120_000 }, async () => {
  const resources = join(outdir, "staged");
  const packagedBackend = join(resources, "dist", "backend");
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  mkdirSync(join(resources, "config"), { recursive: true });
  for (const file of ["package.json", "config/test-data.json"]) copyFileSync(join(repo, file), join(resources, file));
  copyPackagedFastDuo(resources);
  const generation = await buildBackend(packagedBackend, { "test-data": "src/backend/app/registries/test-data.ts" }, undefined, undefined, resources);
  const installed = join(outdir, "installed");
  renameSync(resources, installed);
  const entry = pathToFileURL(join(installed, "dist", "backend", generation, "test-data.js")).href;
  const load = () => spawnSync(process.execPath, ["--input-type=module", "--eval",
    `await import(${JSON.stringify(entry)}); process.stdout.write(process.env.PLAYWRIGHT_BROWSERS_PATH);`], { cwd: tmpdir(), encoding: "utf8" });
  const loaded = load();
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.equal(loaded.stdout, "0");
  assert.equal(existsSync(join(installed, "node_modules")), false);
  const packagedConfig = join(installed, "config", "test-data.json");
  rmSync(packagedConfig);
  const missing = load();
  assert.equal(missing.status, 1, missing.stderr);
  assert.ok(missing.stderr.includes(packagedConfig), "the relocated backend must read its own config");
});

it.skipIf(process.platform === "win32")("stages foreign-owned packaged Fast Duo resources with verified bytes and private output", { timeout: 120_000 }, async () => {
  const resources = join(outdir, "staged-duo");
  copyPackagedFastDuo(resources);
  const generation = await buildBackend(join(resources, "dist", "backend"),
    { extension: "src/backend/runtime/browser/fast-duo-extension.ts" }, undefined, undefined, resources);
  const installed = join(outdir, "installed-duo");
  renameSync(resources, installed);
  const entry = pathToFileURL(join(installed, "dist", "backend", generation, "app", "extension.js")).href;
  const loaded = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    const installed = ${JSON.stringify(installed)};
    const source = join(installed, "fast-duo");
    const profile = ${JSON.stringify(join(outdir, "private-profile"))};
    fs.mkdirSync(profile, { mode: 0o700 });
    const override = join(profile, "operator-extension");
    fs.cpSync(source, override, { recursive: true });
    const owner = process.getuid();
    const fstat = fs.fstatSync;
    fs.fstatSync = (...args) => {
      const stat = fstat(...args);
      assert.equal(stat.uid, owner);
      stat.uid = owner + 1;
      return stat;
    };
    syncBuiltinESMExports();
    const { stageFastDuoExtension } = await import(${JSON.stringify(entry)});
    for (const [mode, manifest] of [["workflow", "workflow-manifest.json"], ["onboarding", "relay-manifest.json"]]) {
      const staged = join(profile, mode);
      stageFastDuoExtension(source, staged, mode);
      const output = join(staged, "manifest.json");
      assert.deepEqual(fs.readFileSync(output), fs.readFileSync(join(source, manifest)));
      assert.equal(fs.statSync(staged).mode & 0o777, 0o700);
      assert.equal(fs.statSync(output).mode & 0o777, 0o600);
      assert.equal(fs.statSync(output).uid, owner);
    }
    assert.throws(() => stageFastDuoExtension(override, join(profile, "overridden"), "workflow"), /unavailable or unsafe/u);
    const manifest = join(source, "workflow-manifest.json");
    fs.chmodSync(manifest, 0o664);
    assert.throws(() => stageFastDuoExtension(source, join(profile, "group-writable"), "workflow"), /unavailable or unsafe/u);
    fs.chmodSync(manifest, 0o644);
    fs.appendFileSync(manifest, "\\n");
    const tampered = join(profile, "tampered");
    assert.throws(() => stageFastDuoExtension(source, tampered, "workflow"), /unavailable or unsafe/u);
    assert.equal(fs.existsSync(join(tampered, "manifest.json")), false);
  `], { cwd: tmpdir(), encoding: "utf8" });
  assert.equal(loaded.status, 0, loaded.stderr);
});
