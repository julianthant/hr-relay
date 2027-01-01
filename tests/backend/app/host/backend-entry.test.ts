import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { BACKEND_BUNDLE, BACKEND_ENTRIES, backendEntry, isBackendEntrypoint, workerExecArgv } from "../../../../src/backend/app/host/backend-entry.js";

const ROOT = new URL("../../../../", import.meta.url);

it("starts a source run's entries from their TypeScript source, whichever sibling URL names them", () => {
  assert.equal(BACKEND_BUNDLE, false);
  for (const source of Object.values(BACKEND_ENTRIES)) {
    const expected = new URL(source, ROOT).href;
    assert.ok(existsSync(fileURLToPath(expected)), source);
    assert.equal(backendEntry(new URL(source, ROOT)).href, expected);
    assert.equal(backendEntry(new URL(source.replace(/\.ts$/u, ".js"), ROOT)).href, expected);
  }
});

it("refuses a module that is not a registered entry, including a same-named file elsewhere", () => {
  assert.throws(() => backendEntry(new URL("src/cli.ts", ROOT)), /relay-backend-entry-unregistered/u);
  assert.throws(() => backendEntry(new URL("tests/relay.ts", ROOT)), /relay-backend-entry-unregistered/u);
  assert.equal(isBackendEntrypoint(new URL("scripts/dev/relay.ts", ROOT).href), false);
});

it("hands a child the parent's export conditions and the tsx loader by absolute URL", () => {
  const argv = workerExecArgv(["--conditions", "development", "--conditions=node", "--require", "x.cjs"]);
  assert.deepEqual(argv.slice(0, 3), ["--conditions=development", "--conditions=node", "--import"]);
  assert.match(argv[3] ?? "", /^file:\/\/.*\/tsx\//u);
  assert.equal(argv.length, 4);
});

it("starts a child through the loader file its parent runs on and keeps tsx for every other import", () => {
  const loader = "file:///private/loader.mjs";
  assert.deepEqual(workerExecArgv(["--conditions=development", "--import", loader, "--import", "file:///private/probe.mjs"]),
    ["--conditions=development", "--import", loader]);
  for (const first of ["tsx", "data:text/javascript,0"]) {
    assert.match(workerExecArgv(["--import", first, "--import", loader])[1] ?? "", /^file:\/\/.*\/tsx\//u);
  }
});
