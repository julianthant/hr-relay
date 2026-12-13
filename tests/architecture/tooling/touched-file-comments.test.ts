import { describe, expect, it } from "vitest";
import { developmentRatchetBase } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, git } from "./helpers/development-ratchet.js";
import keptComments from "./helpers/kept-comments.json" with { type: "json" };
import { auditTouchedFile, changedTypeScriptFiles, readChangedSources } from "./helpers/touched-file-comments.js";

const sourcePath = "src/example.ts";
const statement = "export const value = 1;";

describe("touched-file comments", () => {
  it.skipIf(developmentRatchetTarget() !== "development")("reports comments in changed TypeScript files", () => {
    const base = developmentRatchetBase(git);
    const violations = changedTypeScriptFiles(git, base).flatMap(({ path, status }) => auditTouchedFile({
      path,
      before: status === "A" ? undefined : git(["show", `${base}:${path}`]).toString("utf8"),
      after: git(["show", `HEAD:${path}`]).toString("utf8"),
    }, keptComments));
    expect(violations).toEqual([]);
  });

  it("batches committed sources by revision and keeps additions out of the base read", () => {
    const added = "tests/new file.tsx";
    const batches: string[] = [];
    const files = readChangedSources(([command, , revision, , ...paths], input) => {
      if (command === "diff") return Buffer.from(`M\0${sourcePath}\0A\0${added}\0`);
      if (command === "ls-tree") return Buffer.from(paths.map(path => `100644 blob ${revision}-${path.length}\t${path}\0`).join(""));
      if (command !== "cat-file" || !input) throw new Error("Expected a nonempty blob batch");
      batches.push(input);
      return Buffer.from(input.trimEnd().split("\n").map(oid => `${oid} blob ${oid.length}\n${oid}\n`).join(""));
    }, "base");
    expect(batches).toHaveLength(2);
    expect(files).toEqual([
      { path: sourcePath, before: `base-${sourcePath.length}`, after: `HEAD-${sourcePath.length}` },
      { path: added, before: undefined, after: `HEAD-${added.length}` },
    ]);
    expect(batches).toContain(`base-${sourcePath.length}\n`);
  });

  it("fails when a changed source is missing from the committed tree", () => {
    expect(() => readChangedSources(([command]) => Buffer.from(command === "diff" ? `A\0${sourcePath}\0` : ""), "base"))
      .toThrow(sourcePath);
  });

  it.each([
    "// explain the declaration",
    "/* explain the declaration */",
    "/** explain the declaration */",
  ])("reports an ordinary comment %s at its starting line", comment => {
    const after = `\n${comment}\n${statement}\n`;
    expect(auditTouchedFile({ path: sourcePath, after })).toEqual([`${sourcePath}:2: ${comment}`]);
  });

  it("reports the unchanged comment that blocked #2356 in a changed test file", () => {
    const path = "tests/scripts/test/ci-files.workflow.test.ts";
    const comment = "// The required result runs in the calling workflow.";
    const before = `${comment}\nconst jobs = runners + 1;\n`;
    const after = `${comment}\nconst jobs = runners + callerResultRunners;\n`;
    expect(auditTouchedFile({ path, before, after })).toEqual([`${path}:1: ${comment}`]);
  });

  it.each([
    "#!/usr/bin/env node",
    "// @ts-expect-error: The test supplies an invalid value.",
    "/* eslint-disable-next-line no-console -- This is a command-line entry point. */",
    "/* v8 ignore next */",
    'export const url = "https://example.com/*";',
    'export const glob = "**/*.test.ts";',
    "export const path = `https://example.com/${slug}/*`;",
    String.raw`export const pattern = /https?:\/\//;`,
  ])("accepts a directive or comment-like source text %s", source => {
    expect(auditTouchedFile({ path: sourcePath, after: `${source}\n${statement}\n` })).toEqual([]);
  });

  it.each([
    "// @ts-ignore",
    "// @ts-expect-error:",
    "// eslint-disable-next-line no-console",
  ])("reports a suppression without a reason %s", comment => {
    expect(auditTouchedFile({ path: sourcePath, after: `${comment}\n${statement}\n` }))
      .toEqual([`${sourcePath}:1: ${comment}`]);
  });

  it("accepts a Vitest environment directive on the first line only", () => {
    const directive = "// @vitest-environment jsdom";
    expect(auditTouchedFile({ path: sourcePath, after: `${directive}\n${statement}\n` })).toEqual([]);
    expect(auditTouchedFile({ path: sourcePath, after: `${statement}\n${directive}\n` }))
      .toEqual([`${sourcePath}:2: ${directive}`]);
    expect(auditTouchedFile({ path: sourcePath, after: `${directive} for the DOM\n${statement}\n` }))
      .toEqual([`${sourcePath}:1: ${directive} for the DOM`]);
  });

  it("treats JSX text as source and reports comments in JSX expressions", () => {
    const path = "src/example.tsx";
    const after = "export const page = <main>// literal{/* actual */}</main>;";
    expect(auditTouchedFile({ path, after })).toEqual([`${path}:1: /* actual */`]);
  });

  it("reports trailing comments and comments inside template substitutions", () => {
    const after = "export const text = `first ${/* inside */ value} last`;\n// trailing";
    expect(auditTouchedFile({ path: sourcePath, after })).toEqual([
      `${sourcePath}:1: /* inside */`,
      `${sourcePath}:2: // trailing`,
    ]);
  });

  it.each([
    { after: `${statement}\n/** trailing */\n`, expected: ["2: /** trailing */"] },
    { after: `${statement}\n// line\n/** block */`, expected: ["2: // line", "3: /** block */"] },
    { after: "/** only */", expected: ["1: /** only */"] },
  ])("reports end-of-file JSDoc comments in $after", ({ after, expected }) => {
    expect(auditTouchedFile({ path: sourcePath, after }))
      .toEqual(expected.map(violation => `${sourcePath}:${violation}`));
  });

  it("matches a kept comment by path and exact text", () => {
    const text = "// The vendor rejects empty requests.";
    const kept = [{ path: sourcePath, text }];
    expect(auditTouchedFile({ path: sourcePath, after: `${text}\n${statement}` }, kept)).toEqual([]);
    expect(auditTouchedFile({ path: "src/other.ts", after: `${text}\n${statement}` }, kept))
      .toEqual([`src/other.ts:1: ${text}`]);
    expect(auditTouchedFile({ path: sourcePath, after: `${text} \n${statement}` }, kept))
      .toEqual([`${sourcePath}:1: ${text} `]);
  });

  it("exempts a change confined to import declarations", () => {
    const body = "// existing comment\nexport const value = imported;\n";
    const before = `import { imported } from "./old.js";\n\n${body}`;
    const after = `import {\n  imported,\n} from "./new.js";\n\n${body}`;
    expect(auditTouchedFile({ path: sourcePath, before, after })).toEqual([]);
  });

  it("reports a comment added within an import declaration", () => {
    const before = `import { imported } from "./old.js";\n${statement}\n`;
    const after = `import { /* added */ imported } from "./new.js";\n${statement}\n`;
    expect(auditTouchedFile({ path: sourcePath, before, after })).toEqual([`${sourcePath}:1: /* added */`]);
  });
});
