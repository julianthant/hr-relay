import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import type { Metafile } from "esbuild";
import { z } from "zod";
import lock from "../../package-lock.json" with { type: "json" };
import { packageOfSpecifier, runtimeLockEntries } from "../../src/backend/runtime/build-id.js";
import { filesUnder } from "../../src/backend/runtime/source-digest.js";
import { fileHash } from "./windows-modules.js";

const root = realpathSync(resolve(import.meta.dirname, "../.."));
const observerPackages = ["koffi", "zod"];
const installedLock = z.object({ packages: z.record(z.string(), z.object({ version: z.string(), integrity: z.string().optional() })) });

function copyPackages(runtime: string, roots: string[], staged: ReadonlySet<string>): void {
  const installed = installedLock.parse(JSON.parse(readFileSync(join(root, "node_modules/.package-lock.json"), "utf8")));
  for (const [path, entry] of runtimeLockEntries(lock, roots)) {
    if (staged.has(path) || entry.os && !entry.os.includes("win32") || entry.cpu && !entry.cpu.includes("x64")) continue;
    const source = join(root, path);
    const actual = installed.packages[path];
    if (!actual || !entry.integrity || actual.integrity !== entry.integrity || actual.version !== entry.version || realpathSync.native(source) !== source) {
      throw new Error(`windows-package-lock-mismatch: ${path}`);
    }
    const manifest = z.object({ version: z.literal(actual.version) });
    manifest.parse(JSON.parse(readFileSync(join(source, "package.json"), "utf8")));
    cpSync(source, join(runtime, path), {
      recursive: true, force: false, errorOnExist: true,
      filter: file => basename(file) !== "node_modules",
    });
  }
}

export function stageObserverPackages(runtime: string): void {
  copyPackages(runtime, observerPackages, new Set());
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  copyPackages(process.argv[2], process.argv.slice(3), new Set(runtimeLockEntries(lock, observerPackages).keys()));
}

export function moduleHashes(runtime: string, folders: string[]): Record<string, string> {
  const files: string[] = [];
  for (const folder of folders) filesUnder(join(runtime, folder), files);
  return Object.fromEntries(files.map(path => [relative(runtime, path).split(sep).join("/"), fileHash(path)]));
}

export function stageWindowsPackages(runtime: string, metadata: Metafile[]): string {
  const roots = new Set<string>();
  for (const build of metadata) {
    for (const item of Object.values(build.outputs).flatMap(output => output.imports)) {
      const name = item.external && item.path !== "electron" ? packageOfSpecifier(item.path) : undefined;
      if (name) roots.add(name);
    }
  }
  execFileSync(process.execPath, ["--import", "tsx", import.meta.filename, runtime, ...roots], {
    cwd: root, stdio: "inherit", timeout: 120_000,
  });
  const files = moduleHashes(runtime, ["node_modules"]);
  for (const path of ["window.mjs", "dist/windows-observer-policy.cjs", "dist/windows-observer-policy.cjs.json"]) {
    files[path] = fileHash(join(runtime, path));
  }
  const manifest = join(runtime, "dist", "windows-modules.json");
  writeFileSync(manifest, JSON.stringify(files), { flag: "wx" });
  return fileHash(manifest);
}
