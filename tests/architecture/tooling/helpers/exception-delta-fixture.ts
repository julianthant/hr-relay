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
    write("src/removed.ts", moved);
    write("src/changed.ts", "keep(); existing();");
    commit();
    rmSync(join(cwd, "src/removed.ts"));
    write("src/added.ts", moved + "\nthird(); fourth();");
    write("src/changed.ts", "keep(); existing();\n" + moved);
    write(helpers + "shape-baseline.json", '{"rule":{"file":2}}');
    commit();
    return exceptionDelta("HEAD^", path => readFileSync(join(cwd, path), "utf8"), readGit);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function replayDelta() {
  const cwd = mkdtempSync(join(tmpdir(), "relay-replay-"));
  const base = "73601595b6546f4d61f4cd1dd6f35a7bae368942";
  const head = "4e9c2de19b6c81e25f31fb84989101703414b80f";
  const times = new Map<string, number>();
  const readGit: typeof git = (args, input) => {
    const start = performance.now();
    const data = execFileSync("git", args, { cwd, input, maxBuffer: 128 * 1024 * 1024 });
    const key = args.includes("-U0") ? "patch" : args[0];
    times.set(key, (times.get(key) ?? 0) + performance.now() - start);
    return data;
  };
  try {
    const setup = (...args: string[]) => execFileSync("git", args, { cwd });
    setup("init", "-q");
    setup("remote", "add", "origin", "https://github.com/julianthant/hr-relay.git");
    setup("fetch", "--quiet", "--no-tags", "--filter=blob:none", "--depth=2", "origin", head);
    setup("checkout", "--quiet", "--detach", head);
    const start = performance.now();
    const findings = exceptionDelta(base, path => readFileSync(join(cwd, path), "utf8"), readGit);
    process.stdout.write("REPLAY3175 " + JSON.stringify({ total: performance.now() - start, git: Object.fromEntries(times), findings }) + "\n");
    return findings;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
