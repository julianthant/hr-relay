import { describe, expect, it } from "vitest";
import { resolveTaskTicket, requiredTests } from "../../../scripts/test/affected-tests-ticket.js";
import { createCiPlan, verifyProofs } from "../../../scripts/test/ci-plan.js";
import { NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES } from "../../../scripts/test/ci-files.js";

const branch = "task/ci/test";
const issue = { number: 12, author_association: "OWNER", body: "Branch: `task/ci/test`\nChecks: tests/a.test.ts" };
const context = { workflow: "fast", event: "push", head: branch, base: "development", draft: false,
  filters: { shared: "false", unit: "false", architecture: "false", integration: "false", smoke: "false" } };
const empty = { core: false, shardCount: 0, shards: [] };
const planFor = (required: string[]) => createCiPlan({ ...context, affected: { ...empty, ticket: { branch, number: 12, required } } });

describe("task ticket selection", () => {
  it("matches one trusted open issue by exact branch across pages", async () => {
    const pages = [[{ ...issue, body: "Branch: task/ci/test-more" }, { ...issue, pull_request: {} },
      { ...issue, author_association: "NONE" }], [issue]];
    expect(await resolveTaskTicket(branch, async page => ({ issues: pages[page - 1], more: page === 1 })))
      .toEqual({ number: 12, branch, body: issue.body });
  });

  it.each([[], [issue, { ...issue, number: 13 }]].map(issues => ({ issues })))("refuses nonunique tickets $issues", async ({ issues }) => {
    await expect(resolveTaskTicket(branch, async () => ({ issues, more: false }))).rejects.toThrow(branch);
  });

  it("requires a matching ticket on pushes and refuses absent or ambiguous test paths", () => {
    expect(() => createCiPlan({ ...context, affected: empty })).toThrow("ticket");
    expect(() => createCiPlan({ ...context, affected: { ...empty, ticket: { branch: "task/a/b", number: 1, required: [] } } })).toThrow("ticket");
    const files = ["tests/a.test.ts", "tests/sub/a.test.ts"];
    expect(() => requiredTests("Checks: a.test.ts", files)).toThrow("a.test.ts");
    expect(() => requiredTests("Checks: tests/gone.test.ts", files)).toThrow("tests/gone.test.ts");
    expect(requiredTests("Owned paths: tests/*.test.ts, `tests/a.test.ts`\nChecks: tests/a.test.ts:1", files)).toEqual([files[0]]);
  });

  it("enables named unit and architecture suites without matching filters", () => {
    expect(planFor(["tests/a.test.ts", "tests/architecture/b.test.ts"])).toMatchObject({ unit: true, architecture: true, testJobs: 5 });
  });

  it.each([NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES].map(files => ({ file: files[0] ?? "" })))("keeps $file isolated and requires native success", ({ file }) => {
    const plan = planFor([file]);
    expect(plan.ubuntu.include).toEqual([]);
    expect(plan.macos.include).toHaveLength(5);
    expect(() => createCiPlan({ ...context, affected: { ...empty, shards: [[file]], ticket: { branch, number: 12, required: [file] } } })).toThrow(file);
    const success = { result: "success" };
    const skipped = { result: "skipped" };
    const results = { changes: success, static: success, privacy: success, lint: success, integration: skipped,
      architecture: skipped, unit: skipped, "unit-proofs": skipped, ubuntu: skipped, perf: skipped, smoke: skipped };
    expect(() => verifyProofs(plan, { ...results, macos: skipped })).toThrow("macos");
    expect(() => verifyProofs(plan, { ...results, macos: success })).not.toThrow();
  });
});
