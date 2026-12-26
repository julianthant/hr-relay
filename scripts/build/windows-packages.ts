import { existsSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Metafile } from "esbuild";
import lock from "../../package-lock.json" with { type: "json" };
import { packageOfSpecifier, runtimeLockEntries } from "../../src/backend/runtime/build-id.js";
import { filesUnder } from "../../src/backend/runtime/source-digest.js";
import { fileHash } from "./windows-modules.js";

function trimPackages(runtime: string, selected: ReadonlySet<string>, folder: string): void {
  const directory = join(runtime, folder);
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = folder + "/" + entry.name;
    if (!entry.isDirectory()) throw new Error("unexpected-module-entry");
    if (entry.name.startsWith("@")) trimPackages(runtime, selected, path);
    else if (selected.has(path)) trimPackages(runtime, selected, path + "/node_modules");
    else rmSync(join(runtime, path), { recursive: true });
  }
}

export function moduleHashes(runtime: string, folders: string[]): Record<string, string> {
  const files: string[] = [];
  for (const folder of folders) filesUnder(join(runtime, folder), files);
  return Object.fromEntries(files.map(path => [relative(runtime, path).split(sep).join("/"), fileHash(path)]));
}

export function stageWindowsPackages(runtime: string, metadata: Metafile[]): string {
  const roots = new Set(["koffi"]);
  for (const build of metadata) {
    for (const item of Object.values(build.outputs).flatMap(output => output.imports)) {
      const name = item.external && item.path !== "electron" ? packageOfSpecifier(item.path) : undefined;
      if (name) roots.add(name);
    }
  }
  const selected = new Set(runtimeLockEntries(lock, [...roots]).keys());
  selected.add("node_modules/esbuild");
  unlinkSync(join(runtime, "node_modules", ".package-lock.json"));
  trimPackages(runtime, selected, "node_modules");
  const files = moduleHashes(runtime, ["node_modules"]);
  for (const path of ["window.mjs", "dist/windows-observer-policy.cjs", "dist/windows-observer-policy.cjs.json"]) {
    files[path] = fileHash(join(runtime, path));
  }
  const manifest = join(runtime, "dist", "windows-modules.json");
  writeFileSync(manifest, JSON.stringify(files), { flag: "wx" });
  return fileHash(manifest);
}
