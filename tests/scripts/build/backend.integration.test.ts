import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, it } from "vitest";
import { createServer } from "node:net";
import { BACKEND_BUILD_DIR, BACKEND_ENTRIES } from "../../../src/backend/app/host/backend-entry.js";
import { buildBackend, buildRelay } from "../../../scripts/build/backend.js";
import { publishedGeneration } from "../../../scripts/dev/relay-start.js";
import { withOutputLock, writePin } from "../../../scripts/build/output-lock.js";

// Inside the checkout, so the bundles resolve packages from its node_modules as dist/backend does.
const cache = fileURLToPath(new URL("../../../node_modules/.cache/relay/", import.meta.url));
mkdirSync(cache, { recursive: true });
const outdir = mkdtempSync(join(cache, "backend-build-test-"));
afterAll(() => { rmSync(outdir, { recursive: true, force: true }); });

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const address = probe.address(); probe.close(); if (address === null || typeof address === "string") reject(new Error("probe")); else resolve(address.port); });
  });
}

it("emits one runnable bundle per entry that loads without tsx and keeps source locations", { timeout: 120_000 }, async () => {
  const id = await buildBackend(outdir);
  const generation = join(outdir, id);
  assert.equal(publishedGeneration(outdir), generation);
  const entries = Object.keys(BACKEND_ENTRIES).map(name => `${name}.js`).sort();
  assert.deepEqual(readdirSync(outdir).sort(), [id, "current", ".build.lock"].sort());
  assert.deepEqual(readdirSync(generation).sort(), [...entries, "app"].sort());
  assert.deepEqual(readdirSync(join(generation, "app")).sort(), entries);
  assert.match(readFileSync(join(generation, "relay.js"), "utf8"), /enableCompileCache\([\s\S]*await import\("\.\/app\/relay\.js"\);/u);
  const bundle = readFileSync(join(generation, "app", "secure-env-bootstrap.js"), "utf8");
  assert.doesNotMatch(bundle, /import\.meta\.resolve\(\s*["']\./u, "relative resolves point at source");
  for (const name of Object.keys(BACKEND_ENTRIES)) {
    // Importing (not starting) an entry proves its module graph loads under plain node with no loader.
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

    // A build interrupted at each step before the switch: a partial stage, a whole generation the pointer does not name yet, and a pointer stage.
    const unswitched = "a".repeat(64), stage = `${"b".repeat(64)}.00000000-0000-4000-8000-000000000000.next`;
    mkdirSync(join(target, stage));
    writeFileSync(join(target, stage, "relay.js"), "throw new Error('fixture-partial-stage');\n");
    mkdirSync(join(target, unswitched));
    writeFileSync(join(target, unswitched, "relay.js"), "throw new Error('fixture-unswitched');\n");
    writeFileSync(join(target, "current.00000000-0000-4000-8000-000000000000.tmp"), unswitched);
    assert.equal(publishedGeneration(target), reader, "a reader still gets the whole earlier generation");
    assert.equal(loads(reader), 0);

    // Files a build did not make, inside and beside the folder.
    for (const name of ["backend.manual.old", "notes.next", `${"c".repeat(64)}.manual.next`, "current.keep.tmp"]) writeFileSync(join(target, name), "keep");
    mkdirSync(join(root, "bundle.manual.old"));
    mkdirSync(join(root, "bundle.manual.next"));

    // A changed source publishes a second generation beside the first.
    const second = await buildBackend(target, undefined, (url, source) => url.endsWith("/scripts/dev/relay.ts") ? `${source}\nexport const fixtureChanged = 1;\n` : source);
    assert.notEqual(second, first);
    assert.equal(publishedGeneration(target), join(target, second));
    assert.deepEqual(readdirSync(reader, { recursive: true, encoding: "utf8" }).sort().map(name => `${name} ${String(statSync(join(reader, name), { bigint: true }).ino)}`), before,
      "the generation a reader holds is never rewritten");
    assert.equal(loads(reader), 0, "a reader pinned to the replaced generation still loads it");
    assert.equal(loads(join(target, second)), 0);
    assert.deepEqual(readdirSync(target).sort(), [first, second, ".build.lock", "backend.manual.old", "current", "current.keep.tmp", "notes.next", `${"c".repeat(64)}.manual.next`].sort(),
      "only interrupted stages and generations older than the replaced one are removed");
    assert.deepEqual(readdirSync(root).sort(), ["bundle", "bundle.manual.next", "bundle.manual.old"]);

    // A generation whose bytes changed after publication is refused, not repaired in place.
    writeFileSync(join(target, second, "relay.js"), "changed");
    await assert.rejects(buildBackend(target, undefined, (url, source) => url.endsWith("/scripts/dev/relay.ts") ? `${source}\nexport const fixtureChanged = 1;\n` : source), /relay-build-generation-changed/u);

    // Aliases while the bind is held: the output itself, and a private folder that is really the shared tree.
    const real = join(root, "real"), alias = join(root, "alias"), sharedAlias = join(root, "shared-alias");
    mkdirSync(real);
    writeFileSync(join(real, "keep"), "keep");
    symlinkSync(real, alias, "junction");
    symlinkSync(BACKEND_BUILD_DIR, sharedAlias, "junction");
    await assert.rejects(relay(alias), /relay-build-output-aliased/u);
    await assert.rejects(buildBackend(alias), /relay-build-output-aliased/u);
    // The link resolves to the shared tree when that is built, and is refused as a bare alias when it is not.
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
  // A private build may neither be, hold nor sit inside the shared tree, so it cannot write or prune dist/backend/app.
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

it("publishes one generation from simultaneous cold builds on two profiles sharing one folder", { timeout: 120_000 }, async () => {
  const [first, second] = [await freePort(), await freePort()];
  const target = mkdtempSync(join(cache, "relay-two-profiles-"));
  try {
    const ids = await Promise.all([first, second].map(lockPort => buildRelay({ lockPort, outdir: target, write: () => undefined })));
    assert.equal(ids[0], ids[1], "the second build reuses the identical generation");
    assert.deepEqual(readdirSync(target).sort(), [ids[0], "current", ".build.lock"].sort());
    assert.equal(publishedGeneration(target), join(target, ids[0]));
    assert.ok(launches(join(target, ids[0])), "a child loads from the final pointer");
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

it("reads the current generation under the build lock and prunes only unpinned generations that are neither current nor replaced", { timeout: 120_000 }, async () => {
  const [first, second] = [await freePort(), await freePort()];
  const target = mkdtempSync(join(cache, "relay-pinned-generation-"));
  const build = (lockPort: number) => buildRelay({ lockPort, outdir: target, write: () => undefined });
  try {
    const b = await build(first);
    // Other generations, named apart from b so the builds below are new bytes to them: a is pinned by this live process, c and d are not.
    const [a, c, d] = ["a", "c", "d"].map(letter => join(target, letter.repeat(64)));
    renameSync(join(target, b), a);
    cpSync(a, c, { recursive: true });
    cpSync(a, d, { recursive: true });
    writePin(target, basename(a), [process.pid]);
    writePin(target, basename(d), [2 ** 31 - 2]);
    writeFileSync(join(target, "current"), basename(a));
    // Another profile's build waits on the lock while the pointer moves to c: it must retain c as the generation it replaces, not a stale read.
    let release = () => undefined as void;
    const held = withOutputLock(target, () => new Promise<void>(resolve => { release = resolve; }));
    const waiting = build(second);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    writeFileSync(join(target, "current"), basename(c));
    release();
    await held;
    assert.equal(await waiting, b);
    assert.equal(publishedGeneration(target), join(target, b));
    assert.ok(existsSync(c), "the generation current when the build took the lock is kept as the one it replaced");
    assert.equal(existsSync(d), false, "a generation pinned only by a dead process is pruned");
    // A repeat build on the first profile replaces b with b: c is no longer the replaced one, a is still pinned.
    assert.equal(await build(first), b);
    assert.equal(existsSync(c), false);
    assert.ok(existsSync(a), "a pinned older generation survives later builds");
    assert.ok(launches(a), "a child loads from the pinned older generation");
    assert.ok(launches(join(target, b)), "a child loads from the final pointer");
    assert.equal(readdirSync(target).filter(name => name.startsWith("pin.")).length, 1, "the dead pin is gone");
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});
