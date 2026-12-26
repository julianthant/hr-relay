import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, globSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";
import project from "../../package.json" with { type: "json" };
import { BACKEND_ENTRIES } from "../../src/backend/app/host/backend-entry.js";
import { NATIVE_BRIDGE_VERSION } from "../../src/backend/storage/windows-path-security.js";
import { buildBackend } from "./backend.js";
import { copyTrackedRuntime } from "./package-runtime.js";
import { windowsRuntimeDigest } from "./windows-integrity.js";
import { packageWindowsObserverPolicy } from "./windows-observer-policy.js";

const root = realpathSync(resolve(import.meta.dirname, "../.."));

function checkNativeModules(runtime: string): void {
  const modules = join(runtime, "node_modules");
  if (globSync("**/*.node", { cwd: modules }).length !== 3) throw new Error("Unexpected native Windows dependency set");
  for (const name of ["@koromix/koffi-win32-x64", "@napi-rs/keyring-win32-x64-msvc", "@napi-rs/canvas-win32-x64-msvc"]) {
    const files = globSync(`${name}/**/*.node`, { cwd: modules });
    if (files.length !== 1) throw new Error(`Expected one Windows x64 binary for ${name}`);
    const bytes = readFileSync(join(modules, files[0]));
    const offset = bytes.readUInt32LE(60);
    if (bytes.readUInt16LE() !== 0x5a4d || bytes.readUInt32LE(offset) !== 0x4550 || bytes.readUInt16LE(offset + 4) !== 0x8664) {
      throw new Error(`Invalid Windows x64 binary for ${name}`);
    }
  }
}

function installWindowsRuntime(resources: string, runtime: string): void {
  const node = join(resources, "node");
  mkdirSync(node);
  copyFileSync(process.execPath, join(node, "node.exe"));
  const npm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  execFileSync(process.execPath, [npm, "ci", "--omit=dev", "--ignore-scripts", "--no-bin-links", "--no-audit", "--no-fund", "--prefer-offline"],
    { cwd: runtime, stdio: "inherit" });
  checkNativeModules(runtime);
  mkdirSync(join(runtime, "node_modules", "playwright-core", ".local-browsers"));
}

async function prelude(digest: string, generation?: string): Promise<string> {
  const base = generation === undefined ? "../../../.." : "..";
  const id = generation === undefined ? "import.meta.dirname" : JSON.stringify(generation);
  const result = await build({
    stdin: { resolveDir: root, contents: `
      import { resolve } from "node:path";
      import { verifyWindowsRuntime } from "./scripts/build/windows-integrity.ts";
      verifyWindowsRuntime(resolve(import.meta.dirname, "${base}"), "${digest}", ${id}, "${NATIVE_BRIDGE_VERSION}");
    ` },
    platform: "node", target: "node24", format: "esm", bundle: true, write: false,
  });
  return result.outputFiles[0].text;
}

async function buildWindow(runtime: string): Promise<void> {
  await build({
    entryPoints: [join(root, "electron", "main.ts")], outfile: join(runtime, "window.mjs"),
    platform: "node", target: "node24", format: "esm", bundle: true, external: ["electron"],
  });
}

export async function prepareWindowsRuntime(destination: string, additionalEntries: Readonly<Record<string, string>> = {}): Promise<string> {
  const version = readFileSync(join(root, ".node-version"), "utf8").trim();
  if (process.platform !== "win32" || process.arch !== "x64" || process.versions.node !== version || project.dependencies.koffi !== NATIVE_BRIDGE_VERSION) {
    throw new Error(`Build with Windows x64 Node ${version} and Koffi ${NATIVE_BRIDGE_VERSION}`);
  }
  mkdirSync(destination);
  const resources = realpathSync.native(destination);
  const runtime = join(resources, "relay");
  execFileSync(process.execPath, [join(root, "node_modules", "vite", "bin", "vite.js"), "build", "--config", "vite.dashboard.config.ts"],
    { cwd: root, stdio: "inherit" });
  copyTrackedRuntime(root, runtime);
  installWindowsRuntime(resources, runtime);
  const patch = packageWindowsObserverPolicy(root, runtime);
  await buildWindow(runtime);
  const digest = windowsRuntimeDigest(resources);
  const backend = join(runtime, "dist", "backend");
  const windowsPrelude = await prelude(digest) + '\nprocess.env.PLAYWRIGHT_BROWSERS_PATH = "0";';
  const generation = await buildBackend(backend, {
    entries: { ...additionalEntries, ...BACKEND_ENTRIES }, packagedRoot: runtime, windowsPrelude, patch,
  });
  unlinkSync(join(backend, ".build.lock"));
  const shell = join(resources, "app");
  mkdirSync(shell);
  writeFileSync(join(shell, "package.json"), JSON.stringify({ name: project.name, version: project.version, main: "main.mjs" }));
  const main = join(shell, "main.mjs");
  writeFileSync(main, await prelude(digest, generation));
  execFileSync(join(resources, "node", "node.exe"), ["--no-global-search-paths", main], { cwd: runtime, env: { PATH: "" } });
  appendFileSync(main, '\nawait import("../relay/window.mjs");\n');
  return generation;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.argv.length !== 3) throw new Error("Usage: node --import tsx scripts/build/windows-runtime.ts <new resources directory>");
  await prepareWindowsRuntime(resolve(process.argv[2]));
}
