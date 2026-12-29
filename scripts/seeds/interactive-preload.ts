import { createRequire } from "node:module";
import { register } from "tsx/esm/api";

register();
const isolation: unknown = createRequire(import.meta.url)("./interactive-isolation.ts");
if (typeof isolation !== "object" || isolation === null || !("installInteractiveIsolation" in isolation)
  || typeof isolation.installInteractiveIsolation !== "function") throw new Error("interactive-rehearsal-preload-refused");
Reflect.apply(isolation.installInteractiveIsolation, undefined, []);
