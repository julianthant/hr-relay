import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, it } from "vitest";
import { createServer } from "node:net";
import { BACKEND_BUILD_DIR, BACKEND_ENTRIES } from "../../../src/backend/app/host/backend-entry.js";
import { buildBackend, buildRelay } from "../../../scripts/build/backend.js";

// Inside the checkout, so the bundles resolve packages from its node_modules as dist/backend does.
const cache = fileURLToPath(new URL("../../../node_modules/.cache/relay/", import.meta.url));
mkdirSync(cache, { recursive: true });
const outdir = mkdtempSync(join(cache, "backend-build-test-"));
afterAll(() => { rmSync(outdir, { recursive: true, force: true }); });

it("emits one runnable bundle per entry that loads without tsx and keeps source locations", { timeout: 120_000 }, async () => {
  await buildBackend(outdir);
  const entries = Object.keys(BACKEND_ENTRIES).map(name => `${name}.js`).sort();
  assert.deepEqual(readdirSync(outdir).sort(), [...entries, "app"].sort());
  assert.deepEqual(readdirSync(join(outdir, "app")).sort(), entries);
  assert.match(readFileSync(join(outdir, "relay.js"), "utf8"), /enableCompileCache\([\s\S]*await import\("\.\/app\/relay\.js"\);/u);
  const bundle = readFileSync(join(outdir, "app", "secure-env-bootstrap.js"), "utf8");
  assert.doesNotMatch(bundle, /import\.meta\.resolve\(\s*["']\./u, "relative resolves point at source");
  for (const name of Object.keys(BACKEND_ENTRIES)) {
    // Importing (not starting) an entry proves its module graph loads under plain node with no loader.
    const loaded = spawnSync(process.execPath, ["--input-type=module", "--eval", `await import(${JSON.stringify(pathToFileURL(join(outdir, `${name}.js`)).href)});`],
      { cwd: tmpdir(), encoding: "utf8" });
    assert.equal(loaded.status, 0, `${name}: ${loaded.stderr}`);
  }
  const files = () => readdirSync(outdir, { recursive: true, encoding: "utf8" }).sort()
    .map(name => [name, statSync(join(outdir, name)).isDirectory() ? "" : readFileSync(join(outdir, name), "utf8")]);
  const before = files();
  const identity = () => readdirSync(outdir, { recursive: true, encoding: "utf8" }).map(name => statSync(join(outdir, name), { bigint: true }).ino).join();
  const published = identity();
  await buildBackend(outdir);
  assert.deepEqual(files(), before, "the build is deterministic");
  assert.equal(identity(), published, "a folder that already holds the build is left alone");
});

it("publishes a changed build as one whole folder and writes nothing through an alias while the bind is held", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(cache, "backend-publish-test-"));
  const holder = createServer();
  await new Promise<void>(resolve => { holder.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve); });
  const address = holder.address();
  assert.ok(address !== null && typeof address !== "string");
  const relay = (target: string) => buildRelay({ bind: holder, lockPort: address.port, outdir: target, write: () => undefined });
  const tree = (path: string) => existsSync(path) ? readdirSync(path, { recursive: true, encoding: "utf8" }).sort().join() : undefined;
  const shared = tree(BACKEND_BUILD_DIR);
  try {
    // An incompatible earlier publication: a stale launcher, a file no build emits, and what an interrupted build left beside it.
    const target = join(root, "bundle");
    mkdirSync(join(target, "app"), { recursive: true });
    writeFileSync(join(target, "relay.js"), "throw new Error('fixture-incompatible-launcher');\n");
    writeFileSync(join(target, "app", "relay.js"), "throw new Error('fixture-incompatible-launcher');\n");
    writeFileSync(join(target, "app", "gone.js"), "");
    mkdirSync(join(root, "bundle.interrupted.next"));
    const before = statSync(target).ino;
    await relay(target);
    assert.notEqual(statSync(target).ino, before, "the published folder is a new one, renamed into place");
    assert.deepEqual(readdirSync(root), ["bundle"], "no staging or retired folder stays");
    assert.deepEqual(readdirSync(join(target, "app")).sort(), Object.keys(BACKEND_ENTRIES).map(name => `${name}.js`).sort());
    assert.doesNotMatch(readFileSync(join(target, "app", "relay.js"), "utf8"), /fixture-incompatible-launcher/u);

    // Aliases: the output itself, its app folder, and a private folder that is really the shared tree.
    const real = join(root, "real"), alias = join(root, "alias"), aliasedApp = join(root, "aliased-app"), sharedAlias = join(root, "shared-alias");
    mkdirSync(join(real, "app"), { recursive: true });
    writeFileSync(join(real, "app", "keep"), "keep");
    symlinkSync(real, alias, "junction");
    mkdirSync(aliasedApp);
    symlinkSync(join(real, "app"), join(aliasedApp, "app"), "junction");
    symlinkSync(BACKEND_BUILD_DIR, sharedAlias, "junction");
    await assert.rejects(relay(alias), /relay-build-output-aliased/u);
    await assert.rejects(relay(aliasedApp), /relay-build-output-aliased/u);
    await assert.rejects(buildBackend(aliasedApp), /relay-build-output-aliased/u);
    // The link resolves to the shared tree when that is built, and is refused as a bare alias when it is not.
    await assert.rejects(buildBackend(sharedAlias), /relay-shared-bundle-build-unbound|relay-build-output-aliased/u);
    await assert.rejects(buildBackend(join(sharedAlias, "app")), /relay-shared-bundle-build-unbound|relay-build-output-aliased/u);
    assert.deepEqual(readdirSync(join(real, "app")), ["keep"]);
    assert.deepEqual(readdirSync(real), ["app"]);
    assert.equal(tree(BACKEND_BUILD_DIR), shared, "the shared tree is untouched");
    assert.deepEqual(readdirSync(root).sort(), ["alias", "aliased-app", "bundle", "real", "shared-alias"]);
  } finally {
    holder.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("builds the shared bundles only while holding the profile bind", { timeout: 120_000 }, async () => {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const address = probe.address(); probe.close(); if (address === null || typeof address === "string") reject(new Error("probe")); else resolve(address.port); });
  });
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
    assert.ok(readdirSync(target).includes("relay.js"));
  } finally {
    if (holder.listening) holder.close();
    other.close();
    rmSync(target, { recursive: true, force: true });
  }
});
