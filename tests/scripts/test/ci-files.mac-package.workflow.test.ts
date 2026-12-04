import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const workflow = readFileSync(new URL("../../../.github/workflows/development.yml", import.meta.url), "utf8");
const gate = workflow.split("\n  development:\n")[1];
assert.ok(gate, "Missing Development gate");
const mac = workflow.match(/^ {2}mac-package:\n([\s\S]+?)^ {2}development:\n/mu)?.[1];
assert.ok(mac, "Missing macOS package job");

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
  expect(mac).toContain("needs: package-paths");
  expect(mac).toContain("if: needs.package-paths.outputs.changed == 'true'");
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

it.each([
  { paths: "success", changed: "true", mac: "success", accepted: true },
  { paths: "success", changed: "false", mac: "skipped", accepted: true },
  { paths: "success", changed: "true", mac: "failure", accepted: false },
  { paths: "success", changed: "true", mac: "cancelled", accepted: false },
  { paths: "success", changed: "true", mac: "skipped", accepted: false },
  { paths: "success", changed: "true", mac: "", accepted: false },
  { paths: "success", changed: "false", mac: "success", accepted: false },
  { paths: "success", changed: "", mac: "skipped", accepted: false },
  { paths: "failure", changed: "false", mac: "skipped", accepted: false },
])("checks packaging path result $paths, filter $changed and macOS result $mac", ({ paths, changed, mac, accepted }) => {
  expect(gate).toContain("PACKAGE_PATHS_RESULT: ${{ needs.package-paths.result }}");
  expect(gate).toContain("PACKAGE_CHANGED: ${{ needs.package-paths.outputs.changed }}");
  expect(gate).toContain("MAC_PACKAGE_RESULT: ${{ needs.mac-package.result }}");
  const script = gate.match(/^ {8}run: \|\n((?: {10}[^\n]*\n)+)/mu)?.[1];
  assert.ok(script, "Missing Development proof command");
  // The shared workflow tests exercise the Node verifier. This test supplies a passing shared proof.
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `node() { return 0; }\n${script}`], {
    env: { ...process.env, CHECKS_RESULT: "success", PACKAGE_PATHS_RESULT: paths, PACKAGE_CHANGED: changed, MAC_PACKAGE_RESULT: mac },
    encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
});
