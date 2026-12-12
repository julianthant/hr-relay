import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ceilings, commitFiles, draftArgs, draftResult, explorer, git, initRepo, inventoryChanges, nameCases, runNamesCheck, withTask,
} from "../../support/helpers/names-check-cases.js";

function snapshot(root: string): { branches: string; worktrees: string; status: string } {
  return {
    branches: git(root, ["branch", "--format=%(refname:short)"]),
    worktrees: git(root, ["worktree", "list", "--porcelain"]),
    status: git(root, ["status", "--porcelain"]),
  };
}

describe("names:check", () => {
  it.each(nameCases)("$label", ({ args, ok, offender }) => {
    const result = runNamesCheck(args);
    expect(result.error).toBeUndefined();
    const output = `${result.stdout}${result.stderr}`;
    if (ok) {
      expect(result.status).toBe(0);
      expect(output).toBe("");
      return;
    }
    expect(result.status).not.toBe(0);
    const lines = output.split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(offender);
  });

  it("lists off-pattern branches and worktrees twice without deleting them", () => {
    const root = mkdtempSync(join(tmpdir(), "names-check-all-"));
    const outside = mkdtempSync(join(tmpdir(), "names-check-outside-"));
    try {
      initRepo(root);
      git(root, ["branch", "staging"]);
      git(root, ["branch", "chore/leftover"]);
      git(root, ["worktree", "add", "-q", "-b", "feature/outside", outside]);
      const before = snapshot(root);
      const first = runNamesCheck(["--all"], root);
      const second = runNamesCheck(["--all"], root);
      expect(first.status).toBe(0);
      expect(second.status).toBe(0);
      expect(first.stdout).toBe(second.stdout);
      expect(first.stderr).toBe("");
      expect(first.stdout).toContain("chore/leftover");
      expect(first.stdout).toContain(outside);
      expect(snapshot(root)).toEqual(before);
    } finally {
      git(root, ["worktree", "remove", "--force", outside]);
      rmSync(outside, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits zero when every local branch and worktree matches", () => {
    const root = mkdtempSync(join(tmpdir(), "names-check-clean-"));
    try {
      initRepo(root);
      git(root, ["branch", "staging"]);
      git(root, ["worktree", "add", "-q", "-b", "task/names/other", ".worktrees/names"]);
      git(root, ["branch", "task/names/check"]);
      const result = runNamesCheck(["--all"], root);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts a good title and rejects a conventional title on the same head", () => {
    const head = ["--branch", "task/names/check", "--base", "development"] as const;
    const good = runNamesCheck([...head, "--title", "Workspace: check names"]);
    const bad = runNamesCheck([...head, "--title", "feat(ci): add names check"]);
    expect(good.status).toBe(0);
    expect(`${good.stdout}${good.stderr}`).toBe("");
    expect(bad.status).not.toBe(0);
    const lines = `${bad.stdout}${bad.stderr}`.split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("feat(ci): add names check");
  });
});

describe("task PR declarations", () => {
  it("rejects the missing Explorer reduction from #2706 b17018f518 and accepts its correction", () => {
    withTask(root => {
      commitFiles(root, { [ceilings]: { files: { [explorer]: 731 } }, "src/owned.ts": "export {};" });
      const draft = `Title: Explorer: shorten turns\nCloses #2706\n${ceilings} files src/other.ts 410 -> removed\n`;
      const missing = `${ceilings} files ${explorer} 735 -> 731`;
      const rejected = draftResult(root, draft);
      expect(rejected.status).toBe(1);
      expect(rejected.stderr.trim()).toBe(`PR_BODY: missing ${missing}`);
      expect(draftResult(root, draft + missing.replace("731", "732")).status).toBe(1);
      expect(draftResult(root, draft + missing).status).toBe(0);
    });
  });

  it("requires the budget version even when the draft lists the changed ceiling", () => {
    withTask(root => {
      const files = { [explorer]: 735 };
      commitFiles(root, { [ceilings]: { roleBudgetVersion: 1, files } });
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
      commitFiles(root, { [ceilings]: { roleBudgetVersion: 2, files: { [explorer]: 731 } } });
      const draft = `Closes #2706\n${ceilings} files ${explorer} 735 -> 731`;
      const version = `${ceilings} /roleBudgetVersion 1 -> 2`;
      expect(draftResult(root, draft).stderr.trim()).toBe(`PR_BODY: missing ${version}`);
      expect(draftResult(root, draft + "\n" + version).status).toBe(0);
    });
  });

  it("requires a draft and the task's own closing line", () => {
    withTask(root => {
      expect(runNamesCheck(["--issue", "2706"], root).stderr).toContain("--draft");
      expect(runNamesCheck(draftArgs, root).stderr).toContain("pr-body.md");
      expect(draftResult(root, "Closes #2661").stderr).toContain("Closes #2706");
      expect(draftResult(root, "Closes #2706\nCloses #2661").status).toBe(1);
      expect(draftResult(root, "Closes #2706\r\n").status).toBe(0);
    });
  });

  it.each(["Closes #2706\n---", "Closes #2706\n===", "> Quote\nCloses #2706", "- Item\nCloses #2706", "1. Item\nCloses #2706"])(
    "requires a top-level paragraph instead of %s",
    nested => {
      withTask(root => {
        const rejected = draftResult(root, nested);
        expect(rejected.status).toBe(1);
        expect(rejected.stderr.trim()).toBe("PR_BODY: expected only Closes #2706");
        expect(draftResult(root, nested + "\n\nCloses #2706").status).toBe(0);
      });
    },
  );

  it("distinguishes rules for the same source and both sides of an implied move", () => {
    withTask(root => {
      const shape = "tests/architecture/tooling/helpers/shape-baseline.json";
      const scan = "tests/architecture/logs/helpers/redaction-surface-audit/surface-module-inventory.ts";
      commitFiles(root, {
        [shape]: { complexity: { [explorer]: 2 }, depth: { [explorer]: 1 } },
        [scan]: 'const SURFACE_MODULE_DISPOSITIONS = [{ module: "src/a.ts", state: "audited" }];',
        "src/old.ts": "export {};",
      });
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
      git(root, ["mv", "src/old.ts", "src/new.ts"]);
      commitFiles(root, {
        [shape]: { complexity: { [explorer]: 1 } },
        [scan]: 'const SURFACE_MODULE_DISPOSITIONS = [{ module: "src/a.ts", state: "no-surface" }];',
      });
      const body = `Closes #2706\n- ${shape} complexity ${explorer} 2 -> 1`;
      const missing = [`${shape} depth ${explorer} 1 -> removed`, scan, "src/old.ts", "src/new.ts"];
      const result = draftResult(root, body, [shape]);
      expect(result.status).toBe(1);
      for (const line of missing) expect(result.stderr).toContain(`missing ${line}\n`);
      const move = ["src/old.ts", "Reason: Move the old module.", "src/new.ts", "Reason: Keep its callers working."];
      const complete = [body, missing[0], scan, "Reason: Register the moved module.", ...move].join("\n");
      expect(draftResult(root, complete.replace("Reason: Register the moved module.", ""), [shape]).stderr).toContain(`missing reason for ${scan}`);
      expect(draftResult(root, complete, [shape]).status).toBe(0);
    });
  });

  it("reports each changed registration, kept comment and implied path together", () => {
    withTask(root => {
      const kept = "tests/architecture/tooling/helpers/kept-comments.json";
      const inventory = "docs/guard-inventory.json";
      commitFiles(root, {
        [kept]: [{ path: "src/vendor.ts", text: "// Vendor limit" }],
        [inventory]: { guards: [{ name: "first" }, { name: "second" }] },
        "src/importer.ts": "export {};",
      });
      const draft = `Closes #2706\n${kept}\n${inventory}\nsrc/importer.tsx`;
      const result = draftResult(root, draft);
      expect(result.status).toBe(1);
      const declarations = [
        `${kept} added src/vendor.ts // Vendor limit`,
        `${inventory} added /guards first`, `${inventory} added /guards second`,
        "src/importer.ts",
      ];
      for (const declaration of declarations) expect(result.stderr).toContain(`missing ${declaration}\n`);
      const body = [draft, ...declarations, "Reason: Update the moved import."].join("\n");
      const unexplained = draftResult(root, body);
      expect(unexplained.status).toBe(1);
      for (const path of [kept, inventory]) expect(unexplained.stderr).toContain(`missing reason for ${path}`);
      const explained = body.replace("Vendor limit", "Vendor limit\nReason: Document the vendor constraint.")
        .replace("added /guards second", "added /guards second\nReason: Register the new guards.");
      expect(draftResult(root, explained).status).toBe(0);
    });
  });
});

describe("pre-review draft boundaries", () => {
  it.each(inventoryChanges)("isolates $label", ({ before, after, changes, path = "docs/guard-inventory.json" }) => {
    withTask(root => {
      commitFiles(root, { [path]: before });
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
      commitFiles(root, { [path]: after });
      const lines = changes.map(change => `${path} ${change}`);
      const missing = draftResult(root, "Closes #2706", [path]);
      expect(missing.status).toBe(1);
      for (const line of lines) expect(missing.stderr).toContain(`missing ${line}\n`);
      expect(draftResult(root, ["Closes #2706", ...lines].join("\n"), [path]).status).toBe(0);
    });
  });

  it("requires owned architecture helpers, tests and fixtures by filename alone", () => {
    withTask(root => {
      const paths = [
        "tests/architecture/logs/helpers/redaction-surface-audit/notification-surfaces.ts",
        "tests/architecture/logs/helpers/run-panel-leaf-origins.ts",
        "tests/architecture/workflow-kit/task-contract-sealing.test.ts",
        "tests/architecture/dashboard/fixtures/violation.tsx",
      ];
      commitFiles(root, Object.fromEntries(paths.map(path => [path, 'const target = ["request.reason"];'])));
      const owned = ["tests/architecture/"];
      const result = draftResult(root, "Closes #2706", owned);
      expect(result.status).toBe(1);
      for (const path of paths) expect(result.stderr).toContain(`missing ${path}\n`);
      expect(draftResult(root, ["Closes #2706", ...paths].join("\n"), owned).status).toBe(0);
    });
  });

  it("checks required guard names independently of unchanged guard rows", () => {
    withTask(root => {
      const path = "docs/guard-inventory.json";
      const inventory = (name: string) => ({
        guards: [{ name: "first" }, { name: "second" }],
        rebuildRatchetActivation: { requiredGuardNames: [name] },
      });
      commitFiles(root, { [path]: inventory("first") });
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
      commitFiles(root, { [path]: inventory("second") });
      const draft = `Closes #2706\n${path} removed /rebuildRatchetActivation/requiredGuardNames first`;
      const added = `${path} added /rebuildRatchetActivation/requiredGuardNames second`;
      const result = draftResult(root, draft, [path]);
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(`PR_BODY: missing ${added}`);
      expect(draftResult(root, `${draft}\n${added}`, [path]).status).toBe(0);
    });
  });

  it("requires each changed coverage and ratchet setting in an owned inventory", () => {
    withTask(root => {
      const path = "docs/guard-inventory.json";
      const inventory = (floor: number, state: string) => ({
        coveragePolicy: {
          minimumFloors: { global: floor, safetyCritical: 80 },
          branchPolicy: { phase2Global: floor },
          exclusionListSha256: String(floor),
        },
        rebuildRatchetActivation: { requiredGuardNames: ["first"], state, sourceRoot: state },
      });
      commitFiles(root, { [path]: inventory(60, "before") });
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
      commitFiles(root, { [path]: inventory(61, "after") });
      const settings = [
        "coveragePolicy.minimumFloors.global", "coveragePolicy.branchPolicy.phase2Global",
        "coveragePolicy.exclusionListSha256", "rebuildRatchetActivation.state", "rebuildRatchetActivation.sourceRoot",
      ].map(key => `${path} changed /${key.replaceAll(".", "/")}`);
      const draft = ["Closes #2706", ...settings.slice(1)].join("\n");
      const missing = draftResult(root, "Closes #2706", [path]);
      expect(missing.status).toBe(1);
      for (const setting of settings) expect(missing.stderr).toContain(`missing ${setting}\n`);
      expect(draftResult(root, draft, [path]).stderr.trim()).toBe(`PR_BODY: missing ${settings[0]}`);
      expect(draftResult(root, `${draft}\n${settings[0]}`, [path]).status).toBe(0);
    });
  });

  it.each(["architectureRoot", "testScript", "future/setting~1"])("requires a declaration when only %s changes", key => {
    withTask(root => {
      const path = "docs/guard-inventory.json";
      const inventory = { architectureRoot: "tests/architecture", testScript: "test:architecture", "future/setting~1": true };
      commitFiles(root, { [path]: inventory });
      git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
      commitFiles(root, { [path]: { ...inventory, [key]: "replacement" } });
      const declaration = `${path} changed /${key === "future/setting~1" ? "future~1setting~01" : key}`;
      const result = draftResult(root, "Closes #2706", [path]);
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(`PR_BODY: missing ${declaration}`);
      expect(draftResult(root, `Closes #2706\n${declaration}`, [path]).status).toBe(0);
    });
  });

  it("ignores a reference destination and multiline title but accepts the same lines in prose", () => {
    withTask(root => {
      const path = "tests/architecture/example.ts";
      commitFiles(root, { [path]: "export {};" });
      const destination = `[example]:\n${path}\n\nCloses #2706`;
      const title = `[example]: /example "Title\nCloses #2706\n"\n\n${path}`;
      const missing = draftResult(root, destination, [path]);
      expect(missing.status).toBe(1);
      expect(missing.stderr.trim()).toBe(`PR_BODY: missing ${path}`);
      const unclosed = draftResult(root, title, [path]);
      expect(unclosed.status).toBe(1);
      expect(unclosed.stderr.trim()).toBe("PR_BODY: expected only Closes #2706");
      expect(draftResult(root, `${destination}\n${path}`, [path]).status).toBe(0);
      expect(draftResult(root, `${title}\nCloses #2706`, [path]).status).toBe(0);
    });
  });

  it("ignores both multiline and single-line code spans", () => {
    withTask(root => {
      const path = "tests/architecture/example.ts";
      commitFiles(root, { [path]: "export {};" });
      const hidden = ["Example: `", "Closes #2706", path, "`"].join("\n");
      const result = draftResult(root, hidden, [path]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("expected only Closes #2706");
      expect(result.stderr).toContain(`missing ${path}`);
      expect(draftResult(root, "Closes #2706\n- `" + path + "`", [path]).status).toBe(1);
      for (const closing of ["# Closes #2706", "Closes #27`x`06", "Closes #2706`x`", "- Closes #2706"]) {
        expect(draftResult(root, closing + "\n" + path, [path]).stderr.trim()).toBe("PR_BODY: expected only Closes #2706");
      }
      expect(draftResult(root, "Closes #2706\n- **" + path + "**", [path]).status).toBe(0);
      expect(draftResult(root, "Closes #2706\n# " + path, [path]).status).toBe(0);
      expect(draftResult(root, "Closes #2706\ntests/`x`architecture/example.ts", [path]).status).toBe(1);
      expect(draftResult(root, "Closes #2706\ntests&#47;architecture&sol;example.ts", [path]).status).toBe(0);
    });
  });

  it.each(["[link]", "![image]"])("ignores %s destinations and titles for all draft checks", label => {
    withTask(root => {
      const path = "tests/architecture/example.ts";
      commitFiles(root, { [path]: "export {};" });
      const hidden = `${label}(\n${path}\n"Title\nCloses #2706\nReason: Hidden.\n")`;
      const result = draftResult(root, hidden);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("expected only Closes #2706");
      expect(result.stderr).toContain(`missing ${path}`);
      const draft = `Closes #2706\n${path}\n${label}(/url "Title\n${path}\nReason: Hidden.\n")`;
      expect(draftResult(root, draft).stderr.trim()).toBe(`PR_BODY: missing reason for ${path}`);
      expect(draftResult(root, `${hidden}\n\nCloses #2706\n${path}\nReason: Visible.`).status).toBe(0);
    });
  });

  it.each(["**Checks passed**", "docs/guard-inventory.json removed stale", "Reason:   "])(
    "rejects %s as an implied edit explanation",
    following => {
      withTask(root => {
        commitFiles(root, { "src/implied.ts": "export {};" });
        const draft = "Closes #2706\nsrc/implied.ts\n";
        const result = draftResult(root, draft + following);
        expect(result.status).toBe(1);
        expect(result.stderr.trim()).toBe("PR_BODY: missing reason for src/implied.ts");
        expect(draftResult(root, draft + "Reason: Update the import.").status).toBe(0);
      });
    },
  );

  it("ignores ordered-list fences and keeps declarations after inline comment examples", () => {
    withTask(root => {
      const path = "tests/architecture/logs/helpers/assistant-tool-egress.ts";
      commitFiles(root, { [path]: "export {};" });
      const hidden = `Closes #2706\n\n1. ~~~text\n   ${path}\n   ~~~`;
      expect(draftResult(root, hidden, [path]).stderr.trim()).toBe(`PR_BODY: missing ${path}`);
      const visible = "Use `<!--` for a comment.\n\nCloses #2706\n" + path;
      expect(draftResult(root, visible, [path]).status).toBe(0);
    });
  });

  it("requires visible reasoning immediately after an implied path and ignores an indented opener", () => {
    withTask(root => {
      commitFiles(root, { "src/implied.ts": "export {};" });
      const bare = "Closes #2706\nsrc/implied.ts";
      expect(draftResult(root, bare).stderr).toContain("reason for src/implied.ts");
      expect(draftResult(root, `${bare}\n<!-- Update the import. -->`).status).toBe(1);
      expect(draftResult(root, `    ~~~\n${bare}\nReason: Update the moved import.`).status).toBe(0);
    });
  });

  it("uses Git directory claims without including adjacent paths", () => {
    withTask(root => {
      commitFiles(root, { "scripts/ci/sub/check.ts": "export {};", "scripts/ci-extra/task.ts": "export {};" });
      const result = draftResult(root, "Closes #2706", ["scripts/ci/"]);
      expect(result.stderr.trim()).toBe("PR_BODY: missing scripts/ci-extra/task.ts");
      expect(draftResult(root, "Closes #2706\nscripts/ci-extra/task.ts\nReason: Update the moved import.", ["scripts/ci/"]).status).toBe(0);
    });
  });

  it.each([
    ["backticks", "````md", "````"],
    ["tildes", "  ~~~", "  ~~~~"],
    ["indented false closer", "```md\n    ```", "```"],
    ["HTML comments", "<!--", "-->"],
    ["HTML blocks", "<div>", "</div>\n"],
  ])("ignores declarations inside %s and accepts visible lines", (_, start, end) => {
    withTask(root => {
      commitFiles(root, { "src/implied.ts": "export {};" });
      const visible = "Closes #2706\nsrc/implied.ts\nReason: Update the moved import.";
      const hidden = [start, visible, end].join("\n");
      const result = draftResult(root, hidden);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("expected only Closes #2706");
      expect(result.stderr).toContain("missing src/implied.ts");
      expect(draftResult(root, `${hidden}\n${visible}`).status).toBe(0);
    });
  });
});
