import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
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
  await buildBackend(outdir);
  assert.deepEqual(files(), before, "the build is deterministic");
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
