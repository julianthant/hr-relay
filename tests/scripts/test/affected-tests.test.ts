import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createAffectedTestsPlanner } from "../../../scripts/test/affected-tests.js";

const roots: string[] = [];
const processes = "tests/support/processes";
const nothingOmitted = { pastCap: [], excluded: [] };

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("affected integration job summary", () => {
  it.each([
    {
      pastCap: ["tests/cap-a.integration.test.ts", "tests/cap-b.integration.test.ts"],
      excluded: ["tests/native.integration.test.ts"],
      summary: [
        "## Affected tests not run", "", "### Past the cap", "",
        "    tests/cap-a.integration.test.ts", "    tests/cap-b.integration.test.ts", "",
        "### Excluded (native or serial)", "", "    tests/native.integration.test.ts", "",
      ].join("\n"),
    },
    { ...nothingOmitted, summary: "## Every affected test ran\n" },
  ])("writes the summary for omitted cap files $pastCap", ({ pastCap, excluded, summary }) => {
    const workflow = readFileSync(new URL("../../../.github/workflows/development.yml", import.meta.url), "utf8");
    const script = workflow.match(/id: affected\n[\s\S]*?\| node -e '([^']+)'/u)?.[1];
    if (!script) throw new Error("Missing affected integration plan adapter");
    const root = mkdtempSync(join(tmpdir(), "affected-summary-"));
    roots.push(root);
    const output = join(root, "output");
    const jobSummary = join(root, "summary");
    const scheduled = { core: pastCap.length > 0, shardCount: pastCap.length + 1,
      shards: [["tests/scheduled.integration.test.ts"]], ...(pastCap.length ? { underfilled: true } : {}) };
    execFileSync(process.execPath, ["-e", script], {
      input: JSON.stringify({ ...scheduled, pastCap, excluded }),
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: jobSummary },
    });
    expect(readFileSync(output, "utf8")).toBe(`plan=${JSON.stringify({ ...scheduled, pastCapCount: pastCap.length })}\n`);
    expect(existsSync(jobSummary) ? readFileSync(jobSummary, "utf8") : null).toBe(summary);
  });
});
const policy = (native: string[]) => `export const NATIVE_FILES: readonly string[] = ${JSON.stringify(native)};
export const SERIAL_FILES: readonly string[] = [];
export const SERIAL_STORAGE_FILES: readonly string[] = [];
`;

