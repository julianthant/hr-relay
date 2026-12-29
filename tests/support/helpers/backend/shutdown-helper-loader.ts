import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { testProcessImport } from "../../compiled-process.js";

export function installShutdownHelperObserver(barrier: string, preload: string) {
  const inherited = [...process.execArgv];
  const flag = process.execArgv.indexOf("--import");
  const loader = pathToFileURL(join(barrier, "witness-loader.mjs"));
  writeFileSync(loader, `
    import ${JSON.stringify(import.meta.resolve(testProcessImport()))};
    if (/[/\\\\]witness-write-worker\\.[jt]s$/.test(process.argv[1] ?? "")) {
      const { appendFileSync } = await import("node:fs");
      const sqlite = process.getBuiltinModule("node:sqlite");
      if (sqlite === undefined) throw new Error("shutdown-observer-native-sqlite-required");
      const { installShutdownMutationObserver } = await import(${JSON.stringify(import.meta.resolve("./shutdown-mutation-observer.js"))});
      installShutdownMutationObserver(sqlite, event => appendFileSync(${JSON.stringify(join(barrier, "helper-native-events"))}, JSON.stringify(event) + "\\n"));
      ${preload}
    }
  `);
  if (flag === -1) process.execArgv.push("--import", loader.href);
  else process.execArgv[flag + 1] = loader.href;
  return { [Symbol.dispose]() { process.execArgv.splice(0, process.execArgv.length, ...inherited); } };
}
