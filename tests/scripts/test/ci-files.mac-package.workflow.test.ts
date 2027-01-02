import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { BACKEND_ENTRIES } from "../../../src/backend/app/host/backend-entry.js";
import { expression, job, planFor, summary } from "../../support/helpers/scripts/workflow-steps.js";

const workflow = readFileSync(new URL("../../../.github/workflows/development.yml", import.meta.url), "utf8");
const gate = job(workflow, "development").split("      - name: Require every fast proof\n")[1];
assert.ok(gate, "Missing Development gate");
const mac = workflow.match(/^ {2}mac-package:\n([\s\S]+?)^ {2}mac-update-pair:\n/mu)?.[1];
assert.ok(mac, "Missing macOS package job");
const pair = workflow.match(/^ {2}mac-update-pair:\n([\s\S]+?)^ {2}development:\n/mu)?.[1];
assert.ok(pair, "Missing macOS update pair job");

it("selects the macOS package proof only for packaging paths on task pushes", () => {
  const paths = workflow.match(/^ {2}changes:\n([\s\S]+?)^ {2}mac-package:\n/mu)?.[1];
  assert.ok(paths, "Missing package path job");
  expect(paths).toContain("if: startsWith(github.ref_name, 'task/')");
  expect(paths).toContain("base: ${{ steps.merge.outputs.development }}");
  expect(paths).toContain("ref: ${{ steps.merge.outputs.merged }}");
  expect(paths).toContain("changed: ${{ !startsWith(github.ref_name, 'task/') && 'false' || steps.packages.outputs.packaging }}");
  const filter = paths.match(/^ {12}packaging:\n((?: {14}- '[^'\n]+'\n)+)/mu)?.[1];
  assert.ok(filter, "Missing packaging filter");
  expect([...filter.matchAll(/- '([^']+)'/gu)].map(([, pattern]) => pattern)).toEqual([
    "electron/**", "scripts/build/**", "package.json", "package-lock.json", "tests/electron/**",
  ]);
  for (const job of [mac, pair]) {
    expect(job).toContain("needs: [changes, checks]");
    expect(job).toContain("if: needs.changes.outputs.changed == 'true'");
  }
});

const macOnly = [
  "scripts/build/mac-package.ts", "scripts/build/mac-update-pair.ts", "electron/update/mac-updater.ts",
  "electron/update/mac-installer.ts", "electron/release/release-signing.ts", "tests/electron/mac-package-proof.mjs",
  "tests/electron/update/mac-updater.test.ts", "src/dashboard/surfaces/shell/mac-window.tsx",
  "src/dashboard/surfaces/shell/baton-app-icon-macos.svg", "tests/backend/storage/private-path.macos-native.integration.test.ts",
];

it("runs Windows proofs only for Windows inputs on task pushes", () => {
  const paths = job(workflow, "changes");
  expect(paths).toContain("windows: ${{ !startsWith(github.ref_name, 'task/') && 'false' || steps.packages.outputs.windows }}");
  const filter = paths.match(/^ {12}windows:\n((?: {14}- '[^'\n]+'\n)+)/mu)?.[1];
  assert.ok(filter);
  const patterns = [...filter.matchAll(/- '([^']+)'/gu)].map(([, pattern]) => pattern);
  const windows = job(workflow, "windows");
  expect(windows).toContain("needs: [changes, checks]");
  expect(windows).toContain("runs-on: windows-latest");
  expect(windows).not.toContain("${{ runner.temp }}");
  expect(windows).toContain(`temp=$(node -p "require('node:fs').realpathSync.native(require('node:os').tmpdir())")`);
  expect(windows).toContain('export TEMP="$temp" TMP="$temp" TMPDIR="$temp"');
  expect(windows).toContain("scripts/test/ci-run.sh integration windows 1/1 --maxWorkers=1 --no-file-parallelism");
  const condition = windows.match(/^ {4}if: (.+)$/mu)?.[1];
  assert.ok(condition);
  const starts = (file: string) => expression(condition, {
    "changes": { outputs: { windows: String(patterns.some(pattern => matchesGlob(file, pattern))) } },
  }, {});
  for (const file of ["relay.cmd", "scripts/dev/relay.ts", "src/backend/storage/windows-private-path.ts",
    "src/backend/transports/http/native-path-picker.ts", "tests/scripts/dev/relay.windows-native.integration.test.ts",
    "tests/backend/transports/http/native-path-picker.windows-native.integration.test.ts", "scripts/test/ci-files.ts",
    ".github/workflows/development.yml"]) expect(starts(file), file).toBe(true);
  for (const file of ["README.md", "src/dashboard/app/main.tsx", ...macOnly]) expect(starts(file), file).toBe(false);
});

it("runs only the Setup proof on task pushes that change Windows packaging inputs", async () => {
  const paths = job(workflow, "changes");
  expect(paths).toContain("windows_setup: ${{ !startsWith(github.ref_name, 'task/') && 'false' || steps.packages.outputs.windows_setup }}");
  const filter = paths.match(/^ {12}windows_setup:\n((?: {14}- '[^'\n]+'\n)+)/mu)?.[1];
  assert.ok(filter);
  const patterns = [...filter.matchAll(/- '([^']+)'/gu)].map(([, pattern]) => pattern);
  const setup = job(workflow, "windows-setup", false);
  expect(setup).toContain("if: needs.changes.outputs.windows_setup == 'true'");
  expect(setup).toContain("runs-on: windows-latest");
  expect(setup).toContain("timeout-minutes: 30");
  expect(setup.match(/^ {4}permissions:\n((?: {6}[^\n]+\n)+)/mu)?.[1]).toBe("      contents: read\n");
  expect(setup).not.toMatch(/secrets\.|secrets\[|gh release/u);
  expect(setup).toContain("persist-credentials: false");
  expect(setup).toContain("- *task-merge");
  expect(setup).toContain("scripts/test/ci-run.sh integration windows-setup 1/1 --maxWorkers=1 --no-file-parallelism");
  expect(setup).toContain("uses: actions/upload-artifact@v7");
  expect(setup).toContain("name: relay-windows-x64-unsigned-proof");
  expect(setup).toContain("path: dist/windows-package/Relay-*-win-x64-Setup.exe");
  expect(setup).toContain("retention-days: 3");
  expect(setup).toContain("compression-level: 0");
  expect(setup).toContain("if-no-files-found: error");
  const starts = (file: string) => patterns.some(pattern => matchesGlob(file, pattern));
  for (const file of ["electron/main.ts", "electron/electron-builder.json", "scripts/build/windows-package.ts",
    "scripts/build/windows-runtime.ts", "scripts/build/package-runtime.ts", "scripts/ci/npm-command.ts",
    "scripts/dev/windows-launch.ts", "scripts/verify/test-target-document-number.ts",
    "fast-duo/src/service.js", "fast-duo/relay-manifest.json", "src/dashboard/app/main.tsx", "src/backend/app/host/backend-entry.ts",
    "tests/support/helpers/owned-child.ts", "tests/support/helpers/windows-package.ps1",
    "tests/scripts/build/windows-package.windows-native.integration.test.ts", ".github/workflows/development.yml",
    ".node-version", "package.json", "package-lock.json"]) expect(starts(file), file).toBe(true);
  for (const file of [...macOnly, "README.md", "relay.cmd", "fast-duo/test/service.test.mjs"]) expect(starts(file), file).toBe(false);

  const { metafile } = await build({
    entryPoints: [...Object.values(BACKEND_ENTRIES), "electron/main.ts", "scripts/build/windows-package.ts",
      "src/backend/storage/private-path.ts", "vite.dashboard.config.ts", "src/dashboard/app/main.tsx",
      "tests/scripts/build/windows-package.windows-native.integration.test.ts"],
    bundle: true, platform: "node", format: "esm", packages: "external", splitting: true,
    outbase: ".", outdir: "unused", write: false, metafile: true, loader: { ".woff2": "file" },
  });
  const exclusions = {
    "electron/update/**": "The packaged shell loads the updater only on macOS.",
    "electron/release/**": "Release signature verification belongs to the Mac updater.",
    "src/**/mac-*": "Only the Mac window uses these controls and styles.",
    "src/**/*-macos.*": "The Mac app icon is separate from the Windows tray icon.",
  };
  const missing = Object.keys(metafile.inputs).filter(file => !starts(file)
    && !Object.keys(exclusions).some(pattern => matchesGlob(file, pattern)));
  expect(missing, "Setup inputs missing from windows_setup").toEqual([]);
});

it.each([
  ["true", "success", 0], ["false", "skipped", 0], ["true", "skipped", 1], ["true", "failure", 1],
  ["true", "cancelled", 1], ["true", "", 1], ["false", "success", 1], ["", "skipped", 1],
] as const)("checks Windows filter %s and proof %s", (changed, result, status) => {
  for (const [title, prefix, output, runner] of [
    ["Windows", "WINDOWS", "windows", "windows"],
    ["Windows Setup", "WINDOWS_SETUP", "windows_setup", "windows-setup"],
  ]) {
    const step = job(workflow, "development").split(`      - name: Require the ${title} proof\n`)[1];
    assert.ok(step);
    expect(step).toContain(prefix + "_CHANGED: ${{ needs.changes.outputs." + output + " }}");
    expect(step).toContain(prefix + "_RESULT: ${{ needs." + runner + ".result }}");
    const script = step.match(/^ {8}run: \|\n((?: {10}[^\n]*\n)+)/mu)?.[1];
    assert.ok(script);
    const execution = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
      env: { ...process.env, [prefix + "_CHANGED"]: changed, [prefix + "_RESULT"]: result }, encoding: "utf8",
    });
    expect(execution.error).toBeUndefined();
    expect(execution.status, execution.stderr).toBe(status);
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

it.each(["failure", "cancelled", "skipped", "missing"])("rejects the red-on-base gate result %s", proof => {
  const success = { result: "success" };
  const skipped = { result: "skipped" };
  const outcomes = { changes: { ...success, outputs: { changed: "false" } }, checks: success, docs: success,
    ubuntu: success, smoke: skipped, "mac-package": skipped, "mac-update-pair": skipped,
    ...(proof === "missing" ? {} : { "red-on-base": { result: proof } }) };
  expect(summary(workflow, "development", planFor("fast"), { outcomes })).toBe("failure");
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
  expect(gate).toContain("PACKAGE_PATHS_RESULT: ${{ needs.changes.result }}");
  expect(gate).toContain("PACKAGE_CHANGED: ${{ needs.changes.outputs.changed }}");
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

it("uploads Mac packages when the release command already published the tag", () => {
  const release = readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8");
  const step = job(release, "publish").split("      - name: Publish the signed release\n")[1];
  const script = step?.match(/^ {8}run: \|\n((?: {10}[^\n]*\n)+)/mu)?.[1];
  assert.ok(script);
  const github = `
    gh() {
      case "$1 $2" in
        "api repos/example/relay/commits/v1") echo abc ;;
        "api repos/example/relay/releases") printf 'v1\\t42\\tfalse\\n' ;;
        "api repos/example/relay/releases/42/assets") echo '[[]]' ;;
        "release upload") echo "$3 $4" ;;
        *) return 1 ;;
      esac
    }
  `;
  const result = spawnSync("bash", ["-efo", "pipefail", "-c", github + script], {
    env: { GITHUB_REPOSITORY: "example/relay", GITHUB_REF_NAME: "v1", GITHUB_SHA: "abc" }, encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split("\n")).toEqual([
    "v1 release-assets/Relay-mac-*.dmg", "v1 release-assets/Relay-mac-*.zip",
    "v1 release-assets/manifest.sig", "v1 release-assets/manifest.json",
  ]);
});
