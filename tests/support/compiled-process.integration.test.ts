import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { it, onTestFinished } from "vitest";
import { testProcessImport } from "./compiled-process.js";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "compiled-child-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, ["--import", testProcessImport(), ...args], { cwd: root, encoding: "utf8", env: {} });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { root, run };
}

function observeCache(source: string, state: "refused" | "cold" | "warm") {
  const hash = createHash("sha256").update("ts").update("\0").update(readFileSync(source)).digest("hex");
  const compiled = join(dirname(realpathSync(fileURLToPath(testProcessImport()))), `${hash}.js`);
  const observer = join(dirname(source), "observe-cache.mjs");
  writeFileSync(observer, `import assert from "node:assert/strict";
    import fs from "node:fs";
    import { createRequire, syncBuiltinESMExports } from "node:module";
    const compiled = ${JSON.stringify(compiled)};
    const source = ${JSON.stringify(pathToFileURL(source).href)};
    const state = ${JSON.stringify(state)};
    const events = [];
    const { existsSync, readFileSync } = fs;
    let failure;
    fs.existsSync = (path) => {
      if (path === compiled) events.push("probe");
      return existsSync(path);
    };
    fs.readFileSync = (path, ...args) => {
      if (path === compiled && failure) {
        events.push("denied");
        throw failure;
      }
      if (path === compiled) events.push("read");
      const bytes = readFileSync(path, ...args);
      if (path?.href === source) events.push("source");
      if (path === compiled) events.push("hit");
      return bytes;
    };
    syncBuiltinESMExports();
    if (state === "warm") {
      failure = Object.assign(new Error("denied"), { code: "EACCES", path: compiled, syscall: "open" });
      assert.throws(() => createRequire(import.meta.url)("./denied.ts"), error => error === failure);
      assert.deepEqual(events.splice(0), ["denied"]);
      failure = undefined;
    }
    process.on("exit", () => {
      if (state === "refused") fs.writeSync(1, JSON.stringify(events));
      else assert.deepEqual(events, state === "cold" ? ["source", "read", "read", "hit"] : ["source", "read", "hit"]);
    });`);
  return observer;
}

it("loads precompiled dependencies without rebuilding and preserves module paths and direct argv", () => {
  const { root, run } = fixture();
  const path = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
  const refuseCompiler = join(root, "refuse-transpilation.mjs");
  writeFileSync(refuseCompiler, `import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier === "esbuild" && context.parentURL?.endsWith("/test-process-loader.mjs")) throw new Error("warm-child-requested-transpiler");
      return nextResolve(specifier, context);
    } });`);
  assert.equal(run("--import", refuseCompiler, path), "");
  const entry = join(root, "entry.ts");
  writeFileSync(entry, `const value: number = 42;
export const id = ${JSON.stringify(root)};
process.stdout.write(JSON.stringify([value, import.meta.url, import.meta.dirname, process.argv[1]]));`);
  const cold = spawnSync(process.execPath, [
    "--import", testProcessImport(), "--import", refuseCompiler, "--import", observeCache(entry, "refused"), entry,
  ], { encoding: "utf8", env: {} });
  assert.notEqual(cold.status, 0);
  assert.match(cold.stderr, /warm-child-requested-transpiler/u);
  assert.deepEqual(JSON.parse(cold.stdout), ["source", "read"]);
  assert.deepEqual(JSON.parse(run("--import", observeCache(entry, "cold"), entry)), [42, pathToFileURL(entry).href, root, entry]);
  writeFileSync(join(root, "denied.ts"), readFileSync(entry));
  assert.deepEqual(JSON.parse(run("--import", refuseCompiler, "--import", observeCache(entry, "warm"), entry)), [42, pathToFileURL(entry).href, root, entry]);
});

it("invalidates changed entry and dependency bytes, including copies and .js-to-.ts imports", () => {
  const { root, run } = fixture();
  const dependency = join(root, "dependency.ts"), entry = join(root, "entry.ts");
  writeFileSync(dependency, `export const value: number = 1;
export const id = ${JSON.stringify(root)};`);
  writeFileSync(entry, "import { value } from './dependency.js'; process.stdout.write(String(value));");
  assert.equal(run(entry), "1");
  writeFileSync(dependency, `export const value: number = 2;
export const id = ${JSON.stringify(root)};`);
  assert.equal(run("--import", observeCache(dependency, "cold"), entry), "2");
  const copy = join(root, "copy.ts");
  writeFileSync(copy, readFileSync(entry));
  assert.equal(run(copy), "2");
  writeFileSync(entry, "enum State { Ready = 3 }; process.stdout.write(String(State.Ready));");
  assert.equal(run(entry), "3");
  rmSync(dependency);
  writeFileSync(join(root, "dependency.tsx"), "export const value: number = 4;");
  writeFileSync(entry, `import { value } from ${JSON.stringify(join(root, "dependency.js"))}; process.stdout.write(String(value));`);
  assert.equal(run(entry), "4");
  const ts = join(root, "tag.ts"), tsx = join(root, "tag.tsx");
  const tagged = "`value`; function x() { process.stdout.write('tagged'); }";
  writeFileSync(ts, `x${tagged}`);
  writeFileSync(tsx, tagged);
  assert.equal(run(ts), "tagged");
  assert.equal(run(tsx), "");
});

it("preserves explicit source syntax and missing-import failures", () => {
  const { root } = fixture();
  const path = join(root, "broken.ts");
  for (const source of ["const invalid: = ;", "import './absent.js';"]) {
    writeFileSync(path, source);
    const result = spawnSync(process.execPath, ["--import", testProcessImport(), path], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Transform failed|ERR_MODULE_NOT_FOUND/u);
  }
});
