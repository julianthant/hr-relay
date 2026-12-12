import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export function metadataHistory(head: string): NodeJS.ProcessEnv {
  if (!head.startsWith("task/")) return {};
  const cwd = mkdtempSync(join(tmpdir(), "names-check-metadata-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", head], { cwd });
  execFileSync("git", ["-c", "user.name=metadata", "-c", "user.email=metadata@example.com",
    "commit", "--allow-empty", "-qm", "base"], { cwd });
  execFileSync("git", ["update-ref", "refs/remotes/origin/development", "HEAD"], { cwd });
  return { GIT_DIR: join(cwd, ".git"), GIT_WORK_TREE: cwd };
}
