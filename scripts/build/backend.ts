import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Plugin } from "esbuild";
import { BACKEND_BUILD_DIR, BACKEND_ENTRIES } from "../../src/backend/app/host/backend-entry.js";
import { packagedFastDuoDigests } from "../../src/backend/runtime/browser/fast-duo-extension.js";
import { prepareWindowsObserverPolicy } from "./windows-observer-policy.js";

const ROOT = resolve(import.meta.dirname, "../..");
const COMPILE_CACHE = join(ROOT, "node_modules", ".cache", "relay", "compile-cache");
const SOURCE_META = /import\.meta\.(?:(url)\b|(dirname)\b|resolve\(\s*(["'])(\.{1,2}\/[^"']+)\3\s*\))/gu;
// Only a package resolve stays on the bundle's own import.meta: it finds the same node_modules.
const UNHANDLED_META = /import\.meta(?!\.resolve\(\s*["'][^."'])/u;

/** Bundled modules keep their source location, so repo-relative reads, worker entries and lane identities match a source run. */
function sourceLocation(outdir: string, patch: SourcePatch, packagedRoot: string | undefined): Plugin {
  return { name: "relay-source-location", setup(builder) {
    builder.onLoad({ filter: /\.ts$/ }, ({ path }) => {
      if (path.includes(`${sep}node_modules${sep}`)) return undefined;
      const text = patch(pathToFileURL(path).href, readFileSync(path, "utf8"));
      if (UNHANDLED_META.test(text.replace(SOURCE_META, ""))) throw new Error(`relay-backend-build-import-meta-unhandled: ${relative(ROOT, path)}`);
      const fromBundle = (target: string) => {
        const location = packagedRoot === undefined ? target : join(packagedRoot, relative(ROOT, target));
        return JSON.stringify(relative(outdir, location).split(sep).join("/"));
      };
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

// Packaged entries use the bundled browser and must leave the installed resource tree read-only.
const entryStub = (outdir: string, name: string, packaged: boolean) => [
  ...(packaged ? [
    'process.env.PLAYWRIGHT_BROWSERS_PATH = "0";',
    // Playwright can detect the physical Apple Silicon host even in an x64 process under Rosetta.
    'process.env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE = process.arch === "arm64" ? "mac14-arm64" : "mac14";',
  ] : [
    'import { enableCompileCache } from "node:module";',
    'import { fileURLToPath } from "node:url";',
    `enableCompileCache(fileURLToPath(new URL(${JSON.stringify(relative(outdir, COMPILE_CACHE).split(sep).join("/"))}, import.meta.url)));`,
  ]),
  `await import("./app/${name}.js");`, "",
].join("\n");

/** Rewrites one source module, by file URL, before it is bundled. */
export type SourcePatch = (url: string, source: string) => string;

/** One bundle per process and thread entry. Unchanged files are left untouched, so a rebuild beside a running app changes nothing it loads. */
export async function buildBackend(outdir: string = BACKEND_BUILD_DIR, entries: Readonly<Record<string, string>> = BACKEND_ENTRIES,
  patch: SourcePatch = (_url, source) => source, packagedRoot?: string): Promise<void> {
  const bundles = join(outdir, "app");
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: Object.entries(entries).map(([out, source]) => ({ in: source, out })),
    outdir: bundles, bundle: true, platform: "node", target: "node26", format: "esm", packages: "external",
    keepNames: true, minifySyntax: true, logLevel: "warning", write: false,
    define: {
      RELAY_BACKEND_BUNDLE: "true",
      ...(packagedRoot === undefined ? {} : {
        RELAY_PACKAGED_FAST_DUO_DIGESTS: JSON.stringify(packagedFastDuoDigests(join(packagedRoot, "fast-duo"))),
      }),
    },
    banner: { js: 'import { fileURLToPath as __relayFileURLToPath } from "node:url";' },
    plugins: [sourceLocation(bundles, patch, packagedRoot)],
  });
  const outputs = new Map<string, Uint8Array>([
    ...result.outputFiles.map(file => [file.path, file.contents] as const),
    ...Object.keys(entries).map(name => [join(outdir, `${name}.js`), Buffer.from(entryStub(outdir, name, packagedRoot !== undefined))] as const),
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

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  prepareWindowsObserverPolicy(ROOT);
  await buildBackend();
  process.stdout.write(`Built the backend into ${relative(ROOT, BACKEND_BUILD_DIR)}.\n`);
}
