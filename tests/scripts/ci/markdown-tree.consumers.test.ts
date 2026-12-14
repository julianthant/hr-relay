import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { cases, implied } from "../../support/fixtures/ci/markdown/consumers.js";
import { MAP_PAGE } from "../../support/fixtures/docs-existence.js";
import { commitFiles, draftResult, git, withTask } from "../../support/helpers/names-check-cases.js";

it.each(cases)("$cli checks $label", ({ cli, body, errors, page }) => {
  withTask(root => {
    if (cli === "docs") {
      const base = page ? { [MAP_PAGE]: page.before, [page.path]: "export const old = 1;" } : { [MAP_PAGE]: "See `src/implied.ts`." };
      commitFiles(root, page?.sibling ? { ...base, [page.sibling]: "Other design" } : base);
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
    }
    commitFiles(root, page ? { [page.path]: "export {};", [MAP_PAGE]: page.after } : { [implied]: "export {};" });
    const result = cli === "names" ? draftResult(root, body) : spawnSync(process.execPath, [
      resolve("scripts/ci/docs-existence.ts"), "--draft", "-",
    ], { cwd: root, input: body, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(errors.length ? 1 : 0);
    for (const error of errors) expect(result.stderr).toContain(error);
  });
});