function fixture(durations: Record<string, number> = {}) {
  const root = mkdtempSync(join(tmpdir(), "affected-tests-"));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  function write(path: string, content: string): void {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  function commit(): string {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c",
      "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
    return git("rev-parse", "HEAD");
  }
  git("init", "--quiet");
  write("scripts/test/ci-durations.json", JSON.stringify(durations));
  write("scripts/test/ci-files.ts", policy([]));
  return { root, git, write, commit };
}

describe("affected integration tests", () => {
  it("ranks direct importers ahead of transitive importers and ignores type-only edges", () => {
    const { root, write, commit } = fixture();
    write("tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
    write("src/source.ts", "export const value = 1; export type Shape = number;");
    write("src/barrel.ts", 'export { value } from "./source.js";');
    write("src/types.ts", 'export { type Shape } from "./source.js";');
    write("tests/z-direct.integration.test.ts", 'import { value, type Shape } from "@/source.js";');
    write("tests/a-transitive.integration.test.ts", 'await import("../src/barrel.js");');
    write("tests/b-types.integration.test.ts", 'import type { Shape } from "../src/source.js";');
    write("tests/c-types.integration.test.ts", 'import { type Shape } from "../src/source.js";');
    write("tests/d-types.integration.test.ts", 'import "../src/types.js";');
    write("tests/unit.test.ts", 'import "../src/source.js";');
    const base = commit();
    write("src/source.ts", "export const value = 2; export type Shape = string;");
    const head = commit();
    write("tests/z-direct.integration.test.ts", "");
    expect(createAffectedTestsPlanner(root)(base, head)).toEqual({
      core: false, shardCount: 1, shards: [["tests/z-direct.integration.test.ts", "tests/a-transitive.integration.test.ts"]],
      ...nothingOmitted,
    });
  });

  it("packs in dependency order using the median and reports omissions at both push caps", () => {
    const { root, write, commit } = fixture({
      "tests/a.integration.test.ts": 100,
      "tests/b.integration.test.ts": 200,
      "tests/c.integration.test.ts": 190,
      "tests/unaffected.integration.test.ts": 110,
    });
    write("src/source.ts", "export const value = 1;");
    const name = (letter: string) => `tests/${letter}.integration.test.ts`;
    for (const letter of "abcdefghijklmnopqr") write(name(letter), 'import "../src/source.js";');
    const base = commit();
    write("src/source.ts", "export const value = 2;");
    const head = commit();
    const groups = ["ab", "c", "de", "fg", "hi", "jk", "lm", "no", "pq", "r"].map(group => [...group].map(name));
    const entry = fileURLToPath(new URL("../../../scripts/test/affected-tests.ts", import.meta.url));
    for (const cap of [2, 6]) {
      const output = execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), entry, base, head, String(cap)],
        { cwd: root, encoding: "utf8" });
      expect(JSON.parse(output)).toEqual({ core: true, landing: cap === 6, shardCount: 10, excluded: [],
        shards: groups.slice(0, cap), pastCap: groups.slice(cap).flat() });
    }
    expect(createAffectedTestsPlanner(root)(base, head, 8)).toEqual({
      core: true, shardCount: 10, shards: groups.slice(0, 8), pastCap: ["p", "q", "r"].map(name), excluded: [],
    });
    expect(createAffectedTestsPlanner(root)(base, head, Infinity)).toEqual({ core: false, shardCount: 10, shards: groups, ...nothingOmitted });
  });

  it("selects the test that starts a changed fixture by file path", () => {
    const test = "tests/backend/app/composition/dashboard/compose.ctrl-c-mid-run.integration.test.ts";
    const { root, write, commit } = fixture();
    write(`${processes}/ctrl-c-child.ts`, "export const value = 1;");
    write(`${processes}/unrelated-child.ts`, "export const value = 1;");
    write(test, 'const child = fileURLToPath(new URL("../../../../support/processes/ctrl-c-child.ts", import.meta.url));');
    write("tests/other.integration.test.ts", 'const child = join(process.cwd(), "tests/support/processes/unrelated-child.ts");');
    const base = commit();
    write(`${processes}/ctrl-c-child.ts`, "export const value = 2;");
    const head = commit();
    expect(createAffectedTestsPlanner(root)(base, head)).toEqual({ core: false, shardCount: 1, shards: [[test]], ...nothingOmitted });
  });

  it("selects compose.ctrl-c-mid-run when only the real dashboard signal child changes", () => {
    const signalChild = { prefixArgs: [join(process.cwd(), "tests", "support", "processes", "dashboard-signal-child.ts")] };
    const fixturePath = relative(process.cwd(), signalChild.prefixArgs[0] ?? "");
    const test = "tests/backend/app/composition/dashboard/compose.ctrl-c-mid-run.integration.test.ts";
    const { root, write, commit } = fixture();
    write(fixturePath, "export const value = 1;");
    write(test, readFileSync(join(process.cwd(), test), "utf8"));
    write("tests/unrelated.integration.test.ts", "export const value = 1;");
    const base = commit();
    write(fixturePath, "export const value = 2;");
    const head = commit();
    expect(createAffectedTestsPlanner(root, new Set())(base, head)).toEqual({ core: false, shardCount: 1, shards: [[test]], ...nothingOmitted });
  });

  it("fails the planner with the path of a fixture reference it cannot resolve", () => {
    const { root, write, commit } = fixture();
    write("src/source.ts", "export const value = 1;");
    write("tests/broken.integration.test.ts", 'const child = join(process.cwd(), "tests/support/processes/missing-child.ts");');
    const base = commit();
    write("src/source.ts", "export const value = 2;");
    const head = commit();
    expect(() => createAffectedTestsPlanner(root)(base, head))
      .toThrow('Unresolved child-process path "tests/support/processes/missing-child.ts" in tests/broken.integration.test.ts');
  });

  it("selects the tests that start a script whose import graph or started worker entries reach the changed module", () => {
    const { root, write, commit } = fixture();
    write("src/model.ts", "export const value = 1;");
    write("src/lane.ts", 'import { value } from "./model.js"; console.log(value);');
    write("src/host.ts", 'export const lane = new URL("./lane.js", import.meta.url);');
    write("scripts/bench/run.ts", 'import { lane } from "../../src/host.js"; console.log(lane);');
    write("scripts/bench/other.ts", 'import "./run.js";');
    write("tests/scripts/bench/run.integration.test.ts", 'const entry = new URL("../../../scripts/bench/run.ts", import.meta.url);');
    write("tests/scripts/bench/other.integration.test.ts", 'const entry = join(process.cwd(), "scripts", "bench", "other.ts");');
    write("tests/unrelated.integration.test.ts", 'const text = "scripts/bench/run.ts";');
    const base = commit();
    write("src/model.ts", "export const value = 2;");
    const head = commit();
    expect(createAffectedTestsPlanner(root)(base, head)).toEqual({
      core: false, shardCount: 1,
      shards: [["tests/scripts/bench/run.integration.test.ts", "tests/scripts/bench/other.integration.test.ts"]],
      ...nothingOmitted,
    });
  });

  it.each(["spawn", "spawnSync", "execFile", "execFileSync"])("selects %s through a literal script's transitive import", launch => {
    const { root, write, commit } = fixture();
    write("src/model.ts", "export const value = 1;");
    write("src/service.ts", 'import "./model.js";');
    write("scripts/run.ts", 'import "../src/service.js";');
    write("tests/run.integration.test.ts", `${launch}(process.execPath, ["--import", "tsx", "scripts/run.ts", "scripts/data.ts"]);`);
    write("tests/data.integration.test.ts", 'record(["scripts/run.ts", "scripts/missing.ts"]);');
    const base = commit();
    write("src/model.ts", "export const value = 2;");
    expect(createAffectedTestsPlanner(root)(base, commit()).shards).toEqual([["tests/run.integration.test.ts"]]);
  });

  it.each([
    ['new URL("../../scripts/bench/missing.ts", import.meta.url)', "../../scripts/bench/missing.ts"],
    ['spawnSync(process.execPath, ["--import", "tsx", "scripts/missing.ts"])', "scripts/missing.ts"],
  ])("fails the planner with the missing script path in %s", (entry, path) => {
    const { root, write, commit } = fixture();
    write("src/source.ts", "export const value = 1;");
    write("tests/scripts/broken.integration.test.ts", entry);
    const base = commit();
    write("src/source.ts", "export const value = 2;");
    const head = commit();
    expect(() => createAffectedTestsPlanner(root)(base, head))
      .toThrow(`Unresolved child-process path "${path}" in tests/scripts/broken.integration.test.ts`);
  });

  it("reports reached native and serial integration tests even when no shard is scheduled", () => {
    const native = "tests/backend/app/composition/storage-compose.integration.test.ts";
    const serial = "tests/backend/storage/browser-roots.native.integration.test.ts";
    const { root, write, commit } = fixture();
    write("src/source.ts", "export const value = 1;");
    for (const file of [native, serial]) write(file, `import "${relative(dirname(file), "src/source.js")}";`);
    write("tests/electron/main.integration.test.ts", "");
    const base = commit();
    write("src/source.ts", "export const value = 2;");
    const head = commit();
    expect(createAffectedTestsPlanner(root)(base, head)).toEqual({ core: false, shardCount: 0, shards: [], pastCap: [], excluded: [native, serial] });
  });

  it("ranks the workflow Explorer tests first when a workflow source changes, so the shard limit keeps them", () => {
    const explorer = "tests/backend/transports/http/routes/explorer.separations.integration.test.ts";
    const { root, write, commit } = fixture({ [explorer]: 300, "tests/a.integration.test.ts": 300 });
    write("src/workflows/separations/workflow.ts", "export const value = 1;");
    write("src/other.ts", "export const value = 1;");
    write("src/catalog.ts", 'export { value } from "./workflows/separations/workflow.js";');
    write("tests/a.integration.test.ts", 'import "../src/workflows/separations/workflow.js"; import "../src/other.js";');
    write(explorer, 'import "../../../../../src/catalog.js";');
    const base = commit();
    write("src/workflows/separations/workflow.ts", "export const value = 2;");
    const workflow = commit();
    write("src/other.ts", "export const value = 2;");
    const other = commit();
    expect(createAffectedTestsPlanner(root)(base, workflow, 1)).toEqual({
      core: true, shardCount: 2, shards: [[explorer]], pastCap: ["tests/a.integration.test.ts"], excluded: [],
    });
    expect(createAffectedTestsPlanner(root)(workflow, other, 1)).toEqual({
      core: false, shardCount: 1, shards: [["tests/a.integration.test.ts"]], ...nothingOmitted,
    });
  });

  it("ranks the committed workflow facts test first for a workflow source change and selects it when the facts file changes", () => {
    const facts = "tests/backend/assistant/plugins/workflows/facts.integration.test.ts";
    const { root, write, commit } = fixture({ [facts]: 300, "tests/a.integration.test.ts": 300 });
    write("src/workflows/person-lookup/workflow.ts", "export const value = 1;");
    write("src/catalog.ts", 'export { value } from "./workflows/person-lookup/workflow.js";');
    write("src/backend/assistant/plugins/workflows/facts.json", "1");
    write("tests/a.integration.test.ts", 'import "../src/workflows/person-lookup/workflow.js";');
    write(facts, 'import "../../../../../src/catalog.js";');
    const base = commit();
    write("src/workflows/person-lookup/workflow.ts", "export const value = 2;");
    const workflow = commit();
    write("src/backend/assistant/plugins/workflows/facts.json", "2");
    const regenerated = commit();
    expect(createAffectedTestsPlanner(root)(base, workflow, 1)).toEqual({
      core: true, shardCount: 2, shards: [[facts]], pastCap: ["tests/a.integration.test.ts"], excluded: [],
    });
    expect(createAffectedTestsPlanner(root)(workflow, regenerated, 1)).toEqual({ core: false, shardCount: 1, shards: [[facts]], ...nothingOmitted });
  });

  it("ranks the predecessor-schema tests first when the actor-source or run-search schema changes", () => {
    const predecessor = "tests/backend/storage/sqlite/worker-custody-predecessor.integration.test.ts";
    const { root, write, commit } = fixture({ [predecessor]: 300, "tests/a.integration.test.ts": 300 });
    write("src/backend/storage/sqlite/run-state-facts.ts", "export const value = 1;");
    write("src/other.ts", "export const value = 1;");
    write("tests/a.integration.test.ts", 'import "../src/backend/storage/sqlite/run-state-facts.js"; import "../src/other.js";');
    write(predecessor, "");
    const base = commit();
    write("src/backend/storage/sqlite/run-state-facts.ts", "export const value = 2;");
    const schema = commit();
    write("src/other.ts", "export const value = 2;");
    const other = commit();
    expect(createAffectedTestsPlanner(root)(base, schema, 1)).toEqual({
      core: true, shardCount: 2, shards: [[predecessor]], pastCap: ["tests/a.integration.test.ts"], excluded: [],
    });
    expect(createAffectedTestsPlanner(root)(schema, other, 1)).toEqual({
      core: false, shardCount: 1, shards: [["tests/a.integration.test.ts"]], ...nothingOmitted,
    });
  });

  it("keeps mandatory tests above target, omits ordinary files and preserves landing packing", () => {
    const projection = "tests/backend/runs/queries/queue-summaries.integration.test.ts";
    const schema = "tests/models/config/authority.integration.test.ts";
    const ordinary = "tests/a.integration.test.ts";
    const { root, write, commit } = fixture({ [projection]: 320, [schema]: 310, [ordinary]: 10 });
    const source = "src/backend/storage/sqlite/run-state-facts.ts";
    write(source, "export const value = 1;");
    write(projection, "");
    write(schema, "");
    write(ordinary, 'import "../src/backend/storage/sqlite/run-state-facts.js";');
    const base = commit();
    write(source, "export const value = 2;");
    const head = commit();
    const plan = createAffectedTestsPlanner(root);
    expect(plan(base, head, 1)).toEqual({
      core: true, shardCount: 2, shards: [[projection, schema]], pastCap: [ordinary], excluded: [],
    });
    expect(plan(base, head, 2)).toEqual({
      core: true, shardCount: 3, shards: [[projection], [schema]], pastCap: [ordinary], excluded: [],
    });
    expect(plan(base, head, 6)).toEqual({
      core: false, shardCount: 3, shards: [[projection], [schema], [ordinary]], ...nothingOmitted,
    });
    write(ordinary, 'import "../src/backend/storage/sqlite/run-state-facts.js"; export const changed = true;');
    expect(plan(base, commit(), 2).shards).toEqual([[ordinary, schema], [projection]]);
  });

  it("fills coder capacity around an oversized importer and preserves its own landing and full shard", () => {
    const name = (letter: string) => `tests/${letter}.integration.test.ts`;
    const { root, write, commit } = fixture({ [name("a")]: 100, [name("b")]: 326.4, [name("c")]: 100 });
    write("src/source.ts", "export const value = 1;");
    write("src/large.ts", "export const value = 1;");
    for (const letter of "ac") write(name(letter), 'import "../src/source.js";');
    write(name("b"), 'import "../src/source.js"; import "../src/large.js";');
    const base = commit();
    write("src/source.ts", "export const value = 2;");
    const head = commit();
    write("src/large.ts", "export const value = 2;");
    expect(createAffectedTestsPlanner(root)(head, commit())).toEqual({ core: true, shardCount: 1, shards: [], pastCap: [name("b")], excluded: [] });
    const expected = [["a"], ["b"], ["c"]].map(group => group.map(name));
    expect(createAffectedTestsPlanner(root)(base, head, 1)).toEqual({
      core: true, shardCount: 2, shards: [[name("a"), name("c")]], pastCap: [name("b")], excluded: [],
    });
    expect(createAffectedTestsPlanner(root)(base, head, 2)).toEqual({
      core: true, shardCount: 2, shards: [[name("a"), name("c")]], pastCap: [name("b")], excluded: [],
    });
    expect(createAffectedTestsPlanner(root)(base, head, 6).shards).toEqual(expected);
    expect(createAffectedTestsPlanner(root)(base, head, Infinity)).toEqual({ core: false, shardCount: 3, shards: expected, ...nothingOmitted });
  });

  it.each(["package.json", "package-lock.json", "vitest.config.ts", "tsconfig.json",
    "tests/support/private-temp-setup.ts", "tests/support/setup-helper.ts"])("marks %s as core", path => {
    const { root, write, commit } = fixture();
    write("tests/portable.integration.test.ts", "");
    write("tests/perf/bench.integration.test.ts", "");
    write("tests/backend/app/composition/storage-compose.integration.test.ts", "");
    write("tests/backend/storage/browser-roots.native.integration.test.ts", "");
    write("tests/scripts/profiles/seed-copy.integration.test.ts", "");
    write("tests/support/private-temp-setup.ts", 'import "./setup-helper.js";');
    write("tests/support/setup-helper.ts", "export const setup = 1;");
    const base = commit();
    write(path, path.endsWith(".json") ? "{}" : 'import "./setup-helper.js"; export const setup = 2;');
    const head = commit();
    expect(createAffectedTestsPlanner(root)(base, head)).toEqual({
      core: true, shardCount: 1, shards: [["tests/portable.integration.test.ts"]],
      pastCap: [],
      excluded: [
        "tests/backend/app/composition/storage-compose.integration.test.ts",
        "tests/backend/storage/browser-roots.native.integration.test.ts",
        "tests/scripts/profiles/seed-copy.integration.test.ts",
      ],
    });
  });

  it("keeps surviving importers of a deleted module and skips the deleted test", () => {
    const { root, git, write, commit } = fixture();
    write("src/removed.ts", "export const value = 1;");
    write("tests/surviving.integration.test.ts", 'import "../src/removed.js";');
    write("tests/removed.integration.test.ts", 'import "../src/removed.js";');
    const base = commit();
    git("rm", "src/removed.ts", "tests/removed.integration.test.ts");
    const head = commit();
    expect(createAffectedTestsPlanner(root)(base, head)).toEqual({
      core: false, shardCount: 1, shards: [["tests/surviving.integration.test.ts"]],
      ...nothingOmitted,
    });
  });

  it.each([
    "tests/backend/runs/queries/queue-summaries.integration.test.ts",
    "tests/backend/transports/http/subscriptions/dashboard-stream.run-panel.integration.test.ts",
  ])("ranks the run-state projection test %s first when a run-state or timeline source changes", projection => {
    const { root, write, commit } = fixture({ [projection]: 300, "tests/a.integration.test.ts": 300 });
    write("src/backend/storage/sqlite/run-state-facts.ts", "export const value = 1;");
    write("src/other.ts", "export const value = 1;");
    write("src/harness.ts", 'export { value } from "./backend/storage/sqlite/run-state-facts.js";');
    write("tests/a.integration.test.ts", 'import "../src/backend/storage/sqlite/run-state-facts.js"; import "../src/other.js";');
    write(projection, `import "${relative(dirname(projection), "src/harness.js")}";`);
    const base = commit();
    write("src/backend/storage/sqlite/run-state-facts.ts", "export const value = 2;");
    const facts = commit();
    write("src/other.ts", "export const value = 2;");
    const other = commit();
    expect(createAffectedTestsPlanner(root)(base, facts, 1)).toEqual({
      core: true, shardCount: 2, shards: [[projection]], pastCap: ["tests/a.integration.test.ts"], excluded: [],
    });
    expect(createAffectedTestsPlanner(root)(facts, other, 1)).toEqual({
      core: false, shardCount: 1, shards: [["tests/a.integration.test.ts"]], ...nothingOmitted,
    });
  });

  it("selects a changed integration test with no imports", () => {
    const { root, write, commit } = fixture();
    write("tests/changed.integration.test.ts", "");
    const base = commit();
    write("tests/changed.integration.test.ts", "export const fixture = 1;");
    const head = commit();
    expect(createAffectedTestsPlanner(root)(base, base)).toEqual({ core: false, shardCount: 0, shards: [], ...nothingOmitted });
    expect(createAffectedTestsPlanner(root)(base, head).shards).toEqual([["tests/changed.integration.test.ts"]]);
  });
});
