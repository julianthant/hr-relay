import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Plugin } from "esbuild";
import { BACKEND_BUILD_DIR, BACKEND_ENTRIES } from "../../src/backend/app/host/backend-entry.js";
import { prepareWindowsObserverPolicy } from "./windows-observer-policy.js";
import { Server } from "node:net";
import { z } from "zod";
import { bindLauncherLock, closeServer, holdsLauncherBind, profileLauncherPort } from "../dev/launcher-bind.js";

const ROOT = resolve(import.meta.dirname, "../..");
const COMPILE_CACHE = join(ROOT, "node_modules", ".cache", "relay", "compile-cache");
const SOURCE_META = /import\.meta\.(?:(url)\b|(dirname)\b|resolve\(\s*(["'])(\.{1,2}\/[^"']+)\3\s*\))/gu;
// Only a package resolve stays on the bundle's own import.meta: it finds the same node_modules.
const UNHANDLED_META = /import\.meta(?!\.resolve\(\s*["'][^."'])/u;

/** Bundled modules keep their source location, so repo-relative reads, worker entries and lane identities match a source run. */
function sourceLocation(outdir: string, patch: SourcePatch): Plugin {
  return { name: "relay-source-location", setup(builder) {
    builder.onLoad({ filter: /\.ts$/ }, ({ path }) => {
      if (path.includes(`${sep}node_modules${sep}`)) return undefined;
      const text = patch(pathToFileURL(path).href, readFileSync(path, "utf8"));
      if (UNHANDLED_META.test(text.replace(SOURCE_META, ""))) throw new Error(`relay-backend-build-import-meta-unhandled: ${relative(ROOT, path)}`);
      const fromBundle = (target: string) => JSON.stringify(relative(outdir, target).split(sep).join("/"));
      const contents = text.replace(SOURCE_META, (_match, url: string | undefined, directory: string | undefined, _quote, specifier: string | undefined) => {
        if (url !== undefined) return `new URL(${fromBundle(path)}, import.meta.url).href`;
        if (directory !== undefined) return `__relayFileURLToPath(new URL(${fromBundle(dirname(path))}, import.meta.url))`;
        const target = resolve(dirname(path), specifier ?? "");
        const source = target.replace(/\.js$/u, ".ts");
        return `new URL(${fromBundle(existsSync(source) ? source : target)}, import.meta.url).href`;
      });
      return { contents, loader: "ts" };
    });
  } };
}

// Each entry file only turns on Node's compile cache, so the bundle it then imports is parsed from cache.
const entryStub = (outdir: string, name: string) => [
  'import { enableCompileCache } from "node:module";',
  'import { fileURLToPath } from "node:url";',
  `enableCompileCache(fileURLToPath(new URL(${JSON.stringify(relative(outdir, COMPILE_CACHE).split(sep).join("/"))}, import.meta.url)));`,
  `await import("./app/${name}.js");`, "",
].join("\n");

/** Rewrites one source module, by file URL, before it is bundled. */
export type SourcePatch = (url: string, source: string) => string;

/** A path with every existing ancestor resolved, so a symlink alias of the shared tree cannot pass as a private folder. */
function physical(path: string): string {
  const missing: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try { return join(realpathSync.native(current), ...missing); }
    catch (error) {
      // A link that resolves nowhere yet is still an alias; only a missing name falls back to its parent.
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT") || lstatSync(current, { throwIfNoEntry: false }) !== undefined || dirname(current) === current) throw new Error("relay-build-output-aliased", { cause: error });
      missing.unshift(basename(current));
    }
  }
}

function publishedFiles(target: string): Map<string, Buffer> | undefined {
  try {
    return new Map(readdirSync(target, { recursive: true, encoding: "utf8" }).filter(name => name !== "app")
      .map(name => [name.split(sep).join("/"), readFileSync(join(target, name))] as const));
  } catch { return undefined; }
}

/**
 * One bundle per process and thread entry under app/, behind a compile-cache stub; packages stay in node_modules, so native modules and playwright load as before.
 * The whole folder is built in a fresh sibling and published with one directory rename; nothing is written inside a published folder, and one that already holds these bytes is left alone.
 */
async function publishBundles(outdir: string, entries: Readonly<Record<string, string>> = BACKEND_ENTRIES,
  patch: SourcePatch = (_url, source) => source): Promise<void> {
  mkdirSync(dirname(outdir), { recursive: true });
  const parent = realpathSync.native(dirname(outdir));
  const target = join(parent, basename(outdir));
  for (const path of [target, join(target, "app")]) if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) throw new Error("relay-build-output-aliased");
  const bundles = join(target, "app");
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: Object.entries(entries).map(([out, source]) => ({ in: source, out })),
    outdir: bundles, bundle: true, platform: "node", target: "node26", format: "esm", packages: "external",
    keepNames: true, minifySyntax: true, logLevel: "warning", write: false,
    define: { RELAY_BACKEND_BUNDLE: "true" },
    banner: { js: 'import { fileURLToPath as __relayFileURLToPath } from "node:url";' },
    plugins: [sourceLocation(bundles, patch)],
  });
  const outputs = new Map<string, Uint8Array>([
    ...result.outputFiles.map(file => [relative(target, file.path).split(sep).join("/"), file.contents] as const),
    ...Object.keys(entries).map(name => [`${name}.js`, Buffer.from(entryStub(target, name))] as const),
  ]);
  // What an interrupted build left beside the folder.
  for (const name of readdirSync(parent)) if (name.startsWith(`${basename(target)}.`) && /\.(?:next|old)$/u.test(name)) rmSync(join(parent, name), { recursive: true, force: true, maxRetries: 5 });
  const published = publishedFiles(target);
  if (published?.size === outputs.size && [...outputs].every(([name, contents]) => published.get(name)?.equals(contents) === true)) return;
  const staging = `${target}.${randomUUID()}.next`;
  mkdirSync(staging);
  mkdirSync(join(staging, "app"));
  if (realpathSync.native(staging) !== staging) throw new Error("relay-build-output-aliased");
  for (const [name, contents] of outputs) writeFileSync(join(staging, name), contents, { flag: "wx" });
  // Node has no directory exchange: the previous folder is renamed aside whole, then the one rename publishes the new one. Its readers wait on the profile bind, so none sees the step between.
  const retired = `${target}.${randomUUID()}.old`;
  if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) renameSync(target, retired);
  renameSync(staging, target);
  rmSync(retired, { recursive: true, force: true, maxRetries: 5 });
}

/** Bundles into a private folder of the caller's own, whose physical path must neither be nor hold nor sit inside the shared dist/backend; only buildRelay builds that, under the profile bind. */
export async function buildBackend(outdir: string, entries?: Readonly<Record<string, string>>, patch?: SourcePatch): Promise<void> {
  const inside = (parent: string, child: string) => { const path = relative(parent, child); return path === "" || !path.startsWith("..") && !isAbsolute(path); };
  const [shared, own] = [physical(BACKEND_BUILD_DIR), physical(outdir)];
  if (inside(shared, own) || inside(own, shared)) throw new Error("relay-shared-bundle-build-unbound: build dist/backend with buildRelay");
  await publishBundles(outdir, entries, patch);
}

export interface RelayBuildOptions {
  /** The profile bind this process already holds; without it the build takes the bind for itself. */
  readonly bind?: Server;
  readonly lockPort?: number;
  readonly outdir?: string;
  readonly write?: (message: string) => void;
}

/** The only build of the shared bundles and the Windows observer policy: it runs only while this process holds the profile lifetime bind, so no start can rebuild under a running Relay. */
export async function buildRelay({ bind, lockPort = profileLauncherPort(), outdir = BACKEND_BUILD_DIR,
  write = message => { process.stdout.write(`${message}\n`); } }: RelayBuildOptions = {}): Promise<void> {
  if (bind !== undefined && !holdsLauncherBind(bind, lockPort)) throw new Error("relay-build-bind-unproved");
  const own = bind === undefined ? await bindLauncherLock(lockPort) : undefined;
  if (bind === undefined && own === undefined) throw new Error("relay-build-bind-held: Relay is running for this profile; stop it before building");
  try {
    prepareWindowsObserverPolicy(ROOT);
    await publishBundles(outdir);
    write(`Relay built its backend into ${relative(ROOT, outdir)}.`);
  } finally { if (own !== undefined) await closeServer(own); }
}

const BoundBuildSchema = z.strictObject({ type: z.literal("relay-build-bound"), lockPort: z.number().int().positive(), outdir: z.string().min(1) });

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.argv[2] === "bound") {
    // relay-start.ts's short-lived build: it receives that start's profile bind over IPC and builds under it.
    process.once("message", (message: unknown, handle: unknown) => {
      const request = BoundBuildSchema.parse(message);
      if (!(handle instanceof Server)) throw new Error("relay-build-bind-unproved");
      void buildRelay({ bind: handle, lockPort: request.lockPort, outdir: request.outdir, write: () => undefined }).then(() => {
        process.send?.({ type: "relay-built" }, () => { handle.close(); process.disconnect?.(); });
      }, (error: unknown) => { handle.close(); throw error; });
    });
  } else await buildRelay();
}
