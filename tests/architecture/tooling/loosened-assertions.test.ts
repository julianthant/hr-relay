import { describe, expect, it } from "vitest";
import { z } from "zod";
import { developmentRatchetBase } from "../support/helpers/guard-files.js";
import {
  caseSource,
  countAssertion,
  exactAssertion,
  matcherSwaps,
  rulingUrl,
  testFile,
  testTitle,
} from "./fixtures/loosened-assertion-cases.js";
import { developmentRatchetTarget, git } from "./helpers/development-ratchet.js";
import { findLoosenedAssertions } from "./helpers/loosened-assertions.js";
import { changedTypeScriptFiles } from "./helpers/touched-file-comments.js";

const ledgerPath = "tests/architecture/tooling/helpers/loosened-assertion-rulings.json";
const rulingLedger = z.array(z.strictObject({
  path: z.string().regex(/^tests\/.+\.test\.tsx?$/u),
  title: z.string().min(1),
  line: z.string().min(1),
  ruling: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*#issuecomment-[1-9]\d*$/u),
}));

type Violation = ReturnType<typeof findLoosenedAssertions>[number];

function formatViolation({ path, title, line, lineNumber }: Violation): string {
  return `${path}:${lineNumber} [${title}] removed or weakened: ${line}`;
}

function checkRulings(changedPaths: ReadonlySet<string>, violations: readonly Violation[], text: string): string[] {
  const ledger = rulingLedger.safeParse(JSON.parse(text));
  if (!ledger.success) throw new Error(`Invalid loosened-assertion ruling ledger: ${ledger.error.message}`);
  const remaining = [...violations];
  const problems: string[] = [];
  for (const { path, title, line, ruling } of ledger.data) {
    if (!changedPaths.has(path)) continue;
    const index = remaining.findIndex(violation =>
      violation.path === path && violation.title === title && violation.line === line);
    if (index === -1) problems.push(`Unused assertion ruling for ${path} [${title}] ${line} (${ruling})`);
    else remaining.splice(index, 1);
  }
  return [...problems, ...remaining.map(formatViolation)];
}

const removed = { path: testFile, title: testTitle, line: countAssertion, lineNumber: 3 };

