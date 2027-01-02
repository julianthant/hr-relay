import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, isBuiltin, registerHooks } from "node:module";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export function moduleBytes(file: string): Buffer {
  if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) throw new Error("runtime-module-aliased");
  return readFileSync(file);
}

export function fileHash(file: string): string {
  return createHash("sha256").update(moduleBytes(file)).digest("hex");
}

export function refused(cause: unknown): Error {
  return Object.assign(new Error("WINDOWS_PRIVATE_PATH_REFUSED: The installed Windows runtime is missing or changed.", { cause }), { code: "WINDOWS_PRIVATE_PATH_REFUSED" });
}

function missingOptionalModule(cause: unknown, specifier: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "MODULE_NOT_FOUND" && !specifier.startsWith("@napi-rs/");
}

export function restrictModules(relay: string, files: Record<string, string>, version: string, generation?: ReadonlySet<string>): void {
  const local = createRequire(join(relay, "package.json"));
  const names = Object.keys(files);
  function binary(prefix: string) {
    const name = names.find(key => key.startsWith("node_modules/" + prefix) && key.endsWith(".node"));
    if (!name) throw new Error("runtime-native-missing");
    const path = join(relay, name);
    if (fileHash(path) !== files[name]) throw new Error("runtime-native-changed");
    local(path);
  }
  registerHooks({
    resolve(specifier, context, next) {
      if (isBuiltin(specifier)) return next(specifier, context);
      try {
        const resolved = next(specifier, context);
        if (specifier === "electron" && process.versions.electron && resolved.url.startsWith("electron:")) return resolved;
        const path = fileURLToPath(resolved.url);
        if (generation?.has(path) && realpathSync.native(path) === path) return resolved;
        const name = relative(relay, path).split(sep).join("/");
        if (!Object.hasOwn(files, name) || fileHash(path) !== files[name]) throw new Error("runtime-module-mismatch");
        if (name === "node_modules/@napi-rs/keyring/index.js") binary("@napi-rs/keyring-win32-x64-msvc/");
        if (name === "node_modules/@napi-rs/canvas/js-binding.js") binary("@napi-rs/canvas-win32-x64-msvc/");
        return resolved;
      } catch (cause) {
        if (missingOptionalModule(cause, specifier)) throw cause;
        throw refused(cause);
      }
    },
  });
  for (const name of ["node_modules/koffi/package.json", "node_modules/@koromix/koffi-win32-x64/package.json", "node_modules/@koromix/koffi-win32-x64/index.js"]) {
    if (fileHash(join(relay, name)) !== files[name]) throw new Error("runtime-koffi-changed");
  }
  binary("@koromix/koffi-win32-x64/");
  const koffi: unknown = local("koffi");
  const folder = join(relay, "node_modules", "@koromix", "koffi-win32-x64") + sep;
  if (!Object.keys(local.cache).some(path => path.startsWith(folder) && path.endsWith(".node")) || local.resolve("koffi") !== join(relay, "node_modules", "koffi", "index.cjs")
    || typeof koffi !== "object" || koffi === null || Reflect.get(koffi, "version") !== version
    || typeof Reflect.get(koffi, "load") !== "function") throw new Error("runtime-native-mismatch");
}
