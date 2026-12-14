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

describe("Markdown nodes in documentation", () => {
  it("resolves an index reference with a title and fragment", () => {
    expect(check({ "docs/decisions/README.md": '[Page][p]\n\n[p]: dashboard-startup-speed.md#top "Title"' })).toEqual([]);
  });

  it("rejects a link example as the only index entry", () => {
    expect(check({ "docs/decisions/README.md": "`[Page](dashboard-startup-speed.md)`" })).toEqual([
      "docs/decisions/dashboard-startup-speed.md: no row in docs/README.md or its folder's README.md",
    ]);
  });

  it("checks inline code in map links and leaves code blocks to the impact check", () => {
    const problems = check({ [MAP_PAGE]: "[`gone.ts`](README.md)\n\n```\n`example.ts`\n```" });
    expect(problems).toEqual([`${MAP_PAGE}: : gone.ts is not in the tree`]);
  });

  it("ignores paths in a comment and script examples in link titles", () => {
    expect(check({ [MAP_PAGE]: '<!-- `gone.ts` -->\n\n[Page](/page "npm run absent")' })).toEqual([]);
  });
});
