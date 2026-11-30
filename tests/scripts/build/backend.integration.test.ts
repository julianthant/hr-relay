import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, it } from "vitest";
import { BACKEND_ENTRIES } from "../../../src/backend/app/host/backend-entry.js";
import { buildBackend } from "../../../scripts/build/backend.js";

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

it("loads the runtime registry after relocating the resource root without creating a compile cache", { timeout: 120_000 }, async () => {
  const resources = join(outdir, "staged");
  const packagedBackend = join(resources, "dist", "backend");
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  mkdirSync(join(resources, "config"), { recursive: true });
  for (const file of ["package.json", "config/test-data.json"]) copyFileSync(join(repo, file), join(resources, file));
  await buildBackend(packagedBackend, { "test-data": "src/backend/app/registries/test-data.ts" }, undefined, resources);
  const installed = join(outdir, "installed");
  renameSync(resources, installed);
  const entry = pathToFileURL(join(installed, "dist", "backend", "test-data.js")).href;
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
