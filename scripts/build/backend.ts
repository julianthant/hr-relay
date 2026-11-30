import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, type Plugin } from "esbuild";
import { BACKEND_BUILD_DIR, BACKEND_ENTRIES } from "../../src/backend/app/host/backend-entry.js";
import { prepareWindowsObserverPolicy } from "./windows-observer-policy.js";
import type { RelayLauncherOptions } from "../dev/relay.js";

const ROOT = resolve(import.meta.dirname, "../..");
const COMPILE_CACHE = join(ROOT, "node_modules", ".cache", "relay", "compile-cache");
const SOURCE_META = /import\.meta\.(?:(url)\b|(dirname)\b|resolve\(\s*(["'])(\.{1,2}\/[^"']+)\3\s*\))/gu;
// Only a package resolve stays on the bundle's own meta object: it finds the same node_modules.
const UNHANDLED_META = /import\.meta(?!\.resolve\(\s*["'][^."'])/u;
// Spelled apart so this file's emitted code survives its own rewrite when the launcher bundle includes it.
const BUNDLE_URL = ["import", "meta", "url"].join(".");

/** Bundled modules keep their source location, so repo-relative reads, worker entries and lane identities match a source run. */
function sourceLocation(outdir: string, patch: SourcePatch): Plugin {
  return { name: "relay-source-location", setup(builder) {
    builder.onLoad({ filter: /\.ts$/ }, ({ path }) => {
      if (path.includes(`${sep}node_modules${sep}`)) return undefined;
      const text = patch(pathToFileURL(path).href, readFileSync(path, "utf8"));
      if (UNHANDLED_META.test(text.replace(SOURCE_META, ""))) throw new Error(`relay-backend-build-import-meta-unhandled: ${relative(ROOT, path)}`);
      const fromBundle = (target: string) => JSON.stringify(relative(outdir, target).split(sep).join("/"));
      const contents = text.replace(SOURCE_META, (_match, url: string | undefined, directory: string | undefined, _quote, specifier: string | undefined) => {
        if (url !== undefined) return `new URL(${fromBundle(path)}, ${BUNDLE_URL}).href`;
        if (directory !== undefined) return `__relayFileURLToPath(new URL(${fromBundle(dirname(path))}, ${BUNDLE_URL}))`;
        const target = resolve(dirname(path), specifier ?? "");
        const source = target.replace(/\.js$/u, ".ts");
        return `new URL(${fromBundle(existsSync(source) ? source : target)}, ${BUNDLE_URL}).href`;
      });
      return { contents, loader: "ts" };
    });
  } };
}

// Each entry file only turns on Node's compile cache, so the bundle it then imports is parsed from cache.
const entryStub = (outdir: string, name: string) => [
  'import { enableCompileCache } from "node:module";',
  'import { fileURLToPath } from "node:url";',
  `enableCompileCache(fileURLToPath(new URL(${JSON.stringify(relative(outdir, COMPILE_CACHE).split(sep).join("/"))}, ${BUNDLE_URL})));`,
  `await import("./app/${name}.js");`, "",
].join("\n");

/** Rewrites one source module, by file URL, before it is bundled. */
export type SourcePatch = (url: string, source: string) => string;

/** One bundle per process and thread entry under app/, behind a compile-cache stub; packages stay in node_modules, so native modules and playwright load as before. Unchanged files are left untouched, so a rebuild beside a running app changes nothing it loads. */
export async function buildBackend(outdir: string = BACKEND_BUILD_DIR, entries: Readonly<Record<string, string>> = BACKEND_ENTRIES,
  patch: SourcePatch = (_url, source) => source): Promise<void> {
  const bundles = join(outdir, "app");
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
    ...result.outputFiles.map(file => [file.path, file.contents] as const),
    ...Object.keys(entries).map(name => [join(outdir, `${name}.js`), Buffer.from(entryStub(outdir, name))] as const),
  ]);
  for (const directory of [outdir, bundles]) {
    mkdirSync(directory, { recursive: true });
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (path !== bundles && !outputs.has(path)) rmSync(path, { recursive: true });
    }
  }
  for (const [path, contents] of outputs) {
    if (existsSync(path) && readFileSync(path).equals(contents)) continue;
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, contents, { flag: "wx" });
    renameSync(temporary, path);
  }
}

/** Everything a start needs built: the Windows observer policy and the backend bundles. */
export async function buildRelay(outdir: string = BACKEND_BUILD_DIR): Promise<void> {
  prepareWindowsObserverPolicy(ROOT);
  await buildBackend(outdir);
}

/** relay.cmd's start with no bundle yet: the launcher, run from source, takes the profile bind first, builds under it, then starts the bundled backend. */
export async function launchRelay(args: readonly string[], options: Omit<RelayLauncherOptions, "prepare"> = {}, outdir: string = BACKEND_BUILD_DIR): Promise<number> {
  const { buildUnderBind, runRelayCommand } = await import("../dev/relay.js");
  return runRelayCommand(args, { backendArguments: [join(outdir, "relay-backend.js")], ...options, prepare: () => buildUnderBind(() => buildRelay(outdir)) });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "launch") process.exitCode = await launchRelay(process.argv.slice(3));
  else {
    await buildRelay();
    process.stdout.write(`Built the backend into ${relative(ROOT, BACKEND_BUILD_DIR)}.\n`);
  }
}
