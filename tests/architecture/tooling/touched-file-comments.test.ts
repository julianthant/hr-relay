import { describe, expect, it } from "vitest";
import { developmentRatchetBase } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, git } from "./helpers/development-ratchet.js";
import { auditKeptComments, auditTouchedFile, readChangedSources, keptCommentLedger } from "./helpers/touched-file-comments.js";

function ledgerAt(commit: string) {
  const path = "tests/architecture/tooling/helpers/kept-comments.json";
  return keptCommentLedger.parse(JSON.parse(git(["show", `${commit}:${path}`]).toString("utf8")));
}

const proof = {
  source: "https://example.org/vendor",
  ruling: "https://github.com/julianthant/hr-relay/issues/1#issuecomment-1",
};
const sourcePath = "src/example.ts";
const statement = "export const value = 1;";

describe("touched-file comments", () => {
  it.skipIf(developmentRatchetTarget() !== "development")("reports comments in changed TypeScript files", () => {
    const base = developmentRatchetBase(git);
    const keptComments = ledgerAt("HEAD");
    const violations = readChangedSources(git, base).flatMap(file => auditTouchedFile(file, keptComments));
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

  it("matches every exception to a live comment and proof", () => {
    const base = developmentRatchetTarget() === "development" ? ledgerAt(developmentRatchetBase(git)) : [];
    expect(auditKeptComments(ledgerAt("HEAD"), base, path => {
      if (!git(["ls-tree", "HEAD", "--", path]).toString("utf8").startsWith("100")) return undefined;
      return git(["show", `HEAD:${path}`]).toString("utf8");
    })).toEqual([]);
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
    const kept = [{ path: sourcePath, text, ...proof }];
    const unapproved = [{ path: sourcePath, text, source: proof.source }];
    expect(auditTouchedFile({ path: sourcePath, after: text }, unapproved)).toEqual([`${sourcePath}:1: ${text}`]);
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

describe("kept comment ledger", () => {
  const text = "// The vendor rejects empty requests.";
  const entry = { path: sourcePath, text, ...proof };

  it("rejects two unapproved jsdom exemptions from #2717 at 98f8af4af7 and accepts their removal", () => {
    const directive = "// @vitest-environment jsdom";
    const paths = ["tests/search.test.ts", "tests/reply.test.ts"];
    const additions = paths.map(path => ({ path, text: directive, source: proof.source }));
    const read = () => `${directive}\n${statement}`;
    expect(auditKeptComments(additions, [], read)).toEqual(
      paths.map(path => `${path}: new exception requires operator ruling URL`),
    );
    expect(auditKeptComments([], [], read)).toEqual([]);
    for (const path of paths) expect(auditTouchedFile({ path, after: read() })).toEqual([]);
  });

  it.each([
    ["deleted file", undefined],
    ["deleted comment", statement],
    ["string literal", JSON.stringify(text)],
    ["extra space", `${text} `],
    ["two occurrences", `${text}\n${text}`],
  ])("rejects a retained entry with %s", (_, after) => {
    expect(auditKeptComments([entry], [entry], () => after))
      .toEqual([`${sourcePath}: expected exactly one matching comment token`]);
  });

  it("checks unchanged files and rejects duplicate entries and redundant directives", () => {
    const read = (path: string) => path === sourcePath ? text : undefined;
    expect(auditKeptComments([entry], [], read)).toEqual([]);
    expect(auditKeptComments([entry, entry], [], read)).toEqual([`${sourcePath}: duplicate exception`]);
    const directive = { ...entry, text: "// @vitest-environment jsdom" };
    expect(auditKeptComments([directive], [], () => directive.text))
      .toEqual([`${sourcePath}: tool directive needs no exception`]);
  });

  it.each(["https://example.org?version=2", "https://example.org#contract"])(
    "accepts a source with no path before its query or fragment %s", source => {
      const kept = [{ ...entry, source }];
      expect(auditKeptComments(kept, [], () => text)).toEqual([]);
      expect(auditTouchedFile({ path: sourcePath, after: text }, kept)).toEqual([]);
    },
  );

  it.each([
    { source: "http://example.org?version=2", ruling: proof.ruling, field: "source" },
    { source: "https://user@example.org#contract", ruling: proof.ruling, field: "source" },
    { source: "https://example.org?version= 2", ruling: proof.ruling, field: "source" },
    { source: " https://example.org", ruling: proof.ruling, field: "source" },
    { source: "invalid", ruling: proof.ruling, field: "source" },
    { source: proof.source, ruling: "https://example.org", field: "operator ruling" },
  ])("rejects invalid proof $source $ruling even on existing entries", ({ source, ruling, field }) => {
    const kept = [{ path: sourcePath, text, source, ruling }];
    expect(auditKeptComments(kept, kept, () => text))
      .toEqual([`${sourcePath}: retained exception requires ${field} URL`]);
    expect(auditTouchedFile({ path: sourcePath, after: text }, kept)).toEqual([`${sourcePath}:1: ${text}`]);
  });
});
