import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { productionWorkerLaunch } from "../../../src/backend/app/composition/dashboard/worker-process.js";
import { BUILD_ID_MANIFEST, BuildIdError, bundleBuildManifest, captureBuildId, computeBuildId, currentBuildId, packageOfSpecifier, PARENT_BUILD_ID_ENV, runtimeBuildIsCurrent, runtimeLockEntries } from "../../../src/backend/runtime/build-id.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

type LockPackages = Record<string, Record<string, unknown>>;
const LOCK: LockPackages = {
  "": { name: "fixture" },
  "node_modules/zod": { version: "4.0.0", integrity: "sha512-zod" },
  "node_modules/hono": { version: "4.0.0", integrity: "sha512-hono" },
  "node_modules/react": { version: "19.0.0", integrity: "sha512-react" },
  "node_modules/tsx": { version: "4.0.0", integrity: "sha512-tsx", dependencies: { esbuild: "0.25.0" } },
  "node_modules/esbuild": { version: "0.25.0", integrity: "sha512-esbuild", optionalDependencies: { "@esbuild/win32-x64": "0.25.0", "@esbuild/sunos-x64": "0.25.0" } },
  "node_modules/@esbuild/win32-x64": { version: "0.25.0", integrity: "sha512-esbuild-win", os: ["win32"], cpu: ["x64"] },
  "node_modules/@napi-rs/keyring": { version: "2.1.0", integrity: "sha512-keyring", optionalDependencies: { "@napi-rs/keyring-win32-x64-msvc": "2.1.0" } },
  "node_modules/@napi-rs/keyring-win32-x64-msvc": { version: "2.1.0", integrity: "sha512-keyring-win", os: ["win32"] },
  "node_modules/pdf-lib": { version: "1.0.0", integrity: "sha512-pdf", dependencies: { tslib: "1.0.0" } },
  "node_modules/pdf-lib/node_modules/tslib": { version: "1.0.0", integrity: "sha512-nested-tslib" },
  "node_modules/tslib": { version: "2.0.0", integrity: "sha512-root-tslib" },
};

