import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const workflow = readFileSync(new URL("../../../.github/workflows/development.yml", import.meta.url), "utf8");
const gate = workflow.split("\n  development:\n")[1];
assert.ok(gate, "Missing Development gate");
const mac = workflow.match(/^ {2}mac-package:\n([\s\S]+?)^ {2}mac-update-pair:\n/mu)?.[1];
assert.ok(mac, "Missing macOS package job");
const pair = workflow.match(/^ {2}mac-update-pair:\n([\s\S]+?)^ {2}development:\n/mu)?.[1];
assert.ok(pair, "Missing macOS update pair job");

it("selects the macOS package proof only for packaging paths on task pushes", () => {
  const paths = workflow.match(/^ {2}package-paths:\n([\s\S]+?)^ {2}mac-package:\n/mu)?.[1];
  assert.ok(paths, "Missing package path job");
  expect(paths).toContain("if: startsWith(github.ref_name, 'task/')");
  expect(paths).toContain("base: development");
  expect(paths).toContain("changed: ${{ steps.filter.outputs.packaging }}");
  const filter = paths.match(/^ {12}packaging:\n((?: {14}- '[^'\n]+'\n)+)/mu)?.[1];
  assert.ok(filter, "Missing packaging filter");
  expect([...filter.matchAll(/- '([^']+)'/gu)].map(([, pattern]) => pattern)).toEqual([
    "electron/**", "scripts/build/**", "package.json", "package-lock.json", "tests/electron/**",
  ]);
  for (const job of [mac, pair]) {
    expect(job).toContain("needs: package-paths");
    expect(job).toContain("if: needs.package-paths.outputs.changed == 'true'");
  }
});

it("uploads one arm64 update pair built on a native macOS runner", () => {
  expect(pair).toContain("runs-on: macos-26\n");
  expect(pair).toContain("run: npm run app:package:mac:update-pair");
  expect(pair).toContain("name: mac-update-pair-arm64");
  expect(pair).toContain("path: dist/mac-update-pair/");
  expect(pair).toContain("if-no-files-found: error");
});

it("builds and verifies each package on a native macOS runner", () => {
  expect(mac).toContain("runs-on: ${{ matrix.runner }}");
  const runners = [...mac.matchAll(/^ {10}- arch: (\S+)\n {12}runner: (\S+)$/gmu)].map(([, arch, runner]) => [arch, runner]);
  expect(runners).toEqual([["arm64", "macos-26"], ["x64", "macos-26-intel"]]);
  expect(mac).toContain("PACKAGE_ARCH: ${{ matrix.arch }}");
  expect(mac).toContain('npm run app:package:mac -- "$PACKAGE_ARCH"');
  expect(mac).toContain('hdiutil verify "${package}.dmg"');
  expect(mac).toContain('node tests/electron/mac-package-proof.mjs "$proof_root/Relay.app" "$PACKAGE_ARCH"');
});

it.each(["success", "failure", "cancelled", "skipped", "missing"])("requires the red-on-base gate result %s", proof => {
  const script = gate.match(/^ {8}run: \|\n((?: {10}[^\n]*\n)+)/mu)?.[1];
  assert.ok(script, "Missing Development proof command");
  const execution = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `node() { return 0; }\n${script}`], {
    env: { ...process.env, CHECKS_RESULT: "success", PACKAGE_PATHS_RESULT: "success", PACKAGE_CHANGED: "false",
      MAC_PACKAGE_RESULT: "skipped", MAC_UPDATE_PAIR_RESULT: "skipped",
      RESULTS: JSON.stringify(proof === "missing" ? {} : { "red-on-base": { result: proof } }) },
    encoding: "utf8",
  });
  expect(execution.error).toBeUndefined();
  expect(execution.status, execution.stderr).toBe(proof === "success" ? 0 : 1);
});

it.each([
  { paths: "success", changed: "true", mac: "success", pair: "success", accepted: true },
  { paths: "success", changed: "false", mac: "skipped", pair: "skipped", accepted: true },
  { paths: "success", changed: "true", mac: "failure", pair: "success", accepted: false },
  { paths: "success", changed: "true", mac: "cancelled", pair: "success", accepted: false },
  { paths: "success", changed: "true", mac: "skipped", pair: "success", accepted: false },
  { paths: "success", changed: "true", mac: "", pair: "success", accepted: false },
  { paths: "success", changed: "true", mac: "success", pair: "failure", accepted: false },
  { paths: "success", changed: "true", mac: "success", pair: "skipped", accepted: false },
  { paths: "success", changed: "false", mac: "skipped", pair: "success", accepted: false },
  { paths: "success", changed: "false", mac: "success", pair: "skipped", accepted: false },
  { paths: "success", changed: "", mac: "skipped", pair: "skipped", accepted: false },
  { paths: "failure", changed: "false", mac: "skipped", pair: "skipped", accepted: false },
])("checks packaging path result $paths, filter $changed, macOS result $mac and pair result $pair", ({
  paths, changed, mac, pair, accepted,
}) => {
  expect(gate).toContain("PACKAGE_PATHS_RESULT: ${{ needs.package-paths.result }}");
  expect(gate).toContain("PACKAGE_CHANGED: ${{ needs.package-paths.outputs.changed }}");
  expect(gate).toContain("MAC_PACKAGE_RESULT: ${{ needs.mac-package.result }}");
  expect(gate).toContain("MAC_UPDATE_PAIR_RESULT: ${{ needs.mac-update-pair.result }}");
  const script = gate.match(/^ {8}run: \|\n((?: {10}[^\n]*\n)+)/mu)?.[1];
  assert.ok(script, "Missing Development proof command");
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `node() { return 0; }\n${script}`], {
    env: { ...process.env, CHECKS_RESULT: "success", RESULTS: '{"red-on-base":{"result":"success"}}',
      PACKAGE_PATHS_RESULT: paths, PACKAGE_CHANGED: changed, MAC_PACKAGE_RESULT: mac,
      MAC_UPDATE_PAIR_RESULT: pair },
    encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
});
