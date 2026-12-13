import { dirname } from "node:path";
import { git, metadataGitDir } from "../../support/fixtures/docs-existence.js";

export function metadataHistory(head: string): NodeJS.ProcessEnv {
  const dir = metadataGitDir();
  const cwd = dirname(dir);
  if (head.startsWith("task/")) {
    git(cwd, ["switch", "-qc", head]);
    git(cwd, ["update-ref", "refs/remotes/origin/development", "HEAD^1"]);
  }
  return { GIT_DIR: dir, GIT_WORK_TREE: cwd };
}
