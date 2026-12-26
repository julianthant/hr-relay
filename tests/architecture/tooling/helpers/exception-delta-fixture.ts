import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { git } from "./development-ratchet.js";
import { exceptionDelta } from "./exception-delta.js";

export function fixedExceptionDelta() {
  const cwd = mkdtempSync(join(tmpdir(), "relay-exception-delta-"));
  const readGit: typeof git = (args, input) => execFileSync("git", args, { cwd, input });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const commit = () => {
    readGit(["add", "-A"]);
    readGit(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-qm", "Record delta"]);
  };
  const helpers = "tests/architecture/tooling/helpers/";
  const moved = "first(); second();";
  try {
    readGit(["init", "-q"]);
    write(helpers + "exception-rulings.json", "[]");
    write(helpers + "shape-baseline.json", '{"rule":{"file":1}}');
    write("src/load.ts", 'export const load = () => [import("./old.js"), import("./first.js"), import("./second.js")];');
    write("src/first.ts", 'export { load as first } from "./load.js";');
    write("src/second.ts", 'export { load as second } from "./load.js";');
    write("src/old.tsx", 'export { load } from "./load.js";');
    write("src/removed.ts", moved);
    write("src/changed.ts", "keep(); existing();");
    commit();
    rmSync(join(cwd, "src/removed.ts"));
    readGit(["mv", "src/first.ts", "src/moved.ts"]);
    readGit(["mv", "src/second.ts", "src/doubled.ts"]);
    write("src/load.ts", 'export const load = () => [import("./old.js"), import("./new.js"), import("./moved.js"), import("./doubled.js"), import("./doubled.js")];');
    write("src/new.ts", 'export { load } from "./load.js";');
    write(helpers + "lazy-import-cycles.json", JSON.stringify({
      storage: {}, dashboard: {}, other: { "load.ts": { "old.tsx": 1, "new.ts": 1, "moved.ts": 1, "doubled.ts": 2 } },
    }));
    write("src/added.ts", moved + "\nthird(); fourth();");
    write("src/changed.ts", "keep(); existing();\n" + moved);
    write(helpers + "shape-baseline.json", '{"rule":{"file":2}}');
    commit();
    return exceptionDelta("HEAD^", path => readFileSync(join(cwd, path), "utf8"), readGit);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
