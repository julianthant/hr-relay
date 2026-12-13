import { readFileSync } from "node:fs";
import { draftProblems } from "../../../scripts/ci/names-check-obligations.js";
import { describe, expect, it } from "vitest";
import { developmentRatchetBase } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, git } from "./helpers/development-ratchet.js";
import keptComments from "./helpers/kept-comments.json" with { type: "json" };
import { auditChanges, auditTouchedFile } from "./helpers/touched-file-comments.js";

const sourcePath = "src/example.ts";
const statement = "export const value = 1;";

describe("touched-file comments", () => {
  it.skipIf(developmentRatchetTarget() !== "development")("reports comments in changed TypeScript files", () => {
    const base = developmentRatchetBase(git);
    const violations = auditChanges(git, base, keptComments);
    expect(violations).toEqual([]);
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

describe("deleted obligations", () => {
  it("tracks each removed requirement while ignoring prose, directives and literal text", () => {
    const before = [
      '// A plain explanation.',
      'const text = "// Never certify damage";',
      '// @ts-expect-error: must reject the invalid value',
      'invalid();',
      '/** Bind the profile',
      ' * at module initialization. */',
      '// Save before',
      '// loading the module.',
      'load();',
      '// Columns follow INTERRUPTS: the pending interrupt before the event.',
      '// Before this refactor, both calls lived here.',
      '// After the migration, the old names were removed.',
      '// Save after binding the profile.',
      statement,
    ].join("\n");
    expect(auditTouchedFile({ path: sourcePath, before, after: statement })).toEqual([
      "src/example.ts:5: deleted obligation: Bind the profile at module initialization.",
      "src/example.ts:7: deleted obligation: Save before loading the module.",
      "src/example.ts:10: deleted obligation: Save after binding the profile.",
    ]);
  });

  it.each(["must", "only", "never", "requires", "cannot", "order"])("tracks removed %s language", word => {
    const before = `// Profile ${word} bind.\n${statement}`;
    expect(auditTouchedFile({ path: sourcePath, before, after: "" }))
      .toEqual([`src/example.ts:1: deleted obligation: Profile ${word} bind.`]);
  });
});

it.each([
  ["tests/each.test.ts", 'it.each(rows)("checks binding", () => { expect(profileBinding.phase).toBe("module initialization"); });'],
  ["tests/run.test.ts", 'test.runIf(true)("checks binding", () => { expect(profileBinding.phase).toBe("module initialization"); });'],
  ["src/profile.ts", 'type Profile = "staging" | "development";'],
  [".oxlintrc.json", '{"rules":{"no-console":"error"}}'],
  ["tests/profile.test.ts", 'it("checks module initialization", () => { expect(profileBinding.phase).toBe("module initialization"); });'],
])("requires changed profile enforcement in %s even for a deleted source file", (path, proof) => {
  const before = "// Profile binding occurs at module initialization.";
  const read = (prior: string) => (args: string[]) => {
    if (args[0] === "diff") return Buffer.from(`D\0src/old.ts\0M\0${path}\0`);
    if (args[1] === "base:src/old.ts") return Buffer.from(before);
    if (args[1] === `base:${path}`) return Buffer.from(prior);
    if (args[1] === `HEAD:${path}`) return Buffer.from(proof);
    throw new Error(args.join(" "));
  };
  expect(auditChanges(read(proof), "base", [])).toEqual([
    "src/old.ts:1: deleted obligation: Profile binding occurs at module initialization.",
  ]);
  expect(auditChanges(read(""), "base", [])).toEqual([]);
});

it.each([
  'describe["skip"]("suite", () => { it("binds", () => { expect(profileBinding.phase).toBe("module initialization"); }); });',
  ...["skipIf(true)", "runIf(false)", "skip", "todo", "fails"].flatMap(modifier => {
    const assertion = 'expect(profileBinding.phase).toBe("module initialization");';
    return [
      `it.${modifier}("binds", () => { ${assertion} });`,
      `test.${modifier}("binds", () => { ${assertion} });`,
      `describe.${modifier}("suite", () => { it("binds", () => { ${assertion} }); });`,
      `suite.${modifier}("suite", () => { test("binds", () => { ${assertion} }); });`,
    ];
  }),
])("rejects disabled registrations in %s", proof => {
  const before = "// Profile binding occurs at module initialization.";
  const read = (args: string[]) => {
    if (args[0] === "diff") return Buffer.from("D\0src/old.ts\0A\0tests/profile.test.ts\0");
    if (args[1] === "base:src/old.ts") return Buffer.from(before);
    if (args[1] === "HEAD:tests/profile.test.ts") return Buffer.from(proof);
    throw new Error(args.join(" "));
  };
  expect(auditChanges(read, "base", [])).toEqual([
    "src/old.ts:1: deleted obligation: Profile binding occurs at module initialization.",
  ]);
});

const damageRule = "Combined failures cannot certify damage.";
const citation = `Obligation: src/damage.ts:1 | ${damageRule} | `;

function draftGit(path: string, before: string, after: string, comment = `// ${damageRule}`) {
  return (args: string[]) => {
    if (args[0] === "diff") return Buffer.from(`D\0src/damage.ts\0M\0${path}\0`);
    if (args[1] === "base:src/damage.ts") return Buffer.from(comment);
    if (args[1] === `base:${path}`) return Buffer.from(before);
    if (args[1] === `HEAD:${path}`) return Buffer.from(after);
    throw new Error(args.join(" "));
  };
}

it("requires a separate reference for each deleted requirement even with a shared test", () => {
  const other = "Never retry the write.";
  const path = "tests/damage.test.ts";
  const before = 'it("rejects", () => { expect(assessDamage(a)).toBe(false); });';
  const after = before.replace("assessDamage(a)", "assessDamage(new AggregateError([a, b]))");
  const read = draftGit(path, before, after, `// ${damageRule}\nwrite();\n// ${other}`);
  const reference = `test ${path} | rejects`;
  const first = citation + reference;
  expect(draftProblems(read, "base", first, "HEAD")).toEqual([
    `src/damage.ts:3: deleted obligation: ${other} (missing enforcement reference)`,
  ]);
  expect(draftProblems(read, "base", `${first}\nObligation: src/damage.ts:3 | ${other} | ${reference}`, "HEAD")).toEqual([]);
});

it("traces the profile-copy.ts:172 requirement to the staging subprocess case", () => {
  const path = "tests/scripts/profiles/profile-copy.integration.test.ts";
  const after = readFileSync(path, "utf8");
  const before = after.replace("expect(result.status, result.stderr).toBe(0);", "");
  const sentence = "Runtime isolation and key custody bind the profile at module initialization.";
  const title = "imports into a signed-in staging copy whose key exists only under the staging account";
  const read = (args: string[]) => {
    if (args[0] === "diff") return Buffer.from(`M\0scripts/profiles/profile-copy.ts\0M\0${path}\0`);
    if (args[1] === "base:scripts/profiles/profile-copy.ts") return Buffer.from(`${"\n".repeat(171)}// ${sentence}`);
    if (args[1] === "HEAD:scripts/profiles/profile-copy.ts") return Buffer.from("");
    return draftGit(path, before, after)(args);
  };
  expect(draftProblems(read, "base", `Obligation: scripts/profiles/profile-copy.ts:172 | ${sentence} | test ${path} | ${title}`, "HEAD")).toEqual([]);
});

it.each([
  { kind: "test", path: "tests/damage.test.ts", name: "rejects",
    target: 'it("rejects", () => verify());', other: 'it("other", () => verify());' },
  { kind: "type", path: "src/damage.tsx", name: "Result",
    target: "type Result = 'unknown';", other: "interface Other { valid: boolean }" },
  { kind: "type", path: "src/profile.ts", name: "Profile",
    target: "interface Profile { id: string }", other: "type Other = number;" },
  { kind: "lint", path: ".oxlintrc.shape.json", name: "max-depth",
    target: '"max-depth": ["error", 3]', other: '"complexity": "error"' },
])("checks the exact changed $kind reference in $path", ({ kind, path, name, target, other }) => {
  const content = (parts: string[]) => kind === "lint" ? `{"rules":{${parts.join(",")}}}` : parts.join("\n");
  const draft = `${citation}${kind} ${path} | ${name}`;
  const check = (prior: string[], current: string[], body = draft) =>
    draftProblems(draftGit(path, content(prior), content(current)), "base", body, "HEAD");
  expect(check([], [target])).toEqual([]);
  expect(check([target], [other, target])).toEqual([expect.stringContaining("unresolved or unchanged enforcement reference")]);
  expect(check([target], [other])).toEqual([expect.stringContaining("unresolved or unchanged enforcement reference")]);
  expect(check([], [target], "")).toEqual([expect.stringContaining("missing enforcement reference")]);
  expect(check([], [target], `${draft}\n${draft}`)).toEqual([expect.stringContaining("multiple enforcement references")]);
});

it("distinguishes lint IDs with identical settings and excludes disabled rules", () => {
  const path = ".oxlintrc.json";
  const before = '{"rules":{"no-debugger":"error"}}';
  const after = '{"rules":{"no-console":"error","no-debugger":"error","no-alert":"off"}}';
  const read = draftGit(path, before, after);
  const check = (id: string) => draftProblems(read, "base", `${citation}lint ${path} | ${id}`, "HEAD");
  expect(check("no-console")).toEqual([]);
  expect(check("no-debugger")).toHaveLength(1);
  expect(check("no-alert")).toHaveLength(1);
});
