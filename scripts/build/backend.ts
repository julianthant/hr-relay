import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Metafile, type Plugin } from "esbuild";
import { BACKEND_BUILD_DIR, BACKEND_ENTRIES } from "../../src/backend/app/host/backend-entry.js";
import { packagedFastDuoDigests } from "../../src/backend/runtime/browser/fast-duo-extension.js";
import { BUILD_ID_MANIFEST, bundleBuildManifest } from "../../src/backend/runtime/build-id.js";
import { prepareWindowsObserverPolicy } from "./windows-observer-policy.js";
import { Server } from "node:net";
import { z } from "zod";
import type { AnyWorkflowDefinition } from "../../src/workflow-kit/workflow-definition.js";
import { bindLauncherLock, closeServer, holdsLauncherBind, profileLauncherPort } from "../dev/launcher-bind.js";
import { currentGeneration, GENERATION_NAME, pinnedGenerations, pointedGeneration, withOutputLock, writePin } from "./output-lock.js";

const ROOT = resolve(import.meta.dirname, "../..");
const COMPILE_CACHE = join(ROOT, "node_modules", ".cache", "relay", "compile-cache");
const SOURCE_META = /import\.meta\.(?:(url)\b|(dirname)\b|resolve\(\s*(["'])(\.{1,2}\/[^"']+)\3\s*\))/gu;
const UNHANDLED_META = /import\.meta(?!\.resolve\(\s*["'][^."'])/u;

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
      const contents = text.replace(SOURCE_META, (_match, ...captures: (string | undefined)[]) => {
        const [url, directory, , specifier] = captures;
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

const entryStub = (outdir: string, name: string, packaged: boolean) => [
  ...(packaged ? [
    'process.env.PLAYWRIGHT_BROWSERS_PATH = "0";',
    'process.env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE = process.arch === "arm64" ? "mac14-arm64" : "mac14";',
  ] : [
    'import { enableCompileCache } from "node:module";',
    'import { fileURLToPath } from "node:url";',
    `enableCompileCache(fileURLToPath(new URL(${JSON.stringify(relative(outdir, COMPILE_CACHE).split(sep).join("/"))}, import.meta.url)));`,
  ]),
  `await import("./app/${name}.js");`, "",
].join("\n");

export async function registeredWorkflowFingerprints(
  registrations?: readonly Readonly<{ definition: AnyWorkflowDefinition; proofs?: readonly Readonly<{ definition: AnyWorkflowDefinition }>[] }>[],
): Promise<Readonly<Record<string, string>>> {
  const [{ WORKFLOW_REGISTRATIONS }, { compileWorkflow }] = await Promise.all([
    import("../../src/workflows/registry.js"), import("../../src/workflow-kit/workflow-definition.js"),
  ]);
  const table = new Map<string, string>();
  for (const { definition } of (registrations ?? WORKFLOW_REGISTRATIONS).flatMap(registration => [registration, ...registration.proofs ?? []])) {
    const id = String(definition.id);
    if (table.has(id)) throw new Error(`relay-workflow-fingerprint-duplicate: ${id}`);
    table.set(id, compileWorkflow(definition).descriptor.contractFingerprint);
  }
  return Object.freeze(Object.fromEntries([...table].sort(([left], [right]) => left < right ? -1 : 1)));
}

export type SourcePatch = (url: string, source: string) => string;

function physical(path: string): string {
  const missing: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try { return join(realpathSync.native(current), ...missing); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT") || lstatSync(current, { throwIfNoEntry: false }) !== undefined || dirname(current) === current) throw new Error("relay-build-output-aliased", { cause: error });
      missing.unshift(basename(current));
    }
  }
}

function folderFiles(folder: string): Map<string, Buffer> {
  return new Map(readdirSync(folder, { recursive: true, encoding: "utf8" }).filter(name => name !== "app")
    .map(name => [name.split(sep).join("/"), readFileSync(join(folder, name))] as const));
}

const STAGING = /^[a-f0-9]{64}\.[a-f0-9-]{36}\.next$/u;
const POINTER_STAGE = /^current\.[a-f0-9-]{36}\.tmp$/u;

type BuildInputs = {
  readonly entries?: Readonly<Record<string, string>>; readonly patch?: SourcePatch; readonly starts?: string;
  readonly packagedRoot?: string;
  readonly windowsPrelude?: (metadata: Metafile) => Promise<(name: string) => string>;
};

async function publishBundles(outdir: string, { entries = BACKEND_ENTRIES, patch = (_url, source) => source, starts, packagedRoot, windowsPrelude, pins = [], onBlocked }: BuildInputs & {
  readonly pins?: readonly number[]; readonly onBlocked?: () => void;
} = {}): Promise<string> {
  mkdirSync(dirname(outdir), { recursive: true });
  const target = join(realpathSync.native(dirname(outdir)), basename(outdir));
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true) throw new Error("relay-build-output-aliased");
  mkdirSync(target, { recursive: true });
  const placeholder = join(target, "generation"), bundles = join(placeholder, "app");
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: Object.entries(entries).map(([out, source]) => ({ in: source, out })),
    outdir: bundles, metafile: windowsPrelude !== undefined, bundle: true, splitting: true, platform: "node", target: "node26", format: "esm", packages: "external",
    keepNames: true, minifySyntax: true, logLevel: "warning", write: false,
    define: {
      RELAY_BACKEND_BUNDLE: "true",
      RELAY_WORKFLOW_FINGERPRINTS: JSON.stringify(await registeredWorkflowFingerprints()),
      ...(packagedRoot === undefined ? {} : {
        RELAY_PACKAGED_FAST_DUO_DIGESTS: JSON.stringify(packagedFastDuoDigests(join(packagedRoot, "fast-duo"))),
      }),
    },
    banner: { js: `import { fileURLToPath as __relayFileURLToPath } from "node:url";\nconst RELAY_BUNDLE_ROOT = ${starts === undefined ? '__relayFileURLToPath(new URL("..", import.meta.url))' : JSON.stringify(starts)};` },
    plugins: [sourceLocation(bundles, patch, packagedRoot)],
  });
  const stub = windowsPrelude && result.metafile ? await windowsPrelude(result.metafile) : undefined;
  const bundled = new Map<string, Uint8Array>([
    ...result.outputFiles.map(file => [relative(placeholder, file.path).split(sep).join("/"), file.contents] as const),
    ...Object.keys(entries).map(name => [`${name}.js`, Buffer.from(stub?.(name) ?? entryStub(placeholder, name, packagedRoot !== undefined))] as const),
  ]);
  const outputs = new Map<string, Uint8Array>([...bundled, [BUILD_ID_MANIFEST, Buffer.from(bundleBuildManifest(ROOT, bundled))] as const]
    .sort(([left], [right]) => left < right ? -1 : 1));
  const hash = createHash("sha256");
  for (const [name, contents] of outputs) hash.update(`${name}\0${createHash("sha256").update(contents).digest("hex")}\n`);
  const id = hash.digest("hex"), generation = join(target, id);
  await withOutputLock(target, () => {
    publishGeneration({ generation, target, id, outputs });
    const replaced = currentGeneration(target);
    const previous = replaced !== undefined && replaced !== generation ? replaced : pointedGeneration(target, "previous");
    if (replaced !== generation) {
      const stage = join(target, `current.${randomUUID()}.tmp`);
      writeFileSync(stage, previous === undefined ? id : `${id}\n${basename(previous)}`, { flag: "wx" });
      renameSync(stage, join(target, "current"));
    }
    if (pins.length > 0) writePin(target, id, pins);
    pruneGenerations(target, generation, previous);
  }, onBlocked);
  return id;
}

function pruneGenerations(target: string, generation: string, previous: string | undefined) {
  const pinned = pinnedGenerations(target);
  for (const name of readdirSync(target)) {
    const path = join(target, name);
    if (STAGING.test(name) || POINTER_STAGE.test(name) || GENERATION_NAME.test(name) && path !== generation && path !== previous && !pinned.has(name)) {
      rmSync(path, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

function publishGeneration({ generation, target, id, outputs }: { generation: string; target: string; id: string; outputs: ReadonlyMap<string, Uint8Array> }) {
  if (lstatSync(generation, { throwIfNoEntry: false }) === undefined) {
    const staging = join(target, `${id}.${randomUUID()}.next`);
    mkdirSync(staging);
    mkdirSync(join(staging, "app"));
    if (realpathSync.native(staging) !== staging) throw new Error("relay-build-output-aliased");
    for (const [name, contents] of outputs) writeFileSync(join(staging, name), contents, { flag: "wx" });
    renameSync(staging, generation);
  } else {
    const published = lstatSync(generation).isDirectory() ? folderFiles(generation) : new Map<string, Buffer>();
    if (published.size !== outputs.size || ![...outputs].every(([name, contents]) => published.get(name)?.equals(contents) === true)) throw new Error("relay-build-generation-changed: a published generation no longer holds its bytes");
  }
}

export async function buildBackend(outdir: string, { entries, patch, starts, packagedRoot, windowsPrelude }: BuildInputs = {}): Promise<string> {
  const inside = (parent: string, child: string) => { const path = relative(parent, child); return path === "" || !path.startsWith("..") && !isAbsolute(path); };
  const [shared, own] = [physical(BACKEND_BUILD_DIR), physical(outdir)];
  if (inside(shared, own) || inside(own, shared)) throw new Error("relay-shared-bundle-build-unbound: build dist/backend with buildRelay");
  return await publishBundles(outdir, { entries, patch, starts, windowsPrelude, packagedRoot: packagedRoot === undefined ? undefined : physical(packagedRoot) });
}

export interface RelayBuildOptions {
  readonly bind?: Server;
  readonly lockPort?: number;
  readonly outdir?: string;
  readonly pins?: readonly number[];
  readonly write?: (message: string) => void;
}

export async function buildRelay({ bind, lockPort = profileLauncherPort(), outdir = BACKEND_BUILD_DIR, pins = [],
  write = message => { process.stdout.write(`${message}\n`); } }: RelayBuildOptions = {}): Promise<string> {
  if (bind !== undefined && !holdsLauncherBind(bind, lockPort)) throw new Error("relay-build-bind-unproved");
  const own = bind === undefined ? await bindLauncherLock(lockPort) : undefined;
  if (bind === undefined && own === undefined) throw new Error("relay-build-bind-held: Relay is running for this profile; stop it before building");
  try {
    prepareWindowsObserverPolicy(ROOT);
    const generation = await publishBundles(outdir, { pins, onBlocked: () => { write("Relay is waiting for another build of this folder."); } });
    write(`Relay built its backend into ${relative(ROOT, outdir)}.`);
    return generation;
  } finally { if (own !== undefined) await closeServer(own); }
}

const BoundBuildSchema = z.strictObject({ type: z.literal("relay-build-bound"), lockPort: z.number().int().positive(), outdir: z.string().min(1) });

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.argv[2] === "bound") {
    process.once("message", (message: unknown, handle: unknown) => {
      const request = BoundBuildSchema.parse(message);
      if (!(handle instanceof Server)) throw new Error("relay-build-bind-unproved");
      void buildRelay({ bind: handle, lockPort: request.lockPort, outdir: request.outdir, pins: [process.ppid], write: () => undefined }).then(generation => {
        process.send?.({ type: "relay-built", generation }, () => { handle.close(); process.disconnect?.(); });
      }, (error: unknown) => { handle.close(); throw error; });
    });
  } else await buildRelay();
}
