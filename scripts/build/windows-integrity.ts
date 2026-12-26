import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { digestFiles, filesUnder } from "../../src/backend/runtime/source-digest.js";
import { fileHash, moduleBytes, refused, restrictModules } from "./windows-modules.js";

export function windowsRuntimeDigest(resources: string): string {
  const files: string[] = [];
  filesUnder(join(resources, "node"), files);
  const relay = join(resources, "relay");
  const dist = join(relay, "dist");
  for (const directory of [relay, dist]) {
    if (!lstatSync(directory).isDirectory()) throw new Error("runtime-directory-invalid");
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (path === dist || path === join(dist, "backend")) continue;
      if (entry.isFile()) files.push(path);
      else filesUnder(path, files);
    }
  }
  return digestFiles(resources, files.sort());
}

function checkedGeneration(folder: string): Set<string> {
  const files: string[] = [];
  filesUnder(folder, files);
  const key = (file: string) => relative(folder, file).split(sep).join("/");
  const digest = digestFiles(folder, files.sort((a, b) => key(a) < key(b) ? -1 : 1));
  if (digest !== basename(folder)) throw new Error("runtime-generation-changed");
  return new Set(files);
}

function checkedFiles(relay: string, expected: string): Record<string, string> {
  const dist = join(relay, "dist");
  const manifest = join(dist, "windows-modules.json");
  const bytes = moduleBytes(manifest);
  if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("runtime-manifest-changed");
  const files: unknown = JSON.parse(bytes.toString("utf8"));
  if (typeof files !== "object" || !files || Array.isArray(files)) throw new Error("runtime-manifest-invalid");
  const entries = new Map<string, string>();
  for (const name of Object.keys(files)) {
    const hash: unknown = Reflect.get(files, name);
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/u.test(hash)) throw new Error("runtime-file-hash-invalid");
    entries.set(name, hash);
  }
  for (const name of ["windows-observer-policy.cjs", "windows-observer-policy.cjs.json"]) {
    if (fileHash(join(dist, name)) !== entries.get("dist/" + name)) throw new Error("runtime-policy-changed");
  }
  if (readdirSync(dist).some(name => !["dashboard", "backend", "windows-modules.json"].includes(name) && !entries.has("dist/" + name))) throw new Error("runtime-extra-file");
  return Object.fromEntries(entries);
}

export function verifyWindowsRuntime(resources: string, expected: { manifest: string; inventory?: string }, generation: string, version: string): void {
  try {
    const relay = join(resources, "relay");
    const backend = join(relay, "dist", "backend");
    const id = basename(generation);
    const folder = join(backend, id);
    if (process.platform !== "win32" || process.arch !== "x64" || !/^[a-f0-9]{64}$/u.test(id)
      || !lstatSync(backend).isDirectory() || !lstatSync(join(backend, "current")).isFile()
      || readFileSync(join(backend, "current"), "utf8") !== id
      || readdirSync(backend).some(name => ![id, "current"].includes(name))) throw new Error("runtime-generation-mismatch");
    const generationFiles = checkedGeneration(folder);
    const { inventory } = expected;
    if (inventory !== undefined && windowsRuntimeDigest(resources) !== inventory) throw new Error("runtime-inventory-mismatch");
    restrictModules(relay, checkedFiles(relay, expected.manifest), version, generationFiles);
  } catch (cause) {
    throw refused(cause);
  }
}
