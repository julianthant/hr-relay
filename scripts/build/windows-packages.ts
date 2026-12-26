import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Metafile } from "esbuild";
import { z } from "zod";
import lock from "../../package-lock.json" with { type: "json" };
import { packageOfSpecifier, runtimeLockEntries } from "../../src/backend/runtime/build-id.js";
import { filesUnder } from "../../src/backend/runtime/source-digest.js";
import { npmCommand } from "../ci/npm-command.js";
import { fileHash } from "./windows-modules.js";

const root = realpathSync(resolve(import.meta.dirname, "../.."));
const observerPackages = ["koffi", "zod"];
const archiveSchema = z.object({
  version: z.string().min(1),
  integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/u),
  resolved: z.string().regex(/^https:\/\/registry\.npmjs\.org\/[^?#]+\.tgz$/u),
});

function npmArchives() {
  const { command, args } = npmCommand(["config", "get", "cache", "offline"]);
  const config = execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();
  const match = /^cache=(.+)\r?\noffline=(true|false)$/u.exec(config);
  if (!match) throw new Error("windows-package-cache-unavailable");
  const load = createRequire(import.meta.url);
  const modules = join(dirname(process.execPath), "node_modules/npm/node_modules");
  const pacote: unknown = load(join(modules, "pacote"));
  const cacheApi: unknown = load(join(modules, "cacache"));
  const { get } = z.object({ get: z.custom<{ byDigest(cache: string, integrity: string): Promise<Buffer> }>(
    value => typeof value === "function" && typeof Reflect.get(value, "byDigest") === "function",
  ) }).parse(cacheApi);
  const api = z.object({
    tarball: z.custom<(url: string, options: object) => Promise<Buffer>>(value => typeof value === "function"),
    extract: z.custom<(file: string, folder: string, options: object) => Promise<unknown>>(value => typeof value === "function"),
  }).parse(pacote);
  return { ...api, get, cache: join(match[1], "_cacache"), offline: match[2] === "true" };
}

async function stageArchive(npm: ReturnType<typeof npmArchives>, runtime: string, path: string, entry: unknown) {
  const scratch = mkdtempSync(join(runtime, ".archive-"));
  try {
    const { version, integrity, resolved } = archiveSchema.parse(entry);
    const options = { ignoreScripts: true, integrity };
    const bytes = npm.offline ? await npm.get.byDigest(npm.cache, integrity)
      : await npm.tarball(resolved, { ...options, cache: npm.cache, preferOffline: true, replaceRegistryHost: "never" });
    if ("sha512-" + createHash("sha512").update(bytes).digest("base64") !== integrity) throw new Error("archive-digest-mismatch");
    const file = join(scratch, "archive.tgz");
    const folder = join(scratch, "package");
    writeFileSync(file, bytes, { flag: "wx" });
    await npm.extract(file, folder, { ...options, offline: true, preferOnline: true });
    const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    const manifest = z.object({ name: z.literal(name), version: z.literal(version) });
    manifest.parse(JSON.parse(readFileSync(join(folder, "package.json"), "utf8")));
    const target = join(runtime, path);
    if (existsSync(target) || existsSync(join(folder, "node_modules"))) throw new Error("unexpected-package-directory");
    mkdirSync(dirname(target), { recursive: true });
    renameSync(folder, target);
  } catch (cause) {
    throw new Error(`windows-package-integrity: ${path}`, { cause });
  } finally {
    rmSync(scratch, { recursive: true });
  }
}

async function stagePackages(runtime: string, roots: string[], staged: ReadonlySet<string>) {
  const npm = npmArchives();
  for (const [path, entry] of runtimeLockEntries(lock, roots)) {
    if (staged.has(path) || entry.os && !entry.os.includes("win32") || entry.cpu && !entry.cpu.includes("x64")) continue;
    await stageArchive(npm, runtime, path, entry);
  }
}

function runStaging(runtime: string, roots: string[]) {
  execFileSync(process.execPath, ["--import", "tsx", import.meta.filename, runtime, ...roots], {
    cwd: root, stdio: "inherit", timeout: 120_000,
  });
}

export function stageObserverPackages(runtime: string): void {
  runStaging(runtime, ["--observer"]);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.argv[3] === "--observer") await stagePackages(process.argv[2], observerPackages, new Set());
  else await stagePackages(process.argv[2], process.argv.slice(3), new Set(runtimeLockEntries(lock, observerPackages).keys()));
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
  runStaging(runtime, [...roots]);
  const files = moduleHashes(runtime, ["node_modules"]);
  for (const path of ["window.mjs", "dist/windows-observer-policy.cjs", "dist/windows-observer-policy.cjs.json"]) {
    files[path] = fileHash(join(runtime, path));
  }
  const manifest = join(runtime, "dist", "windows-modules.json");
  writeFileSync(manifest, JSON.stringify(files), { flag: "wx" });
  return fileHash(manifest);
}
