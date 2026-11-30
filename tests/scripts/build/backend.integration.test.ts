import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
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

function copyPackagedFastDuo(resources: string): void {
  const target = join(resources, "fast-duo");
  mkdirSync(target, { recursive: true });
  for (const name of ["workflow-manifest.json", "relay-manifest.json", "LICENSE", "THIRD_PARTY_NOTICES.md", "src"]) {
    cpSync(join("fast-duo", name), join(target, name), { recursive: true });
  }
}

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
  copyPackagedFastDuo(resources);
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

it.skipIf(process.platform === "win32")("stages foreign-owned packaged Fast Duo resources with verified bytes and private output", { timeout: 120_000 }, async () => {
  const resources = join(outdir, "staged-duo");
  copyPackagedFastDuo(resources);
  await buildBackend(join(resources, "dist", "backend"), { extension: "src/backend/runtime/browser/fast-duo-extension.ts" }, undefined, resources);
  const installed = join(outdir, "installed-duo");
  renameSync(resources, installed);
  const entry = pathToFileURL(join(installed, "dist", "backend", "app", "extension.js")).href;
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
