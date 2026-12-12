import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const policy = (native: string[]) => `export const NATIVE_FILES: readonly string[] = ${JSON.stringify(native)};
export const SERIAL_FILES: readonly string[] = [];
export const SERIAL_STORAGE_FILES: readonly string[] = [];
`;

export function createFixture(roots: string[], durations: Record<string, number> = {}) {
  const root = mkdtempSync(join(tmpdir(), "affected-tests-"));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  function write(path: string, content: string): void {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  function commit(): string {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c",
      "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
    return git("rev-parse", "HEAD");
  }
  git("init", "--quiet");
  write("scripts/test/ci-durations.json", JSON.stringify(durations));
  write("scripts/test/ci-files.ts", policy([]));
  return { root, git, write, commit };
}
