import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { resolveTaskTicket, requiredTests } from "../../../scripts/test/affected-tests-ticket.js";
import { createCiPlan, verifyProofs } from "../../../scripts/test/ci-plan.js";
import { NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES } from "../../../scripts/test/ci-files.js";

import { createFixture } from "../../support/helpers/scripts/affected-planner.js";
import { createAffectedTestsPlanner } from "../../../scripts/test/affected-tests.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const branch = "task/ci/test";
const issue = { number: 12, author_association: "OWNER", body: "Branch: `task/ci/test`\nChecks: tests/a.test.ts" };
const context = { workflow: "fast", event: "push", head: branch, base: "development", draft: false,
  filters: { shared: "false", unit: "false", architecture: "false", integration: "false", smoke: "false" } };
const empty = { core: false, shardCount: 0, shards: [] };
const planFor = (required: string[]) => createCiPlan({ ...context, affected: { ...empty, ticket: { branch, number: 12, required } } });

describe("task ticket selection", () => {
  it("rejects the #2832 past-cap omission at 8a092acf8c and schedules the named change-log suite", () => {
    const file = "tests/backend/storage/sqlite/authority-database.change-log.integration.test.ts";
    const first = Array.from({ length: 8 }, (_, i) => `tests/a${i}.integration.test.ts`);
    const { root, write, commit } = createFixture(roots, Object.fromEntries([...first, file].map(path => [path, 300])));
    write("src/store.ts", "export const value = 1;");
    write(file, 'import "../../../../src/store.js";');
    const base = commit();
    write("src/store.ts", "export const value = 2;");
    for (const path of first) write(path, "");
    const head = commit();
    const ticket = { number: 2832, branch, body: `Checks: ${file}` };
    const plan = (affected: unknown) => createCiPlan({ workflow: "fast", event: "push", base: "development", head: branch,
      draft: false, filters: { shared: "false", unit: "false", integration: "true", architecture: "false", smoke: "false" }, affected });
    const capped = createAffectedTestsPlanner(root)(base, head);
    expect(capped.pastCap).toEqual([file]);
    expect(() => plan({ ...capped, ticket: { ...ticket, required: [file] } })).toThrow(`Missing ticket test: ${file}`);
    const select = createAffectedTestsPlanner(root, undefined, ticket);
    const corrected = select(base, head);
    expect(corrected.pastCap).toEqual([]);
    expect(plan(corrected).ubuntu.include.flatMap(row => row.files)).toEqual([...first, file]);
    expect(select(head, head).shards).toEqual([[file]]);
  });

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

it("requires transitive native and past-cap portable fixture consumers without ticket names", () => {
  const native = "tests/workflows/emergency-contact/workflow.member-retry.crash.integration.test.ts";
  const portable = "tests/backend/app/composition/dashboard/compose.ctrl-c-mid-run.integration.test.ts";
  const first = Array.from({ length: 8 }, (_, i) => `tests/a${i}.integration.test.ts`);
  const { root, write, commit } = createFixture(roots, Object.fromEntries([...first, portable].map(file => [file, 300])));
  const child = ["tests/support", "processes/synthetic-controller.ts"].join("/");
  write(child, "export const value = 1;");
  write("tests/support/helpers/process-urls/synthetic-controller.ts", 'export const url = new URL("../../processes/synthetic-controller.ts", import.meta.url);');
  write("tests/support/helpers/launch.ts", 'import "./process-urls/synthetic-controller.js";');
  write(native, 'import "../../support/helpers/launch.js";');
  write(portable, 'import "../../../../support/helpers/launch.js";');
  const base = commit();
  write(child, "export const value = 2;");
  const onlyFixture = commit();
  const select = createAffectedTestsPlanner(root, undefined, { branch, number: 12, body: "" });
  for (const file of first) write(file, "");
  const full = commit();
  expect(createAffectedTestsPlanner(root)(base, full).pastCap).toContain(portable);
  for (const head of [onlyFixture, full]) {
    const affected = select(base, head);
    expect(affected.ticket?.required).toEqual(expect.arrayContaining([native, portable]));
    expect(affected.excluded).toEqual([]);
    expect(affected.pastCap).toEqual([]);
    const plan = createCiPlan({ ...context, affected });
    expect(plan.macos.include).toHaveLength(5);
    expect(plan.ubuntu.include.flatMap(row => row.files)).toEqual(head === full ? [...first, portable] : [portable]);
  }
});

it.each([...NATIVE_FILES, ...SERIAL_FILES].filter(file => file.includes(".windows-native.")))("rejects a required suite with no Windows runner %s", file => {
  expect(() => planFor([file])).toThrow(file);
});

it("accepts plain Checks lists and reports a missing first test", () => {
  const files = ["tests/a.integration.test.ts", "tests/b.integration.test.ts"];
  const body = `Checks: ${files.join(", ")}`;
  expect(requiredTests(body, files)).toEqual(files);
  expect(() => requiredTests(body, files.slice(1))).toThrow("tests/a.integration.test.ts");
  expect(requiredTests("Checks: GitHub Actions only. Run npm run test:unit.", files)).toEqual([]);
});

it("requires the Windows launcher chain proof without crediting macOS for Windows execution", () => {
  const { root, write, commit } = createFixture(roots);
  const stem = "windows-parent";
  const parent = `tests/support/processes/${stem}.ts`;
  const windows = "tests/scripts/dev/relay.windows-native.integration.test.ts";
  const proof = "tests/scripts/test/path-references.test.ts";
  write(parent, "export const value = 1;");
  write(`tests/support/helpers/process-urls/${stem}.ts`, `export const url = new URL("../../processes/${stem}.ts", import.meta.url);`);
  write(windows, `import "../../support/helpers/process-urls/${stem}.js";`);
  write(proof, "");
  const base = commit();
  write(parent, "export const value = 2;");
  const head = commit();
  const select = (body: string) => createAffectedTestsPlanner(root, undefined, { branch, number: 12, body })(base, head);
  const affected = select("");
  expect(affected.ticket?.required).toEqual([proof]);
  expect(affected.excluded).toEqual([windows]);
  expect(createCiPlan({ ...context, affected })).toMatchObject({ unit: true, macos: { include: [] } });
  expect(() => createCiPlan({ ...context, affected: select(windows) })).toThrow(windows);
});

it.each([
  ...["*", "**", "***", "_", "__"].map(mark => `${mark}tests/a.integration.test.ts${mark}`),
  "**tests/a.integration.test.ts:42**", "__tests/a.integration.test.ts:42:3__",
  "*tests/a.integration.test.ts, tests/b.integration.test.ts*",
  "**tests/a.integration.test.ts:42 and tests/b.integration.test.ts:8**",
  "**tests/a.integration.test.ts,\ntests/b.integration.test.ts**",
  "**\ntests/a.integration.test.ts**", "**tests/a.integration.\ntest.ts**",
  "**tests/a.integration.test.ts and tests/**/*.test.ts**",
  "tests/a.integration.test.ts, tests/**/*.test.ts",
  "[tests/a.integration.test.ts](link)", "`tests/a.integration.test.ts`",
])("rejects unsupported Checks syntax in %s even if the first test is missing", group => {
  const files = ["tests/a.integration.test.ts", "tests/b.integration.test.ts"];
  const body = `Branch: task/ci/test\nChecks: ${group}`;
  for (const tracked of [files, files.slice(1)]) {
    expect(() => requiredTests(body, tracked)).toThrow(`line 2: Checks: ${group.split("\n")[0]}`);
  }
});

it("refuses a direct path alongside a fixture URL owner", () => {
  const { root, write, commit } = createFixture(roots);
  const folder = "tests/support/processes";
  write(`${folder}/sample-worker.ts`, "export const value = 1;");
  write("tests/support/helpers/process-urls/sample-worker.ts", 'export const sampleWorkerUrl = new URL("../../processes/sample-worker.ts", import.meta.url);');
  const base = commit();
  write("tests/extra.integration.test.ts", 'new URL("./support/processes/sample-worker.ts", import.meta.url);');
  const head = commit();
  expect(() => createAffectedTestsPlanner(root)(base, head)).toThrow("tests/extra.integration.test.ts");
});
