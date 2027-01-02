import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { buildSync } from "esbuild";
import type { SourcePatch } from "./backend.js";

const OUTPUT = "node_modules/.cache/relay/windows-observer-policy.cjs";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function outputs(root: string, runtime?: string, guard = ""): ReadonlyMap<string, Uint8Array> {
  const build = buildSync({
    absWorkingDir: root,
    stdin: { contents: 'export { privatePathRejects } from "./src/backend/storage/private-path.ts";', resolveDir: root },
    bundle: true, platform: "node", target: "node26", format: "cjs", write: false, metafile: true,
    external: ["koffi"], preserveSymlinks: true,
    define: { "import.meta.url": "__relayPolicyModuleUrl" },
    banner: { js: guard + 'const __relayPolicyModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
  });
  const bytes = build.outputFiles[0]?.contents;
  if (bytes === undefined) throw new Error("windows-observer-policy-build-missing");
  const inputs = [...new Set([...Object.keys(build.metafile.inputs).filter(path => path !== "<stdin>"),
    "scripts/build/windows-observer-policy.ts", "package.json", "package-lock.json", "node_modules/esbuild/package.json"])]
    .sort().map(path => ({ path, digest: digest(readFileSync(resolve(root, path))) }));
  if (runtime !== undefined) {
    for (const input of inputs) {
      if (digest(readFileSync(resolve(runtime, input.path))) !== input.digest) throw new Error(`windows-observer-input-changed: ${input.path}`);
    }
  }
  const metadata = Buffer.from(`${JSON.stringify({ version: 1, artifact: digest(bytes), inputs }, null, 2)}\n`);
  return new Map([[OUTPUT, bytes], [`${OUTPUT}.json`, metadata]]);
}

export function packageWindowsObserverPolicy(root: string, runtime: string, guard: string): SourcePatch {
  const artifact = "dist/windows-observer-policy.cjs";
  for (const path of ["scripts/build/windows-observer-policy.ts", "node_modules/esbuild/package.json"]) {
    const target = resolve(runtime, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(resolve(root, path), target);
  }
  const expected = outputs(root, runtime, guard);
  const metadata = expected.get(OUTPUT + ".json");
  if (!metadata) throw new Error("windows-observer-policy-metadata-missing");
  for (const [path, bytes] of expected) {
    const target = resolve(runtime, path.replace(OUTPUT, artifact));
    writeFileSync(target, bytes, { flag: "wx" });
  }
  const receipt = 'read(`${artifact}.json`)';
  return (url, source) => {
    if (!url.endsWith("/src/backend/storage/windows-observer-policy.ts")) return source;
    if (!source.includes(OUTPUT) || !source.includes(receipt)) throw new Error("windows-observer-policy-layout-changed");
    const checked = `(() => {
      const bytes = ${receipt};
      if (digest(bytes) !== "${digest(metadata)}") throw new Error("changed-policy-metadata");
      return bytes;
    })()`;
    return source.replace(OUTPUT, artifact).replace(receipt, checked).replace("windows-observer-policy-refused", "WINDOWS_PRIVATE_PATH_REFUSED");
  };
}

export function prepareWindowsObserverPolicy(root: string): void {
  for (const [path, bytes] of outputs(root)) {
    const target = resolve(root, path);
    if (existsSync(target) && readFileSync(target).equals(bytes)) continue;
    mkdirSync(dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try { writeFileSync(temporary, bytes, { flag: "wx" }); renameSync(temporary, target); }
    finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }
}

export function auditWindowsObserverPolicy(root: string): readonly string[] {
  return [...outputs(root)].filter(([path, bytes]) => {
    const target = resolve(root, path);
    return !existsSync(target) || !readFileSync(target).equals(bytes);
  }).map(([path]) => `${path} is missing or stale — run npm run build:observer-policy`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const root = resolve(import.meta.dirname, "../..");
  if (process.argv.includes("--check")) {
    const violations = auditWindowsObserverPolicy(root);
    if (violations.length > 0) {
      process.stderr.write(`${violations.join("\n")}\n`);
      process.exit(1);
    }
    process.stdout.write("Windows observer policy is current.\n");
  } else {
    prepareWindowsObserverPolicy(root);
    process.stdout.write("Prepared the Windows observer policy.\n");
  }
}
