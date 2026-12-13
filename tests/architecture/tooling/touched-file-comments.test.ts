import { readFileSync } from "node:fs";
import { draftProblems } from "../../../scripts/ci/names-check-obligations.js";
import { describe, expect, it } from "vitest";
import { developmentRatchetBase } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, git } from "./helpers/development-ratchet.js";
import { auditChanges, auditKeptComments, auditTouchedFile, readChangedSources, keptCommentLedger } from "./helpers/touched-file-comments.js";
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
    const violations = auditChanges(git, base, keptComments);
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
function batchedGit(read: (args: string[]) => Buffer) {
  return (args: string[], input?: string) => {
    if (args[0] === "diff") return read(args);
    if (args[0] === "ls-tree") {
      return Buffer.from(args.slice(4).map(path => `100644 blob ${args[2]}:${path}\t${path}\0`).join(""));
    }
    if (args[0] !== "cat-file" || !input) throw new Error("Expected a nonempty blob batch");
    return Buffer.concat(input.trimEnd().split("\n").map(oid => {
      const data = read(["blob", oid]);
      return Buffer.concat([Buffer.from(`${oid} blob ${data.length}\n`), data, Buffer.from("\n")]);
    }));
  };
}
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
  expect(auditChanges(batchedGit(read(proof)), "base", [])).toEqual([
    "src/old.ts:1: deleted obligation: Profile binding occurs at module initialization.",
  ]);
  expect(auditChanges(batchedGit(read("")), "base", [])).toEqual([]);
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
  expect(auditChanges(batchedGit(read), "base", [])).toEqual([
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
  expect(draftProblems(batchedGit(read), "base", first, "HEAD")).toEqual([
    `src/damage.ts:3: deleted obligation: ${other} (missing enforcement reference)`,
  ]);
  expect(draftProblems(batchedGit(read), "base", `${first}\nObligation: src/damage.ts:3 | ${other} | ${reference}`, "HEAD")).toEqual([]);
});
it("traces the profile-copy.ts:172 requirement to the staging subprocess case", () => {
  const path = "tests/scripts/profiles/profile-copy.integration.test.ts";
  const after = readFileSync(path, "utf8");
  const before = after.replace("expect(result.status, result.stderr).toBe(0);", "");
  const sentence = "Runtime isolation and key custody bind the profile at module initialization.";
  const title = "binds the staging profile before runtime initialization and opens its staging-only credential key";
  const read = (args: string[]) => {
    if (args[0] === "diff") return Buffer.from(`M\0scripts/profiles/profile-copy.ts\0M\0${path}\0`);
    if (args[1] === "base:scripts/profiles/profile-copy.ts") return Buffer.from(`${"\n".repeat(171)}// ${sentence}`);
    if (args[1] === "HEAD:scripts/profiles/profile-copy.ts") return Buffer.from("");
    return draftGit(path, before, after)(args);
  };
  expect(draftProblems(batchedGit(read), "base", `Obligation: scripts/profiles/profile-copy.ts:172 | ${sentence} | test ${path} | ${title}`, "HEAD")).toEqual([]);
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
    draftProblems(batchedGit(draftGit(path, content(prior), content(current))), "base", body, "HEAD");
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
  const check = (id: string) => draftProblems(batchedGit(read), "base", `${citation}lint ${path} | ${id}`, "HEAD");
  expect(check("no-console")).toEqual([]);
  expect(check("no-debugger")).toHaveLength(1);
  expect(check("no-alert")).toHaveLength(1);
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
it("audits 450 changed TS and TSX files with added, kept, deleted and directive comments", () => {
  const paths = Array.from({ length: 450 }, (_, i) => `src/file-${i}.${i % 2 ? "tsx" : "ts"}`);
  const text = "// Vendor contract.";
  const kept = [{ path: paths[1], text, ...proof }];
  const read = batchedGit(([command, oid]) => {
    if (command === "diff") return Buffer.from(paths.map(path => `M\0${path}\0`).join(""));
    if (oid === `base:${paths[2]}`) return Buffer.from("// Never retry.\n" + statement);
    if (oid.startsWith("base:")) return Buffer.from(statement);
    if (oid === `HEAD:${paths[1]}`) return Buffer.from(text + "\n" + statement);
    if (oid === `HEAD:${paths[449]}`) return Buffer.from("// added\n" + statement);
    return Buffer.from("// @vitest-environment jsdom\n" + statement);
  });
  let cold = true;
  const partialGit: typeof git = (args, input) => {
    if (args[0] === "diff" && args.includes("--numstat")) {
      expect(args).toEqual(expect.arrayContaining(["base", "HEAD", "src/*.ts", "src/*.tsx"]));
      cold = false;
    }
    if (args[0] === "cat-file" && cold) throw new Error("Base blobs would be fetched individually");
    return read(args, input);
  };
  expect(auditChanges(partialGit, "base", kept)).toEqual([
    "src/file-2.ts:1: deleted obligation: Never retry.",
    "src/file-449.tsx:1: // added",
  ]);
});

import { profile } from "../../../scripts/ci/names-check-obligations.js";
it("profiles 450 real modified paths", () => {
  const base = "7d728b3e8e0cc19c16638fd3aee38a54895f2bd4";
  const paths = git(["diff", "--no-renames", "--diff-filter=M", "--name-only", base, "HEAD", "--", "src", "tests", "scripts", "electron"])
    .toString().trim().split("\n").filter(path => /\.tsx?$/u.test(path)).slice(0, 450);
  expect(paths).toHaveLength(450);
  const diff = Buffer.from(paths.map(path => `M\0${path}\0`).join(""));
  const kept = ledgerAt("HEAD");
  const ledgerBase = ledgerAt(developmentRatchetBase(git));
  const begin = performance.now();
  const problems = auditKeptComments(kept, ledgerBase, path => git(["show", `HEAD:${path}`]).toString());
  const ledger = performance.now() - begin;
  expect(problems).toEqual([]);
  profile.parse = profile.scan = profile.reads = 0;
  const start = performance.now();
  let prefetch = 0;
  const violations = auditChanges((args, input) => {
    if (args[0] !== "diff") return git(args, input);
    if (!args.includes("--numstat")) return diff;
    const fetchStart = performance.now();
    const result = git([...args.slice(0, args.indexOf("--") + 1), ...paths]);
    prefetch = performance.now() - fetchStart;
    return result;
  }, base, kept);
  console.info("[DEBUG-3211]", JSON.stringify({ ...profile, prefetch, ledger, total: performance.now() - start, violations: violations.length }));
});
