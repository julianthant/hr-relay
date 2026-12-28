import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import { gitInCheckout, initGitCheckout } from "../checkout-git.js";

const policy = (native: string[]) => `export const NATIVE_FILES: readonly string[] = ${JSON.stringify(native)};
export const SERIAL_FILES: readonly string[] = [];
export const SERIAL_STORAGE_FILES: readonly string[] = [];
`;

export function fixture(durations: Record<string, number> = {}) {
  const root = initGitCheckout("fixture");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => gitInCheckout(root, args);
  function write(path: string, content: string): void {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  function commit(): string {
    git("add", ".");
    git("commit", "--quiet", "-m", "fixture");
    return git("rev-parse", "HEAD");
  }
  write("scripts/test/ci-durations.json", JSON.stringify(durations));
  write("scripts/test/landing-weights.json", "[]");
  write("scripts/test/landing-sessions.json", "[]");
  write("scripts/test/ci-files.ts", policy([]));
  return { root, git, write, commit };
}
