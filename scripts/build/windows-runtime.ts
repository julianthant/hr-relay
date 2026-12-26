import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, globSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { build, type Metafile } from "esbuild";
import project from "../../package.json" with { type: "json" };
import { BACKEND_ENTRIES } from "../../src/backend/app/host/backend-entry.js";
import { NATIVE_BRIDGE_VERSION } from "../../src/backend/storage/windows-path-security.js";
import { buildBackend, type SourcePatch } from "./backend.js";
import { copyTrackedRuntime } from "./package-runtime.js";
import { windowsRuntimeDigest } from "./windows-integrity.js";
import { fileHash } from "./windows-modules.js";
import { moduleHashes, stageWindowsPackages } from "./windows-packages.js";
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
    { cwd: runtime, stdio: "inherit", timeout: 120_000 });
  checkNativeModules(runtime);
  mkdirSync(join(runtime, "node_modules", "playwright-core", ".local-browsers"));
}

async function prelude(expected: { manifest: string; inventory?: string }, generation?: string, gate?: string): Promise<string> {
  const base = generation === undefined ? "../../../.." : "..";
  const id = generation === undefined ? "import.meta.dirname" : JSON.stringify(generation);
  const call = `verifyWindowsRuntime(resolve(import.meta.dirname, "${base}"), ${JSON.stringify(expected)}, ${id}, "${NATIVE_BRIDGE_VERSION}");`;
  const result = await build({
    stdin: { resolveDir: root, loader: "ts", contents: `
      import { resolve } from "node:path";
      import { verifyWindowsRuntime } from "./scripts/build/windows-integrity.ts";
      ${gate ? gate.replace("waitForAssignment(5);", "waitForAssignment(5);\n" + call) : call}
    ` },
    platform: "node", target: "node24", format: "esm", bundle: true, write: false,
  });
  return result.outputFiles[0].text;
}

async function buildWindow(runtime: string): Promise<Metafile> {
  const result = await build({
    metafile: true,
    entryPoints: [join(root, "electron", "main.ts")], outfile: join(runtime, "window.mjs"),
    platform: "node", target: "node24", format: "esm", bundle: true, external: ["electron"],
  });
  return result.metafile;
}

async function observerPatch(runtime: string): Promise<SourcePatch> {
  const files = moduleHashes(runtime, ["node_modules/koffi", "node_modules/@koromix/koffi-win32-x64"]);
  const result = await build({
    stdin: { resolveDir: root, contents: `
      import { resolve } from "node:path";
      import { restrictModules } from "./scripts/build/windows-modules.ts";
      restrictModules(resolve(__dirname, ".."), ${JSON.stringify(files)}, "${NATIVE_BRIDGE_VERSION}");
    ` },
    platform: "node", target: "node26", format: "iife", bundle: true, write: false,
  });
  const patch = packageWindowsObserverPolicy(root, runtime, result.outputFiles[0].text);
  return (url, source) => patchWindowsDashboard(url, patch(url, source));
}

export function patchWindowsDashboard(url: string, source: string): string {
  let originals: string[];
  if (url.endsWith("/scripts/dev/relay-backend.ts")) {
    originals = ['"The dashboard bundle is missing or stale. Run npm run web:build."'];
  } else if (url.endsWith("/src/backend/transports/http/static-bundle.ts")) {
    originals = [
      "`the built dashboard is not at ${distDir}; run \\`npm run web:build\\` first`",
      "`the built dashboard at ${distRoot} has no index.html; run \\`npm run web:build\\` first`",
    ];
  } else return source;
  if (originals.some(text => source.split(text).length !== 2)) throw new Error("windows-repair-message-layout-changed");
  for (const text of originals) source = source.replace(text, '"Repair the Relay installation to restore the dashboard."');
  if (source.includes("npm run web:build")) throw new Error("windows-repair-message-layout-changed");
  return source;
}

async function windowsStubs(entries: Readonly<Record<string, string>>, manifest: string) {
  const verify = await prelude({ manifest });
  const gate = entries["windows-worker-job"];
  let launcher: string | undefined;
  if (gate) {
    const source = readFileSync(join(root, gate), "utf8");
    const direct = "waitForAssignment(5);";
    if (!source.includes(direct) || !source.includes("waitForAssignment(4);")) throw new Error("windows-job-gate-layout-changed");
    launcher = await prelude({ manifest }, undefined, source);
  }
  return (name: string) => name === "windows-worker-job" && launcher ? launcher : `${verify}\nprocess.env.PLAYWRIGHT_BROWSERS_PATH = "0";\nawait import("./app/${name}.js");\n`;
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
    { cwd: root, stdio: "inherit", timeout: 120_000 });
  copyTrackedRuntime(root, runtime, 30_000);
  installWindowsRuntime(resources, runtime);
  const patch = await observerPatch(runtime);
  const window = await buildWindow(runtime);
  const backend = join(runtime, "dist", "backend");
  const entries = { ...additionalEntries, ...BACKEND_ENTRIES };
  const generation = await buildBackend(backend, {
    entries, packagedRoot: runtime, patch,
    windowsPrelude: async metadata => {
      const manifest = stageWindowsPackages(runtime, [window, metadata]);
      checkNativeModules(runtime);
      return await windowsStubs(entries, manifest);
    },
  });
  unlinkSync(join(backend, ".build.lock"));
  const shell = join(resources, "app");
  mkdirSync(shell);
  writeFileSync(join(shell, "package.json"), JSON.stringify({ name: project.name, version: project.version, main: "main.mjs" }));
  const main = join(shell, "main.mjs");
  const manifest = fileHash(join(runtime, "dist", "windows-modules.json"));
  writeFileSync(main, await prelude({ manifest, inventory: windowsRuntimeDigest(resources) }, generation));
  execFileSync(join(resources, "node", "node.exe"), ["--no-global-search-paths", main], { cwd: runtime, env: { PATH: "" }, timeout: 60_000 });
  appendFileSync(main, '\nawait import("../relay/window.mjs");\n');
  return generation;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.argv.length !== 3) throw new Error("Usage: node --import tsx scripts/build/windows-runtime.ts <new resources directory>");
  await prepareWindowsRuntime(resolve(process.argv[2]));
}
