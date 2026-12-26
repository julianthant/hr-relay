import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative, sep } from "node:path";
import { digestFiles, filesUnder } from "../../src/backend/runtime/source-digest.js";

export function windowsRuntimeDigest(resources: string): string {
  const files: string[] = [];
  filesUnder(join(resources, "node"), files);
  const relay = join(resources, "relay");
  filesUnder(relay, files);
  const backend = join(relay, "dist", "backend") + sep;
  return digestFiles(resources, files.filter(path => !path.startsWith(backend)).sort());
}

function generationDigest(folder: string): string {
  const files: string[] = [];
  filesUnder(folder, files);
  const key = (file: string) => relative(folder, file).split(sep).join("/");
  return digestFiles(folder, files.sort((a, b) => key(a) < key(b) ? -1 : 1));
}

function checkKoffi(relay: string, version: string): void {
  const local = createRequire(join(relay, "package.json"));
  const koffi: unknown = local("koffi");
  const binary = join(relay, "node_modules", "@koromix", "koffi-win32-x64") + sep;
  if (!Object.keys(local.cache).some(path => path.startsWith(binary) && path.endsWith(".node")) || local.resolve("koffi") !== join(relay, "node_modules", "koffi", "index.cjs")
    || typeof koffi !== "object" || koffi === null || Reflect.get(koffi, "version") !== version
    || typeof Reflect.get(koffi, "load") !== "function") throw new Error("runtime-native-mismatch");
}

export function verifyWindowsRuntime(resources: string, expected: string, generation: string, version: string): void {
  try {
    const relay = join(resources, "relay");
    const backend = join(relay, "dist", "backend");
    const id = basename(generation);
    if (process.platform !== "win32" || process.arch !== "x64" || !/^[a-f0-9]{64}$/u.test(id)
      || !lstatSync(backend).isDirectory() || !lstatSync(join(backend, "current")).isFile()
      || readFileSync(join(backend, "current"), "utf8") !== id
      || readdirSync(backend).some(name => ![id, "current"].includes(name))
      || generationDigest(join(backend, id)) !== id || windowsRuntimeDigest(resources) !== expected) {
      throw new Error("runtime-inventory-mismatch");
    }
    checkKoffi(relay, version);
  } catch (cause) {
    throw Object.assign(new Error("WINDOWS_PRIVATE_PATH_REFUSED: The installed Windows runtime is missing or changed.", { cause }), { code: "WINDOWS_PRIVATE_PATH_REFUSED" });
  }
}
