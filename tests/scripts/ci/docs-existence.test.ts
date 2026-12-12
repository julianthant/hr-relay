import { describe, expect, it } from "vitest";
import { checkDocsExistence } from "../../../scripts/ci/docs-existence.js";
import { MAP_PAGE, baseTexts, baseTracked, failingMaps, passingMaps, scriptNames } from "../../support/fixtures/docs-existence.js";

function check(texts: Record<string, string>, tracked: readonly string[] = []): string[] {
  return checkDocsExistence({
    texts: { ...baseTexts, ...texts },
    tracked: [...baseTracked, ...tracked],
    scripts: scriptNames,
  });
}

describe("docs existence: npm scripts", () => {
  it.each([
    "Run `npm run docs:check`.",
    "Run npm run docs:check.",
    "`npm run profile:<staging|development> -- --x`",
    "start: npm run profile:${profile}",
    'npm run "test:$project" -- file',
    "Run `npm run <name>`.",
  ])("passes %s", (text) => {
    expect(check({ "README.md": text })).toEqual([]);
  });

  it.each([
    { file: "src/dashboard/MOCKS.md", text: "(`npm run mocks`)", name: "mocks" },
    { file: "scripts/dev/start.ts", text: 'print("npm run gone")', name: "gone" },
    { file: "README.md", text: "`npm run absent:<id>`", name: "absent:" },
  ])("fails $name in $file", ({ file, text, name }) => {
    const problems = check({ [file]: text });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(file);
    expect(problems[0]).toContain(`npm run ${name}`);
  });
});

describe("docs existence: index rows", () => {
  it("passes a page indexed only in its folder README", () => {
    expect(check({})).toEqual([]);
  });

  it.each(["docs/orphan.md", "docs/decisions/orphan.md"])("fails the unindexed page %s", (page) => {
    const problems = check({}, [page]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(page);
  });
});

describe("docs existence: codebase map", () => {
  it.each(passingMaps)("passes $label", ({ text }) => {
    expect(check({ [MAP_PAGE]: text })).toEqual([]);
  });

  it.each(failingMaps)("fails $label", ({ text, section, path }) => {
    const problems = check({ [MAP_PAGE]: text });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(section);
    expect(problems[0]).toContain(path);
  });
});
