/** The app build id: the bytes a process runs (the prebuilt bundle, or worker-runnable source with its tsx loader), the resolved lock entries that code loads, and the Node version. It binds write approval, never contract identity. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import { z } from "zod";
import { PARENT_BUILD_ID_ENV, parentBuildId } from "../../models/config/secrets.js";
import { BACKEND_BUNDLE, BACKEND_BUNDLE_ROOT } from "../app/host/backend-entry.js";
import { FingerprintSchema, type Fingerprint } from "../../rules/identity/ids.js";
import { digestFiles, filesUnder } from "./source-digest.js";

export { PARENT_BUILD_ID_ENV };
const WORKER_SOURCE_ROOTS = ["src/backend", "src/workflow-kit", "src/workflows", "src/models", "src/rules"] as const;
const WORKER_SOURCE_FILES = ["src/cli.ts"] as const;
const RUNTIME_LOADER_PACKAGES = ["tsx"] as const;
const BUILT_ROOT = "dist/backend";
const BUILTINS = new Set(builtinModules);
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/u;
// Static import/export statements start a line; dynamic imports and requires may appear anywhere.
const SPECIFIERS = /^[ \t]*(?:import|export)\b[^;"'`]*?\bfrom[ \t]*["']([^"']+)["']|^[ \t]*import[ \t]*["']([^"']+)["']|(?<![.\w$])import\(\s*["']([^"']+)["']\s*\)|(?<![.\w$])require\(\s*["']([^"']+)["']\s*\)/gmu;

// A dynamic import or require whose argument is not one string literal names no package this scan can see.
const UNSCANNED_LOADS = /(?<![.\w$])(?:import|require)\((?!\s*["'][^"'\n]+["']\s*\))/gu;

const LockEntrySchema = z.object({
  version: z.string().optional(),
  integrity: z.string().optional(),
  os: z.array(z.string()).optional(),
  cpu: z.array(z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  peerDependenciesMeta: z.record(z.string(), z.object({ optional: z.boolean().optional() })).optional(),
});
const LockSchema = z.object({ packages: z.record(z.string(), LockEntrySchema) });
type Lock = z.infer<typeof LockSchema>;

export class BuildIdError extends Error {
  constructor(readonly code: "relay-build-id-unavailable" | "relay-build-id-dependency-unresolved" | "relay-build-changed-under-running-app", detail: string) {
    super(`${code}: ${detail}`);
    this.name = "BuildIdError";
  }
}

/** The package a bare specifier loads; undefined for relative paths and Node builtins. */
export function packageOfSpecifier(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || BUILTINS.has(specifier)) return undefined;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0] ?? "";
  if (!PACKAGE_NAME.test(name)) throw new BuildIdError("relay-build-id-dependency-unresolved", `unclassifiable import specifier "${specifier}"`);
  return name;
}

/** Dynamic import/require calls whose package the specifier scan cannot see. */
export function unscannedLoadForms(text: string): readonly string[] {
  return [...text.matchAll(UNSCANNED_LOADS)].map(match => text.slice(match.index, match.index + 40).split("\n")[0] ?? "");
}

/** Node's nested lookup: the importer's own node_modules first, then each enclosing level up to the root. */
function resolveLockPath(lock: Lock, from: string, name: string): string | undefined {
  let base = from;
  for (;;) {
    const candidate = `${base === "" ? "" : `${base}/`}node_modules/${name}`;
    if (lock.packages[candidate] !== undefined) return candidate;
    if (base === "") return undefined;
    const index = base.lastIndexOf("/node_modules/");
    base = index === -1 ? "" : base.slice(0, index);
  }
}