describe("loosened assertions", () => {
  it.skipIf(developmentRatchetTarget() !== "development")("preserves assertions in changed test cases", () => {
    const base = developmentRatchetBase(git);
    const changedPaths = git(["diff", "--name-only", "-z", "--no-renames", base, "HEAD", "--", "tests/"])
      .toString("utf8").split("\0");
    const applyRulingLedger = checkRulings.bind(null, new Set(changedPaths));
    const violations = changedTypeScriptFiles(git, base)
      .filter(({ path, status }) => status !== "A" && /^tests\/.+\.test\.tsx?$/u.test(path))
      .flatMap(({ path }) => findLoosenedAssertions(
        path,
        git(["show", `${base}:${path}`]).toString("utf8"),
        git(["show", `HEAD:${path}`]).toString("utf8"),
      ));
    const ledgerText = git(["show", `HEAD:${ledgerPath}`]).toString("utf8");
    expect(applyRulingLedger(violations, ledgerText)).toEqual([]);
  });

  it("reports the deleted assertion and its original location in a kept case", () => {
    const before = caseSource([exactAssertion, countAssertion]);
    expect(findLoosenedAssertions(testFile, before, caseSource([exactAssertion]))).toEqual([removed]);
  });

  it("reports the missing assertion when another call on the same subject survives", () => {
    const retained = "expect(write).toHaveBeenCalledWith(other);";
    const deleted = "expect(write).toHaveBeenCalledWith(expected);";
    expect(findLoosenedAssertions(testFile, caseSource([deleted, retained]), caseSource([retained])))
      .toEqual([{ path: testFile, title: testTitle, line: deleted, lineNumber: 2 }]);
  });

  it("reports replacing an exact bytes check with a comparison of parsed objects", () => {
    const line = "expect(bytes).toEqual(expectedBytes);";
    const before = caseSource([line]);
    const after = caseSource(["expect(JSON.parse(bytes)).toEqual(expectedObject);"]);
    expect(findLoosenedAssertions(testFile, before, after)).toEqual([
      { path: testFile, title: testTitle, line, lineNumber: 2 },
    ]);
  });

  it.each(matcherSwaps)("rejects %s changed to %s", (previous, replacement) => {
    const line = `expect(result).${previous};`;
    const before = caseSource([line]);
    const after = caseSource([`expect(result).${replacement};`]);
    expect(findLoosenedAssertions(testFile, before, after)).toEqual([
      { path: testFile, title: testTitle, line, lineNumber: 2 },
    ]);
  });

  it.each(["it.skip", "it.todo", "it.skip.each(rows)"])("rejects an active case changed to %s", declaration => {
    const before = caseSource([exactAssertion]);
    const after = declaration === "it.todo" ? `it.todo("${testTitle}");` : caseSource([exactAssertion], declaration);
    expect(findLoosenedAssertions(testFile, before, after)).toEqual([
      { path: testFile, title: testTitle, line: `it("${testTitle}", () => {`, lineNumber: 1 },
    ]);
  });

  it("points to the changed matcher on a multiline assertion", () => {
    const line = ".toEqual(expected);";
    const before = caseSource([`expect(result)\n    ${line}`]);
    const after = before.replace("toEqual", "toMatchObject");
    expect(findLoosenedAssertions(testFile, before, after)).toEqual([
      { path: testFile, title: testTitle, line, lineNumber: 3 },
    ]);
  });

  it("reports assertions in parameterized cases with chained modifiers", () => {
    const declaration = "test.runIf(enabled).each(rows)";
    const before = caseSource([exactAssertion, countAssertion], declaration);
    expect(findLoosenedAssertions(testFile, before, caseSource([exactAssertion], declaration))).toEqual([removed]);
  });

  it("reports disabling an entire suite with a kept case", () => {
    const before = `describe("suite", () => {\n${caseSource([exactAssertion])}\n});`;
    const after = before.replace("describe(", "describe.skip(");
    expect(findLoosenedAssertions(testFile, before, after)).toEqual([
      { path: testFile, title: `suite > ${testTitle}`, line: `it("${testTitle}", () => {`, lineNumber: 2 },
    ]);
  });

  it("accepts removing a whole case or file", () => {
    const otherCase = caseSource([countAssertion], "it", "runs the write");
    const before = `${caseSource([exactAssertion])}\n${otherCase}`;
    expect(findLoosenedAssertions(testFile, before, otherCase)).toEqual([]);
    expect(findLoosenedAssertions(testFile, before, "")).toEqual([]);
  });

  it("accepts moving a case with unchanged assertions between two files", () => {
    const moved = caseSource([exactAssertion]);
    const otherCase = caseSource([countAssertion], "it", "runs the write");
    const source = findLoosenedAssertions(testFile, `${moved}\n${otherCase}`, otherCase);
    const destination = findLoosenedAssertions("tests/backend/other.test.ts", otherCase, `${otherCase}\n${moved}`);
    expect([...source, ...destination]).toEqual([]);
  });

  it("accepts unchanged assertions, updated expected values and stronger equality", () => {
    const before = caseSource([exactAssertion, countAssertion]);
    const after = caseSource(["expect( result )\n.toStrictEqual({ ok: false });", countAssertion, "expect(other).toBe(true);"]);
    expect(findLoosenedAssertions(testFile, before, before)).toEqual([]);
    expect(findLoosenedAssertions(testFile, before, after)).toEqual([]);
  });

  const applyRulingLedger = checkRulings.bind(null, new Set([testFile]));

  it("accepts an exact ruling for one violation without suppressing a second", () => {
    const before = caseSource([exactAssertion, countAssertion]);
    const violations = findLoosenedAssertions(testFile, before, caseSource([]));
    const ledgerText = JSON.stringify([{ path: testFile, title: testTitle, line: exactAssertion, ruling: rulingUrl }]);
    expect(applyRulingLedger(violations, ledgerText)).toEqual([formatViolation(removed)]);
  });

  it.each([undefined, "", "https://github.com/example/project/issues/1", "https://example.com/issues/1#issuecomment-2"])(
    "rejects an entry with invalid ruling %j",
    ruling => {
      const ledgerText = JSON.stringify([{ path: testFile, title: testTitle, line: countAssertion, ruling }]);
      expect(() => applyRulingLedger([removed], ledgerText)).toThrow("Invalid loosened-assertion ruling ledger");
    },
  );

  it("reports only unused rulings for files in the diff even when no assertions changed", () => {
    const entry = { path: testFile, title: testTitle, line: countAssertion, ruling: rulingUrl };
    const ledgerText = JSON.stringify([entry, { ...entry, path: "tests/backend/other.test.ts" }]);
    expect(applyRulingLedger([], ledgerText)).toEqual([
      `Unused assertion ruling for ${testFile} [${testTitle}] ${countAssertion} (${rulingUrl})`,
    ]);
  });

  it("rejects an unused ruling for a different line", () => {
    const ledgerText = JSON.stringify([{ path: testFile, title: testTitle, line: exactAssertion, ruling: rulingUrl }]);
    expect(applyRulingLedger([removed], ledgerText)).toEqual([
      `Unused assertion ruling for ${testFile} [${testTitle}] ${exactAssertion} (${rulingUrl})`,
      formatViolation(removed),
    ]);
  });

  it("rejects a duplicate ruling", () => {
    const entry = { path: testFile, title: testTitle, line: countAssertion, ruling: rulingUrl };
    expect(applyRulingLedger([removed], JSON.stringify([entry, entry]))).toEqual([
      `Unused assertion ruling for ${testFile} [${testTitle}] ${countAssertion} (${rulingUrl})`,
    ]);
  });
});
