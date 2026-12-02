import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, it } from "vitest";
import { createServer } from "node:net";
import { BACKEND_BUILD_DIR, BACKEND_ENTRIES } from "../../../src/backend/app/host/backend-entry.js";
import { buildBackend, buildRelay } from "../../../scripts/build/backend.js";
import { holdPublishedGeneration, publishedGeneration } from "../../../scripts/dev/relay-start.js";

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
  assert.deepEqual(readdirSync(outdir).sort(), [id, "current"].sort());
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
    assert.deepEqual(readdirSync(target).sort(), [first, second, "backend.manual.old", "current", "current.keep.tmp", "notes.next", `${"c".repeat(64)}.manual.next`].sort(),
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

it("keeps a generation another profile holds launchable across later builds into the same folder", { timeout: 180_000 }, async () => {
  const [held, building] = [await freePort(), await freePort()];
  const target = mkdtempSync(join(cache, "relay-held-generation-"));
  const build = (lockPort: number, peer: number) => buildRelay({ lockPort, peerPorts: [peer], outdir: target, write: () => undefined });
  const launches = (generation: string) => spawnSync(process.execPath, ["--input-type=module", "-e",
    "await import(process.argv[1]); const launcher = await import(process.argv[2]); process.stdout.write(typeof launcher.runRelayCommand);",
    pathToFileURL(join(generation, "relay.js")).href, pathToFileURL(join(generation, "app", "relay.js")).href], { encoding: "utf8" }).stdout === "function";
  try {
    // Generation A, live under the first profile: published under another name, so the second profile's build B is new bytes.
    const b = await build(held, building);
    const a = join(target, "a".repeat(64));
    renameSync(join(target, b), a);
    writeFileSync(join(target, "current"), basename(a));
    // The Electron shell's hold: bind first, then the generation it starts its sidecar from.
    const shell = await holdPublishedGeneration(target, held);
    assert.ok(shell !== undefined);
    assert.equal(shell.generation, a);
    assert.equal(await holdPublishedGeneration(target, held), undefined, "a second holder of that profile is refused");
    await assert.rejects(build(held, building), /relay-build-bind-held/u);
    // The second profile publishes B, then builds B again, which would remove A as older than the generation it replaced.
    assert.equal(await build(building, held), b);
    assert.equal(await build(building, held), b);
    assert.ok(existsSync(a), "a build under another profile leaves the live generation");
    assert.ok(launches(a), "a child still launches from the live generation");
    await new Promise<void>(resolve => { shell.lock.close(() => { resolve(); }); });
    assert.equal(await build(building, held), b);
    assert.equal(existsSync(a), false, "the generation goes once no profile runs");
    assert.ok(launches(join(target, b)));
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});