/** The lock entries reachable from the root packages over required, optional and peer edges. */
export function runtimeLockEntries(lock: Lock, roots: readonly string[]): ReadonlyMap<string, z.infer<typeof LockEntrySchema>> {
  const selected = new Map<string, z.infer<typeof LockEntrySchema>>();
  const pending: string[] = [];
  const select = (from: string, name: string, optional: boolean) => {
    const path = resolveLockPath(lock, from, name);
    if (path === undefined) {
      if (optional) return;
      throw new BuildIdError("relay-build-id-dependency-unresolved", `${name} (needed by ${from === "" ? "worker code" : from}) has no lock entry`);
    }
    if (!selected.has(path)) { selected.set(path, lock.packages[path] ?? {}); pending.push(path); }
  };
  for (const root of roots) select("", root, false);
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const entry = lock.packages[path] ?? {};
    for (const name of Object.keys(entry.dependencies ?? {})) select(path, name, false);
    for (const name of Object.keys(entry.optionalDependencies ?? {})) select(path, name, true);
    for (const name of Object.keys(entry.peerDependencies ?? {})) select(path, name, entry.peerDependenciesMeta?.[name]?.optional === true);
  }
  return selected;
}

export function computeBuildId(repoRoot: string, nodeVersion: string = process.version, bundled: boolean = BACKEND_BUNDLE): Fingerprint {
  const root = resolve(repoRoot);
  const files: string[] = [];
  try {
    if (bundled) filesUnder(BACKEND_BUNDLE_ROOT ?? join(root, BUILT_ROOT), files);
    else {
      for (const directory of WORKER_SOURCE_ROOTS) filesUnder(join(root, directory), files);
      for (const file of WORKER_SOURCE_FILES) {
        if (!existsSync(join(root, file))) throw new Error(`${file} is missing`);
        files.push(join(root, file));
      }
    }
  } catch (cause) {
    throw new BuildIdError("relay-build-id-unavailable", cause instanceof Error ? cause.message : String(cause));
  }
  files.sort();
  const packages = new Set<string>(bundled ? [] : RUNTIME_LOADER_PACKAGES);
  for (const file of files) {
    if (!(bundled ? /\.js$/u : /\.[cm]?tsx?$/u).test(file)) continue;
    const text = readFileSync(file, "utf8");
    const unscanned = unscannedLoadForms(text);
    if (unscanned.length > 0) throw new BuildIdError("relay-build-id-dependency-unresolved", `${file} loads a module by a computed specifier: ${unscanned.join(", ")}`);
    for (const match of text.matchAll(SPECIFIERS)) {
      const name = packageOfSpecifier(match[1] ?? match[2] ?? match[3] ?? match[4] ?? "");
      if (name !== undefined) packages.add(name);
    }
  }
  const lockPath = join(root, "package-lock.json");
  if (!existsSync(lockPath)) throw new BuildIdError("relay-build-id-unavailable", "package-lock.json is missing");
  const lock = LockSchema.parse(JSON.parse(readFileSync(lockPath, "utf8")));
  const dependencies = [...runtimeLockEntries(lock, [...packages].sort())]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([path, entry]) => ({ path, version: entry.version ?? null, integrity: entry.integrity ?? null, os: entry.os ?? null, cpu: entry.cpu ?? null }));
  return FingerprintSchema.parse(createHash("sha256").update(JSON.stringify({
    kind: "relay-build-id", version: 1, node: nodeVersion, sources: digestFiles(root, files), dependencies,
  })).digest("hex"));
}

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
let captured: Fingerprint | undefined;

/** Freeze this process's build id before the application graph loads; a worker must match its parent. */
export function captureBuildId(env?: NodeJS.ProcessEnv): Fingerprint {
  captured ??= computeBuildId(REPO_ROOT);
  const parent = parentBuildId(env);
  if (parent !== undefined && parent !== captured) {
    throw new BuildIdError("relay-build-changed-under-running-app", `worker build ${captured} differs from parent build ${parent}`);
  }
  return captured;
}

/** The frozen build id; processes without a bootstrap (tests, scripts) capture on first use. */
export function currentBuildId(): Fingerprint {
  captured ??= computeBuildId(REPO_ROOT);
  return captured;
}

export function runtimeBuildIsCurrent(): boolean {
  return currentBuildId() === computeBuildId(REPO_ROOT);
}
