import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const LARGE_FOLDER = 10_000;
const MAP_FOLDER = 2_000;
const GUIDE_LIMIT = 200;
const ROOTS = ["src", "scripts", "tests/architecture"];
const ROOT_GUIDES = new Set(["src", "scripts"]);
const MAP_PATH = "docs/reference/codebase-structure.md";

describe("folder guides", () => {
  it("reports a 10,001-line leaf, a 201-line guide, and a folder without its own map row", () => {
    const files = new Map([
      ["AGENTS.md", "# Repository\n"],
      ["src/example/module.ts", "// source\n".repeat(10_001)],
      ["docs/example/AGENTS.md", "# Instruction\n".repeat(201)],
    ]);
    const map = "| `src/` | Source includes `src/example/`. |\n| `src/example/deeper/` | Import `module.ts`. |";
    assert.deepEqual(auditFolderGuides(files, map), [
      "src/example/: Add AGENTS.md or guide every child folder over 2,000 lines.",
      "src/example/: Add a folder row to docs/reference/codebase-structure.md.",
      "docs/example/AGENTS.md: 201 lines exceeds the 200-line limit.",
    ]);
  });

  it("accepts large folders with a guide or complete child coverage and enforces strict thresholds", () => {
    const files = new Map([
      ["AGENTS.md", "# Instruction\n".repeat(200)],
      ["src/backend/AGENTS.md", "# Backend\n"],
      ["src/backend/systems/alpha/module.ts", "// source\n".repeat(10_001)],
      ["src/backend/systems/alpha/AGENTS.md", "# Alpha\n"],
      ["src/backend/systems/beta/module.ts", "// source\n".repeat(2_001)],
      ["src/backend/systems/beta/AGENTS.md", "# Beta\n"],
      ["src/backend/systems/small/module.ts", "// source\n".repeat(2_000)],
      ["scripts/checks/module.ts", "// source\n".repeat(10_000)],
    ]);
    const map = [
      "| `src/` and `scripts/` | Repository roots. |",
      "| `src/backend/` | Backend source. |",
      "| `scripts/checks/` | Import `module.ts`. |",
      "### Backend",
      "| `systems/` | System adapters. |",
      "| `systems/alpha/` and `systems/beta/` | Import each `module.ts`. |",
    ].join("\n");
    assert.deepEqual(auditFolderGuides(files, map), []);
    files.delete("src/backend/systems/beta/AGENTS.md");
    assert.deepEqual(auditFolderGuides(files, map), [
      "src/backend/systems/: Add AGENTS.md or guide every child folder over 2,000 lines.",
    ]);
  });

  it("checks the repository's guides and codebase map", () => {
    const files = gitVisibleFiles([...ROOTS, "AGENTS.md", ":(glob)**/AGENTS.md"])
      .filter(path => posix.basename(path) === "AGENTS.md" || sourceRoot(path) !== undefined)
      .map(path => [path, readFileSync(join(REPO_ROOT, path), "utf8")] as const);
    assert.deepEqual(auditFolderGuides(files, readFileSync(join(REPO_ROOT, MAP_PATH), "utf8")), []);
  });
});

function sourceRoot(path: string): string | undefined {
  return /\.tsx?$/u.test(path) ? ROOTS.find(root => path.startsWith(`${root}/`)) : undefined;
}

function lineCount(content: string): number {
  return content.split("\n").length - Number(content === "" || content.endsWith("\n"));
}

function mappedFolders(map: string): Set<string> {
  const folders = new Set<string>();
  let backendTable = false;
  for (const line of map.split("\n")) {
    if (line.startsWith("#")) backendTable = line.trim() === "### Backend";
    if (!line.startsWith("|")) continue;
    const pathCell = line.split("|", 2)[1] ?? "";
    for (const [, folder] of pathCell.matchAll(/`([a-z0-9/-]+)\/`/gu)) {
      folders.add(backendTable ? `src/backend/${folder}` : folder);
    }
  }
  return folders;
}

function auditFolderGuides(files: Iterable<readonly [string, string]>, map: string): string[] {
  const guides = new Map<string, number>();
  const folderLines = new Map<string, number>();

  for (const [path, content] of files) {
    if (posix.basename(path) === "AGENTS.md") guides.set(path, lineCount(content));
    const root = sourceRoot(path);
    if (!root) continue;

    const lines = lineCount(content);
    const parentOfRoot = posix.dirname(root);
    for (let folder = posix.dirname(path); folder !== parentOfRoot; folder = posix.dirname(folder)) {
      folderLines.set(folder, (folderLines.get(folder) ?? 0) + lines);
    }
  }

  return guideViolations(guides, folderLines, mappedFolders(map));
}

function guideViolations(guides: ReadonlyMap<string, number>, folderLines: ReadonlyMap<string, number>, mapped: ReadonlySet<string>): string[] {
  const violations: string[] = [];
  for (const [folder, lines] of [...folderLines].sort(([left], [right]) => left.localeCompare(right))) {
    const guide = ROOT_GUIDES.has(folder) ? "AGENTS.md" : `${folder}/AGENTS.md`;
    if (lines > LARGE_FOLDER && !guides.has(guide)) {
      const sizableChildren = [...folderLines].filter(([child, size]) =>
        posix.dirname(child) === folder && size > MAP_FOLDER);
      if (sizableChildren.length === 0 || sizableChildren.some(([child]) => !guides.has(`${child}/AGENTS.md`))) {
        violations.push(`${folder}/: Add AGENTS.md or guide every child folder over 2,000 lines.`);
      }
    }
    if (lines > MAP_FOLDER && !mapped.has(folder)) {
      violations.push(`${folder}/: Add a folder row to ${MAP_PATH}.`);
    }
  }
  for (const [path, lines] of [...guides].sort(([left], [right]) => left.localeCompare(right))) {
    if (lines > GUIDE_LIMIT) violations.push(`${path}: ${lines} lines exceeds the 200-line limit.`);
  }
  return violations;
}
