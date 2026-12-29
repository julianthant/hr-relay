import { createRequire } from "node:module";
import { register } from "tsx/esm/api";

function isIsolation(value: unknown): value is {
  installInteractiveIsolation: typeof import("./interactive-isolation.js").installInteractiveIsolation;
} {
  return typeof value === "object" && value !== null && "installInteractiveIsolation" in value
    && typeof value.installInteractiveIsolation === "function";
}

register();
const isolation: unknown = createRequire(import.meta.url)("./interactive-isolation.ts");
if (!isIsolation(isolation)) throw new Error("interactive-rehearsal-preload-refused");
Reflect.apply(isolation.installInteractiveIsolation, undefined, []);
