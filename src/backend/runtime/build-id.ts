import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { PARENT_BUILD_ID_ENV, parentBuildId } from "../../models/config/secrets.js";
import { BACKEND_BUNDLE, BACKEND_BUNDLE_ROOT } from "../app/host/backend-entry.js";
import { FingerprintSchema, type Fingerprint } from "../../rules/identity/ids.js";
import { digestFiles, filesUnder } from "./source-digest.js";

export { PARENT_BUILD_ID_ENV };
const WORKER_SOURCE_ROOTS = ["src/backend", "src/workflow-kit", "src/workflows", "src/models", "src/rules"] as const;
const WORKER_SOURCE_FILES = ["src/cli.ts"] as const;
const RUNTIME_LOADER_PACKAGES = ["tsx"] as const;
export const BUILD_ID_MANIFEST = "build-id.json";
const GENERATION_NAME = /^[a-f0-9]{64}$/u;
const BUILTINS = new Set(builtinModules);
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/u;
const SPECIFIERS = /^[ \t]*(?:import|export)\b[^;"'`]*?\bfrom[ \t]*["']([^"']+)["']|^[ \t]*import[ \t]*["']([^"']+)["']|(?<![.\w$])import\(\s*["']([^"']+)["']\s*\)|(?<![.\w$])require\(\s*["']([^"']+)["']\s*\)/gmu;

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

export function packageOfSpecifier(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || BUILTINS.has(specifier)) return undefined;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0] ?? "";
  if (!PACKAGE_NAME.test(name)) throw new BuildIdError("relay-build-id-dependency-unresolved", `unclassifiable import specifier "${specifier}"`);
  return name;
}

export function unscannedLoadForms(text: string): readonly string[] {
  return [...text.matchAll(UNSCANNED_LOADS)].map(match => text.slice(match.index, match.index + 40).split("\n")[0] ?? "");
}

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

const DependencySchema = z.strictObject({
  path: z.string(),
  version: z.string().nullable(),
  integrity: z.string().nullable(),
  os: z.array(z.string()).nullable(),
  cpu: z.array(z.string()).nullable(),
});
const BundleBuildManifestSchema = z.strictObject({
  kind: z.literal("relay-bundle-build"),
  version: z.literal(1),
  packages: z.array(z.string().regex(PACKAGE_NAME)),
});

function scanPackages(file: string, text: string, packages: Set<string>): void {
  const unscanned = unscannedLoadForms(text);
  if (unscanned.length > 0) throw new BuildIdError("relay-build-id-dependency-unresolved", `${file} loads a module by a computed specifier: ${unscanned.join(", ")}`);
  for (const match of text.matchAll(SPECIFIERS)) {
    const name = packageOfSpecifier(match[1] ?? match[2] ?? match[3] ?? match[4] ?? "");
    if (name !== undefined) packages.add(name);
  }
}

function lockDependencies(root: string, packages: ReadonlySet<string>): z.infer<typeof DependencySchema>[] {
  const lockPath = join(root, "package-lock.json");
  if (!existsSync(lockPath)) throw new BuildIdError("relay-build-id-unavailable", "package-lock.json is missing");
  const lock = LockSchema.parse(JSON.parse(readFileSync(lockPath, "utf8")));
  return [...runtimeLockEntries(lock, [...packages].sort())]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([path, entry]) => ({ path, version: entry.version ?? null, integrity: entry.integrity ?? null, os: entry.os ?? null, cpu: entry.cpu ?? null }));
}

export function bundleBuildManifest(repoRoot: string, outputs: ReadonlyMap<string, Uint8Array>): string {
  const packages = new Set<string>();
  for (const [name, contents] of outputs) if (name.endsWith(".js")) scanPackages(name, Buffer.from(contents).toString("utf8"), packages);
  lockDependencies(resolve(repoRoot), packages);
  return `${JSON.stringify(BundleBuildManifestSchema.parse({ kind: "relay-bundle-build", version: 1, packages: [...packages].sort() }))}\n`;
}

function bundledBuildId(repoRoot: string, generation: string | undefined, nodeVersion: string): Fingerprint {
  const name = generation === undefined ? "" : basename(generation);
  if (generation === undefined || !GENERATION_NAME.test(name)) throw new BuildIdError("relay-build-id-unavailable", "the running bundle is not a published generation");
  let manifest: z.infer<typeof BundleBuildManifestSchema>;
  try { manifest = BundleBuildManifestSchema.parse(JSON.parse(readFileSync(join(generation, BUILD_ID_MANIFEST), "utf8"))); }
  catch (cause) { throw new BuildIdError("relay-build-id-unavailable", `${BUILD_ID_MANIFEST} is unreadable: ${cause instanceof Error ? cause.message : String(cause)}`); }
  return FingerprintSchema.parse(createHash("sha256").update(JSON.stringify({
    kind: "relay-build-id", version: 2, node: nodeVersion, generation: name, dependencies: lockDependencies(resolve(repoRoot), new Set(manifest.packages)),
  })).digest("hex"));
}

export function computeBuildId(repoRoot: string, nodeVersion: string = process.version, bundled: boolean = BACKEND_BUNDLE,
  bundleRoot: string | undefined = BACKEND_BUNDLE_ROOT): Fingerprint {
  if (bundled) return bundledBuildId(repoRoot, bundleRoot, nodeVersion);
  const root = resolve(repoRoot);
  const files: string[] = [];
  try {
    for (const directory of WORKER_SOURCE_ROOTS) filesUnder(join(root, directory), files);
    for (const file of WORKER_SOURCE_FILES) {
      if (!existsSync(join(root, file))) throw new Error(`${file} is missing`);
      files.push(join(root, file));
    }
  } catch (cause) {
    throw new BuildIdError("relay-build-id-unavailable", cause instanceof Error ? cause.message : String(cause));
  }
  files.sort();
  const packages = new Set<string>(RUNTIME_LOADER_PACKAGES);
  for (const file of files) if (/\.[cm]?tsx?$/u.test(file)) scanPackages(file, readFileSync(file, "utf8"), packages);
  return FingerprintSchema.parse(createHash("sha256").update(JSON.stringify({
    kind: "relay-build-id", version: 1, node: nodeVersion, sources: digestFiles(root, files), dependencies: lockDependencies(root, packages),
  })).digest("hex"));
}

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
let captured: Fingerprint | undefined;

export function captureBuildId(env?: NodeJS.ProcessEnv): Fingerprint {
  captured ??= computeBuildId(REPO_ROOT);
  const parent = parentBuildId(env);
  if (parent !== undefined && parent !== captured) {
    throw new BuildIdError("relay-build-changed-under-running-app", `worker build ${captured} differs from parent build ${parent}`);
  }
  return captured;
}

export function currentBuildId(): Fingerprint {
  captured ??= computeBuildId(REPO_ROOT);
  return captured;
}

export function runtimeBuildIsCurrent(captured: Fingerprint = currentBuildId(), repoRoot: string = REPO_ROOT,
  bundled: boolean = BACKEND_BUNDLE, bundleRoot: string | undefined = BACKEND_BUNDLE_ROOT): boolean {
  return captured === computeBuildId(repoRoot, process.version, bundled, bundleRoot);
}