function fixtureTree(packages: LockPackages = LOCK): string {
  const root = mkdtempSync(join(tmpdir(), "relay-build-id-"));
  roots.push(root);
  for (const directory of ["src/backend/systems/x", "src/workflow-kit", "src/workflows", "src/models", "src/rules", "src/dashboard"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  writeFileSync(join(root, "src/cli.ts"), 'import { z } from "zod";\n');
  writeFileSync(join(root, "src/backend/systems/x/task.ts"), [
    'import { Hono } from "hono";',
    'import { readFileSync } from "node:fs";',
    'import path from "path";',
    'const keyring = await import("@napi-rs/keyring");',
    'export { PDFDocument } from "pdf-lib/cjs";',
    "ObjC.import('AppKit');",
    'const row = ["from", "report.from"];',
  ].join("\n"));
  writeFileSync(join(root, "src/dashboard/app.tsx"), 'import React from "react";\n');
  writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
  return root;
}

function withLock(root: string, packages: LockPackages): string {
  const copy = mkdtempSync(join(tmpdir(), "relay-build-id-"));
  roots.push(copy);
  cpSync(root, copy, { recursive: true });
  writeFileSync(join(copy, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
  return copy;
}

describe("app build id", () => {
  it("reads each worker input once per fresh fingerprint and refuses invalid replacements", () => {
    const packages = { "node_modules/tsx": { version: "1" }, "node_modules/zod": { version: "2" } };
    const root = fixtureTree(packages);
    const task = "src/backend/systems/x/task.ts";
    const cli = "src/cli.ts";
    const data = "src/models/data.bin";
    const bytes = Buffer.from('import "ignored";\r\n\xff\0', "latin1");
    const text = "export const value = 1;\r\n";
    writeFileSync(join(root, task), text);
    writeFileSync(join(root, data), bytes);
    const sha = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
    const sources = sha([
      task + "\0" + sha(text),
      cli + "\0" + sha('import { z } from "zod";\n'),
      data + "\0" + sha(bytes),
      "",
    ].join("\n"));
    const expected = sha(JSON.stringify({
      kind: "relay-build-id", version: 1, node: process.version, sources,
      dependencies: [
        { path: "node_modules/tsx", version: "1", integrity: null, os: null, cpu: null },
        { path: "node_modules/zod", version: "2", integrity: null, os: null, cpu: null },
      ],
    }));
    const read = vi.spyOn(fs, "readFileSync");
    try {
      syncBuiltinESMExports();
      for (let pass = 0; pass < 2; pass++) {
        read.mockClear();
        assert.equal(computeBuildId(root), expected);
        assert.deepEqual(read.mock.calls.map(([file]) => file), [task, cli, data, "package-lock.json"].map(file => join(root, file)));
      }
    } finally {
      read.mockRestore();
      syncBuiltinESMExports();
    }
    writeFileSync(join(root, task), "export const value = 2;\r\n");
    const edited = computeBuildId(root);
    assert.notEqual(edited, expected);
    packages["node_modules/zod"].version = "3";
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
    assert.notEqual(computeBuildId(root), edited);
    writeFileSync(join(root, task), 'import "unlisted";\n');
    assert.throws(() => computeBuildId(root), /relay-build-id-dependency-unresolved: unlisted/u);
    writeFileSync(join(root, task), text);
    symlinkSync(join(root, "src/dashboard"), join(root, "src/models/link"), "junction");
    assert.throws(() => computeBuildId(root), /relay-build-id-unavailable: build input contains an unsafe entry: link/u);
    rmSync(join(root, "src/models/link"));
    rmSync(join(root, cli));
    assert.throws(() => computeBuildId(root), /relay-build-id-unavailable: src\/cli\.ts is missing/u);
  });

  it("covers worker code and its runtime dependency graph, not frontend code", () => {
    const root = fixtureTree();
    const id = computeBuildId(root, "v26.0.0");
    writeFileSync(join(root, "src/dashboard/app.tsx"), 'import React from "react";\nexport const edited = true;\n');
    assert.equal(computeBuildId(root, "v26.0.0"), id, "a dashboard edit must not move the build id");
    assert.equal(computeBuildId(withLock(root, { ...LOCK, "node_modules/react": { version: "19.1.0", integrity: "sha512-react-2" } }), "v26.0.0"), id,
      "a frontend-only package change must not move the build id");
    writeFileSync(join(root, "src/backend/systems/x/other.ts"), "export const changed = 1;\n");
    assert.notEqual(computeBuildId(root, "v26.0.0"), id, "a worker-code edit moves the build id");
    assert.notEqual(computeBuildId(fixtureTree(), "v26.1.0"), id, "a Node version change moves the build id");
  });

  it("moves when only a reachable native optional entry changes", () => {
    const root = fixtureTree();
    const id = computeBuildId(root, "v26.0.0");
    for (const path of ["node_modules/@napi-rs/keyring-win32-x64-msvc", "node_modules/@esbuild/win32-x64", "node_modules/pdf-lib/node_modules/tslib"]) {
      assert.notEqual(computeBuildId(withLock(root, { ...LOCK, [path]: { ...LOCK[path], integrity: "sha512-changed" } }), "v26.0.0"), id, path);
    }
    assert.equal(computeBuildId(withLock(root, { ...LOCK, "node_modules/tslib": { version: "2.0.1", integrity: "sha512-other" } }), "v26.0.0"), id,
      "the nested copy, not the root copy, is the one pdf-lib loads");
  });

  it("selects nested entries first and skips unrecorded optional platforms", () => {
    const lock = { packages: LOCK as never };
    const selected = [...runtimeLockEntries(lock, ["pdf-lib", "tsx", "@napi-rs/keyring"]).keys()].sort();
    assert.deepEqual(selected, ["node_modules/@esbuild/win32-x64", "node_modules/@napi-rs/keyring", "node_modules/@napi-rs/keyring-win32-x64-msvc",
      "node_modules/esbuild", "node_modules/pdf-lib", "node_modules/pdf-lib/node_modules/tslib", "node_modules/tsx"]);
  });

  it("fails by name on an unresolved dependency, an unclassifiable specifier or missing sources", () => {
    const { "node_modules/hono": _hono, ...withoutHono } = LOCK;
    assert.throws(() => computeBuildId(withLock(fixtureTree(), withoutHono)),
      (error: unknown) => error instanceof BuildIdError && error.code === "relay-build-id-dependency-unresolved");
    const { "node_modules/tslib": _root, "node_modules/pdf-lib/node_modules/tslib": _nested, ...withoutTslib } = LOCK;
    assert.throws(() => runtimeLockEntries({ packages: withoutTslib }, ["pdf-lib"]), /tslib \(needed by node_modules\/pdf-lib\) has no lock entry/u);
    assert.throws(() => packageOfSpecifier("virtual:module"), (error: unknown) => error instanceof BuildIdError && error.code === "relay-build-id-dependency-unresolved");
    const root = fixtureTree();
    rmSync(join(root, "src/workflows"), { recursive: true });
    assert.throws(() => computeBuildId(root), (error: unknown) => error instanceof BuildIdError && error.code === "relay-build-id-unavailable");
  });

  it("names a bundled run by its generation, its imported packages' lock entries and Node, never by source", () => {
    const root = fixtureTree();
    const bundle = (lockRoot: string, text: string) => {
      const outputs = new Map([["app/secure-env-bootstrap.js", Buffer.from(text)], ["secure-env-bootstrap.js", Buffer.from('await import("./app/secure-env-bootstrap.js");\n')]]);
      const manifest = bundleBuildManifest(lockRoot, outputs);
      const name = createHash("sha256").update(text).update(manifest).digest("hex");
      const generation = join(root, "dist/backend", name);
      mkdirSync(generation, { recursive: true });
      writeFileSync(join(generation, BUILD_ID_MANIFEST), manifest);
      return generation;
    };
    const built = bundle(root, 'import { z } from "zod";\nexport const built = 1;\n');
    const id = computeBuildId(root, "v26.0.0", true, built);
    assert.notEqual(id, computeBuildId(root, "v26.0.0", false), "a bundled run names different bytes than a source run");
    writeFileSync(join(root, "src/backend/systems/x/other.ts"), "export const changed = 1;\n");
    assert.equal(computeBuildId(root, "v26.0.0", true, built), id, "a source edit leaves the running bundle's id until it is rebuilt");
    const changedLoader = withLock(root, { ...LOCK, "node_modules/tsx": { ...LOCK["node_modules/tsx"], integrity: "sha512-tsx-2" } });
    assert.notEqual(computeBuildId(changedLoader, "v26.0.0", false), computeBuildId(root, "v26.0.0", false), "the source loader's lock entry moves the source build id");
    assert.equal(bundle(changedLoader, 'import { z } from "zod";\nexport const built = 1;\n'), built,
      "a bundled run loads no tsx");
    assert.notEqual(computeBuildId(root, "v26.0.0", true, bundle(root, 'import { z } from "zod";\nexport const built = 2;\n')), id, "a changed bundle moves the build id");
    assert.notEqual(computeBuildId(root, "v26.1.0", true, built), id, "another Node moves the build id");
    const hono = bundle(root, 'import { Hono } from "hono";\nexport const built = 1;\n');
    assert.equal(bundle(withLock(root, { ...LOCK, "node_modules/hono": { version: "4.1.0", integrity: "sha512-hono-2" } }), 'import { Hono } from "hono";\nexport const built = 1;\n'), hono,
      "a lock change after the build leaves the generation's bytes");
    assert.notEqual(computeBuildId(withLock(root, { ...LOCK, "node_modules/hono": { version: "4.1.0", integrity: "sha512-hono-2" } }), "v26.0.0", true, hono),
      computeBuildId(root, "v26.0.0", true, hono), "a changed lock entry for an imported package moves the id of the same generation");
    assert.equal(computeBuildId(withLock(root, { ...LOCK, "node_modules/react": { version: "19.1.0", integrity: "sha512-react-2" } }), "v26.0.0", true, hono),
      computeBuildId(root, "v26.0.0", true, hono), "a lock entry the bundle does not import leaves the id");
    assert.throws(() => bundleBuildManifest(root, new Map([["app/x.js", Buffer.from("await import(name);\n")]])),
      (error: unknown) => error instanceof BuildIdError && error.code === "relay-build-id-dependency-unresolved");
    const unavailable = (error: unknown) => error instanceof BuildIdError && error.code === "relay-build-id-unavailable";
    assert.throws(() => computeBuildId(root, "v26.0.0", true, undefined), unavailable);
    assert.throws(() => computeBuildId(root, "v26.0.0", true, join(root, "dist/backend")), unavailable);
    rmSync(join(built, BUILD_ID_MANIFEST));
    assert.throws(() => computeBuildId(root, "v26.0.0", true, built), unavailable);
  });

  it("turns a running bundle stale when an npm ci changes a lock entry it imports", () => {
    const root = fixtureTree();
    const text = 'import { Hono } from "hono";\nexport const built = 1;\n';
    const manifest = bundleBuildManifest(root, new Map([["app/relay.js", Buffer.from(text)]]));
    const generation = join(root, "dist/backend", createHash("sha256").update(text).update(manifest).digest("hex"));
    mkdirSync(generation, { recursive: true });
    writeFileSync(join(generation, BUILD_ID_MANIFEST), manifest);
    const captured = computeBuildId(root, process.version, true, generation);
    assert.equal(runtimeBuildIsCurrent(captured, root, true, generation), true);
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { ...LOCK, "node_modules/hono": { version: "4.1.0", integrity: "sha512-hono-2" } } }));
    assert.equal(runtimeBuildIsCurrent(captured, root, true, generation), false);
  });

  it("hands workers the parent's build id outside the environment allowlist", () => {
    const launch = productionWorkerLaunch("/repo", { PATH: "/usr/bin", RELAY_UNLISTED: "dropped", [PARENT_BUILD_ID_ENV]: "0".repeat(64) });
    assert.equal(launch.environment[PARENT_BUILD_ID_ENV], currentBuildId());
    assert.equal(launch.environment.RELAY_UNLISTED, undefined);
  });

  it("refuses a worker whose build differs from its parent", () => {
    const own = captureBuildId({});
    assert.equal(captureBuildId({ [PARENT_BUILD_ID_ENV]: own }), own);
    assert.throws(() => captureBuildId({ [PARENT_BUILD_ID_ENV]: "0".repeat(64) }),
      (error: unknown) => error instanceof BuildIdError && error.code === "relay-build-changed-under-running-app");
  });
});
