import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { transformSync as transform } from "esbuild";

const cache = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const requiring = context.conditions.includes("require");
    const requested = !requiring && isAbsolute(specifier) ? pathToFileURL(specifier).href : specifier;
    if ((requested.startsWith(".") || requested.startsWith("file:") || isAbsolute(requested)) && requested.endsWith(".js")) {
      const url = isAbsolute(requested) ? pathToFileURL(requested) : new URL(requested, context.parentURL);
      if (existsSync(url)) return nextResolve(requested, context);
      for (const extension of [".ts", ".tsx"]) {
        const source = new URL(url.href.replace(/\.js$/u, extension));
        if (existsSync(source)) return nextResolve(requiring ? fileURLToPath(source) : source.href, context);
      }
    }
    return nextResolve(requested, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !/\.tsx?$/u.test(new URL(url).pathname)) return nextLoad(url, context);
    const source = readFileSync(new URL(url), "utf8");
    const loader = new URL(url).pathname.endsWith(".tsx") ? "tsx" : "ts";
    const hash = createHash("sha256").update(loader).update("\0").update(source).digest("hex");
    const compiled = join(cache, `${hash}.js`);
    let javascript: string;
    try {
      javascript = readFileSync(compiled, "utf8");
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT"
        || !("path" in error) || error.path !== compiled || !("syscall" in error) || error.syscall !== "open") throw error;
      const { transformSync } = require("esbuild") as { transformSync: typeof transform };
      const output = transformSync(source, { loader, format: "esm", target: "node26", jsx: "automatic" });
      const pending = `${compiled}.${process.pid}`;
      writeFileSync(pending, output.code, { mode: 0o600 });
      renameSync(pending, compiled);
      javascript = readFileSync(compiled, "utf8");
    }
    return { format: "module", source: javascript, shortCircuit: true };
  },
});
