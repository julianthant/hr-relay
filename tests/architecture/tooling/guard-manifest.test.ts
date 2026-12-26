import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync,mkdirSync,readFileSync,rmSync,writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join,relative } from "node:path";
import ts from "typescript";
import { describe,it } from "vitest";
import inventory from "../../../docs/guard-inventory.json" with { type: "json" };
import {
  architectureProjectViolations, configuredTestProjects, configuredTestReporters, coverageExclusionActivationViolations,
  SAFETY_CRITICAL_FILES, testProjectTopologyViolations, type CoverageExclusion,
} from "./guard-projects.js";
import {
  approvedDelegations, backendLayers, dependencyTargets, exactPairs, forbiddenDirections, runtimeCycles,
  unclassifiedRoots, workflowDelegations, writeFixture,
} from "./guard-layering-cases.js";
import vitestConfig,{
REBUILD_ARCHITECTURE_TEST_EXCLUDE,
REBUILD_ARCHITECTURE_TEST_INCLUDE,
REBUILD_COVERAGE_EXCLUSIONS,
REBUILD_COVERAGE_FLOORS,
REBUILD_INTEGRATION_TEST_EXCLUDE,
REBUILD_INTEGRATION_TEST_INCLUDE,
REBUILD_PERF_TEST_EXCLUDE,
REBUILD_PERF_TEST_INCLUDE,
REBUILD_TEST_PROJECTS,
REBUILD_TEST_REPORTERS,
REBUILD_UNIT_TEST_EXCLUDE,
REBUILD_UNIT_TEST_INCLUDE,
} from "../../../vitest.config.js";
import { gitVisibleFiles,REPO_ROOT,walkFiles } from "../support/helpers/guard-files.js";
import {
  auditFailLoudCatchDefaults, auditReviewedCatchDefaults, auditRebuildRatchetArm,
} from "./helpers/ratchet-arms.js";
import { REQUIRED_REBUILD_RATCHET_NAMES, rebuildRatchetFixture } from "./helpers/ratchet-specs.js";
import { REVIEWED_CATCH_DEFAULTS, type ReviewedCatchDefault } from "./helpers/reviewed-catch-defaults.js";

const ARCHITECTURE_ROOT = join(REPO_ROOT, inventory.architectureRoot);
const packageJson = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};

export function discoverArchitectureTests(root: string): string[] {
  return walkFiles(root, { extensions: [".ts"] })
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => relative(REPO_ROOT, file).replaceAll("\\", "/"))
    .sort();
}

describe("reviewed architecture guard manifest", () => {

  it("recursively registers every guard file exactly once and every entry exists", () => {
    const { guards } = inventory;
    const names = guards.map(({ name }) => name);
    assert.equal(new Set(names).size, names.length, "guard names must be unique");

    const registered = guards.map(({ file }) => file).sort();
    assert.deepEqual(
      registered,
      discoverArchitectureTests(ARCHITECTURE_ROOT),
      "recursive guard file discovery and inventory must match exactly",
    );
    for (const entry of guards) {
      assert.ok(entry.invariant.trim(), `${entry.name} must state its invariant`);
      assert.ok(entry.owner.trim(), `${entry.name} must name its owner`);
      assert.ok(existsSync(join(REPO_ROOT, entry.file)), entry.file);
    }
  });

  it("keeps four exact projects with complete architecture and single test ownership", () => {
    const actual = {
      command: packageJson.scripts[inventory.testScript] ?? "",
      unitInclude: REBUILD_UNIT_TEST_INCLUDE,
      unitExclude: REBUILD_UNIT_TEST_EXCLUDE,
      integrationInclude: REBUILD_INTEGRATION_TEST_INCLUDE,
      integrationExclude: REBUILD_INTEGRATION_TEST_EXCLUDE,
      architectureInclude: REBUILD_ARCHITECTURE_TEST_INCLUDE,
      architectureExclude: REBUILD_ARCHITECTURE_TEST_EXCLUDE,
      perfInclude: REBUILD_PERF_TEST_INCLUDE,
      perfExclude: REBUILD_PERF_TEST_EXCLUDE,
      reporters: REBUILD_TEST_REPORTERS,
    };
    assert.deepEqual(architectureProjectViolations(actual), []);
    assert.deepEqual(REBUILD_TEST_PROJECTS.map(({ name }) => name), ["unit", "integration", "architecture", "perf"]);
    assert.deepEqual(configuredTestProjects(vitestConfig), REBUILD_TEST_PROJECTS);
    assert.deepEqual(configuredTestReporters(vitestConfig), REBUILD_TEST_REPORTERS);
    assert.deepEqual(testProjectTopologyViolations(REPO_ROOT), []);

    for (const bypass of [
      { ...actual, command: "vitest run tests/architecture --reporter=dot" },
      { ...actual, command: "vitest run --project unit --reporter=dot" },
      { ...actual, command: "vitest run --project architecture guard-manifest.test.ts --reporter=dot" },
      { ...actual, command: "vitest run --project architecture --exclude runtime-isolation.test.ts --reporter=dot" },
      { ...actual, command: "vitest run --project architecture --config narrow.config.ts --reporter=dot" },
      { ...actual, unitExclude: ["tests/unit/fake.test.ts"] },
      { ...actual, integrationInclude: [] },
      { ...actual, integrationExclude: ["tests/integration/**"] },
      { ...actual, unitExclude: ["tests/architecture/tooling/guard-manifest.test.ts"] },
      { ...actual, integrationExclude: [] },
      { ...actual, architectureInclude: ["tests/architecture/tooling/guard-manifest.test.ts"] },
      { ...actual, architectureInclude: ["tests/architecture/*.test.ts"] },
      { ...actual, architectureExclude: ["tests/architecture/runtime-isolation.test.ts"] },
      { ...actual, perfInclude: ["tests/perf/**/*.integration.test.ts"] },
      { ...actual, perfExclude: ["tests/perf/**"] },
      { ...actual, reporters: ["dot"] },
    ]) {
      assert.ok(architectureProjectViolations(bypass).length > 0, JSON.stringify(bypass));
    }

    const root = join(tmpdir(), `hrauto-test-topology-${process.pid}-${Date.now()}`);
    try {
      writeFixture(root, "tests/models/owned.test.ts", "export {};\n");
      writeFixture(root, "tests/architecture/guard.test.ts", "export {};\n");
      writeFixture(root, "tests/models/real.integration.test.ts", "export {};\n");
      writeFixture(root, "tests/perf/shape.integration.test.ts", "export {};\n");
      assert.deepEqual(testProjectTopologyViolations(root), []);
      const missingPerf = REBUILD_TEST_PROJECTS.filter(({ name }) => name !== "perf");
      assert.match(testProjectTopologyViolations(root, missingPerf).join("\n"),
        /tests\/perf\/shape\.integration\.test\.ts: expected exactly one Vitest project, found none/u);
      const integrationPerfLeak = REBUILD_TEST_PROJECTS.map((project) => project.name === "integration"
        ? { ...project, exclude: [] }
        : project);
      assert.match(testProjectTopologyViolations(root, integrationPerfLeak).join("\n"),
        /tests\/perf\/shape\.integration\.test\.ts: expected exactly one Vitest project, found integration, perf/u);
      writeFixture(root, "tests/support/helpers/helper.test.ts", "export {};\n");
      writeFixture(root, "tests/types/input.integration.test.ts", "export {};\n");
      assert.deepEqual(testProjectTopologyViolations(root), []);
      const narrowed = REBUILD_TEST_PROJECTS.map((project) => project.name === "unit"
        ? { ...project, include: ["tests/models/**/*.test.ts", "tests/support/**/*.test.ts"] }
        : project);
      writeFixture(root, "tests/scenario/walk.test.ts", "export {};\n");
      assert.match(testProjectTopologyViolations(root, narrowed).join("\n"),
        /walk\.test\.ts: expected exactly one Vitest project, found none/u);
      writeFixture(root, "tests/unknown/orphan.test.ts", "export {};\n");
      assert.match(testProjectTopologyViolations(root, narrowed).join("\n"), /orphan\.test\.ts: expected exactly one Vitest project, found none/u);
      writeFixture(root, "tests/scenario/combined/live.combined.test.ts", "export {};\n");
      assert.match(
        testProjectTopologyViolations(root, narrowed).join("\n"),
        /live\.combined\.test\.ts: expected exactly one Vitest project, found none/u,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs isolated forks without process-global web storage under the root worker cap", () => {
    assert.equal(vitestConfig.test?.pool, "forks");
    assert.equal(vitestConfig.test?.isolate, true);
    assert.deepEqual(vitestConfig.test?.execArgv, ["--no-experimental-webstorage"]);
    assert.equal(vitestConfig.test?.maxWorkers, Math.min(4, availableParallelism()));
  });

  it("pins independently activated coverage exclusions and ratified floors", () => {
    const digest = createHash("sha256").update(JSON.stringify(REBUILD_COVERAGE_EXCLUSIONS)).digest("hex");
    assert.equal(digest, inventory.coveragePolicy.exclusionListSha256);
    const patterns = REBUILD_COVERAGE_EXCLUSIONS.map(({ pattern }) => pattern);
    assert.equal(new Set(patterns).size, patterns.length, "coverage exclusions must be unique");
    assert.deepEqual(coverageExclusionActivationViolations(REBUILD_COVERAGE_EXCLUSIONS, REPO_ROOT), []);

    const root = join(tmpdir(), `hrauto-coverage-policy-${process.pid}-${Date.now()}`);
    const planned: CoverageExclusion = {
      pattern: "owned/**/*.ts",
      activation: { ownerRoot: "owned", status: "planned" },
      reason: "fixture",
    };
    try {
      assert.deepEqual(coverageExclusionActivationViolations([planned], root), []);
      mkdirSync(join(root, "owned"), { recursive: true });
      assert.match(coverageExclusionActivationViolations([planned], root).join("\n"), /planned exclusion owner/);
      const active = { ...planned, activation: { ...planned.activation, status: "active" as const } };
      assert.match(coverageExclusionActivationViolations([active], root).join("\n"), /stale/);
      writeFixture(root, "owned/generated.ts", "export {};\n");
      assert.deepEqual(coverageExclusionActivationViolations([active], root), []);
      rmSync(join(root, "owned"), { recursive: true, force: true });
      assert.match(coverageExclusionActivationViolations([active], root).join("\n"), /owner is missing/);
      assert.match(
        coverageExclusionActivationViolations([{ ...planned, activation: { ownerRoot: planned.pattern, status: "planned" } }], root).join("\n"),
        /ownerRoot cannot equal/,
      );
      assert.match(
        coverageExclusionActivationViolations([
          planned,
          { ...planned, pattern: "owned/nested/**/*.ts", activation: { ownerRoot: "owned/nested", status: "planned" } },
        ], root).join("\n"),
        /owner roots overlap/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    assert.ok(REBUILD_COVERAGE_FLOORS.global.lines >= inventory.coveragePolicy.minimumFloors.global);
    assert.ok(REBUILD_COVERAGE_FLOORS.global.statements >= inventory.coveragePolicy.minimumFloors.global);
    assert.ok(REBUILD_COVERAGE_FLOORS.global.functions >= inventory.coveragePolicy.minimumFloors.global);
    assert.ok(REBUILD_COVERAGE_FLOORS.safetyCritical.lines >= inventory.coveragePolicy.minimumFloors.safetyCritical);
    assert.equal(REBUILD_COVERAGE_FLOORS.branches.phase1ReportOnly, true);
    assert.ok(REBUILD_COVERAGE_FLOORS.branches.phase2Global >= 50);
    assert.ok(REBUILD_COVERAGE_FLOORS.branches.phase2SafetyCritical >= 70);

    const installationFiles = gitVisibleFiles(["src/backend/storage/admission/installation"]).filter((file) => file.endsWith(".ts"));
    const firstInstallationFile = installationFiles[0];
    assert.ok(firstInstallationFile);
    const movedCoreFiles = [...SAFETY_CRITICAL_FILES, ...installationFiles];
    const thresholds = vitestConfig.test?.coverage?.thresholds as Record<string, unknown> | undefined;
    assert.ok(thresholds);
    const missingFloors = (candidate: Record<string, unknown>): string[] => movedCoreFiles.filter((path) =>
      candidate[path] !== REBUILD_COVERAGE_FLOORS.safetyCritical);
    assert.deepEqual(missingFloors(thresholds), []);
    assert.deepEqual(missingFloors({ ...thresholds, [movedCoreFiles[0] ?? ""]: undefined }), [movedCoreFiles[0]]);
    assert.deepEqual(missingFloors({ ...thresholds, [firstInstallationFile]: undefined }), [firstInstallationFile]);
  });

  it("executes every required rebuild ratchet arm and proves its violating fixture is caught", () => {
    assert.deepEqual(
      [...inventory.rebuildRatchetActivation.requiredGuardNames].sort(),
      [...REQUIRED_REBUILD_RATCHET_NAMES].sort(),
    );
    for (const name of REQUIRED_REBUILD_RATCHET_NAMES) {
      const actual = auditRebuildRatchetArm(name, REPO_ROOT);
      assert.deepEqual(actual.violations, [], `${name} found rebuild violations`);
      if (actual.state === "active") assert.ok(actual.files.length > 0, `${name} active scan is empty`);

      const root = join(tmpdir(), `hrauto-ratchet-${name}-${process.pid}-${Date.now()}`);
      try {
        const fixture = rebuildRatchetFixture(name);
        for (const [path, content] of Object.entries(fixture.files)) writeFixture(root, path, content);
        const result = auditRebuildRatchetArm(name, root, []);
        assert.equal(result.state, "active", `${name} fixture did not activate its scanner`);
        assert.ok(result.files.length > 0, `${name} fixture resolved no files`);
        assert.match(result.violations.join("\n"), fixture.expected, `${name} fixture bypassed its executable arm`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("pins reviewed catch statements while permitting edits outside them", () => {
    const root = join(tmpdir(), `hrauto-reviewed-catches-${process.pid}-${Date.now()}`);
    const pinnedStatements = (entry: ReviewedCatchDefault, source: string): readonly ts.Node[] => {
      const ast = ts.createSourceFile(entry.path, source, ts.ScriptTarget.Latest, true);
      const statements: ts.Node[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isTryStatement(node) || ts.isCallExpression(node)) {
          const sha256 = createHash("sha256").update(source.slice(node.getStart(ast), node.end)).digest("hex");
          if (entry.statements.some(pin => pin.sha256 === sha256)) statements.push(node);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
      return statements;
    };
    try {
      for (const entry of REVIEWED_CATCH_DEFAULTS) {
        const source = readFileSync(join(REPO_ROOT, entry.path), "utf8");
        assert.ok(auditFailLoudCatchDefaults(entry.path, source).length > 0);
        const statements = pinnedStatements(entry, source);
        assert.equal(statements.length, entry.statements.reduce((sum, pin) => sum + pin.occurrences, 0));
        assert.ok(statements.length > 0);
        writeFixture(root, entry.path, source);
      }
      assert.deepEqual(auditRebuildRatchetArm("fail-loud-catch-default", root).violations, []);
      for (const entry of REVIEWED_CATCH_DEFAULTS) {
        const target = join(root, entry.path), source = readFileSync(target, "utf8");
        writeFileSync(target, source + "\ntry { broken(); } catch { return []; }\n");
        const violations = auditRebuildRatchetArm("fail-loud-catch-default", root).violations;
        assert.ok(violations.some(value => value.includes("catch returns a bare default")));
        assert.ok(violations.some(value => value.includes("re-review required")));
        writeFileSync(target, source + "\n// outside source-byte control\nconst outsideReviewedStatement = 1;\n");
        assert.deepEqual(auditRebuildRatchetArm("fail-loud-catch-default", root).violations, []);
        const statement = pinnedStatements(entry, source)[0];
        assert.ok(statement);
        const inside = statement.end - 1;
        writeFileSync(target, source.slice(0, inside) + "/* inside source-byte control */" + source.slice(inside));
        const changedBytes = auditRebuildRatchetArm("fail-loud-catch-default", root).violations;
        assert.ok(changedBytes.some(value => value.includes(entry.path) && value.includes("re-review required")));
        assert.ok(changedBytes.some(value => value.includes(entry.path) && value.includes("bare default")));
        writeFileSync(target, source);
        assert.deepEqual(auditRebuildRatchetArm("fail-loud-catch-default", root).violations, []);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("requires exact finding-bearing statement multisets and retains each finding", () => {
    const path = "fixture.ts";
    const guarded = "try { work(); } catch { return []; } finally { cleanup(); }";
    const promise = "request().catch(() => { audit(); return {}; })";
    const pin = (source: string, kind: "try" | "promise", occurrences = 1) => ({
      kind, sha256: createHash("sha256").update(source).digest("hex"), occurrences,
    });
    const reviewed = (statements: ReviewedCatchDefault["statements"]): ReviewedCatchDefault => ({
      path, reason: "Fixture review", statements,
    });
    const assertRejected = (source: string, entry: ReviewedCatchDefault): void => {
      const violations = auditReviewedCatchDefaults(path, source, entry);
      assert.ok(violations.some(value => value.includes("re-review required")), source);
      for (const finding of auditFailLoudCatchDefaults(path, source)) assert.ok(violations.includes(finding));
    };
    const tryReview = reviewed([pin(guarded, "try")]);
    assert.deepEqual(auditReviewedCatchDefaults(path, guarded, tryReview), []);
    for (const changed of [
      guarded.replace("work()", "differentWork()"),
      guarded.replace("return []", "audit(); return []"),
      guarded.replace("cleanup()", "differentCleanup()"),
      guarded.replace("work();", "work(); /* byte control */"),
    ]) assertRejected(changed, tryReview);
    const promiseReview = reviewed([pin(promise, "promise")]);
    assert.deepEqual(auditReviewedCatchDefaults(path, promise, promiseReview), []);
    for (const changed of [promise.replace("request()", "otherRequest()"), promise.replace("audit()", "otherAudit()")]) {
      assertRejected(changed, promiseReview);
    }
    assert.deepEqual(auditReviewedCatchDefaults(path, `// outside\nconst extra = 1;\n${guarded}`, tryReview), []);
    assertRejected(`${guarded}\ntry { other(); } catch { return false; }`, tryReview);
    assertRejected("", tryReview);
    assertRejected(guarded, reviewed([]));
    assertRejected(guarded, reviewed([pin(guarded, "try", 0)]));
    assertRejected(guarded, reviewed([pin(guarded, "try", -1)]));
    assertRejected(guarded, reviewed([pin(guarded, "try", 1.5)]));
    assertRejected(guarded, reviewed([pin(guarded, "promise")]));
    assertRejected(guarded, reviewed([pin(guarded, "try"), pin(guarded, "try")]));
    assertRejected(`${guarded}\n${guarded}`, tryReview);
    assertRejected(guarded, reviewed([pin(guarded, "try", 2)]));
    assert.deepEqual(auditReviewedCatchDefaults(path, `${promise};\n${promise};`, reviewed([pin(promise, "promise", 2)])), []);
    assertRejected(`${promise};\n${promise};\n${promise};`, reviewed([pin(promise, "promise", 2)]));
    const safe = "try { work(); } catch (error) { throw error; }";
    assertRejected(`${guarded}\n${safe}`, reviewed([pin(guarded, "try"), pin(safe, "try")]));
    assertRejected(safe, reviewed([pin(safe, "try")]));
    const multiple = "try { work(); } catch { const fallback = null; recovered = false; return []; }";
    const multipleFindings = auditFailLoudCatchDefaults(path, multiple);
    assert.deepEqual(multipleFindings, [
      `${path}: catch initializes a bare default`, `${path}: catch assigns a bare default`, `${path}: catch returns a bare default`,
    ]);
    assert.deepEqual(auditReviewedCatchDefaults(path, multiple, reviewed([pin(multiple, "try")])), []);
    assertRejected(multiple, reviewed([pin(multiple, "try", 3)]));
    const inner = "try { nested(); } catch { return []; }";
    const outer = `try { work(); } catch { ${inner} return false; }`;
    assert.equal(auditFailLoudCatchDefaults(path, outer).length, 2);
    assert.deepEqual(auditReviewedCatchDefaults(path, outer, reviewed([pin(outer, "try"), pin(inner, "try")])), []);
    assertRejected(outer, reviewed([pin(outer, "try")]));
    assertRejected(outer, reviewed([pin(inner, "try")]));
  });

  it.each([
    ["backend/storage", '"./view.js"'], ["dashboard", '"./view.js"'],
    ["backend/storage", '("./view.js")'], ["dashboard", '(("./" as const) + "view.js" satisfies string)!'],
  ])("identifies the lazy edge owner in %s for %s", (owner, argument) => {
    const root = join(tmpdir(), `relay-lazy-cycle-${process.pid}-${Date.now()}`);
    try {
      writeFixture(root, `src/${owner}/load.ts`, `export const load = () => import(${argument});`);
      writeFixture(root, `src/${owner}/view.tsx`, 'export type Load = typeof import("./load.js");');
      assert.deepEqual(auditRebuildRatchetArm("import-cycles", root).violations, []);
      writeFixture(root, `src/${owner}/view.tsx`, 'export { load } from "./entry";');
      writeFixture(root, `src/${owner}/entry/index.ts`, 'export { load } from "../load.js";');
      assert.deepEqual(auditRebuildRatchetArm("import-cycles", root).violations, [
        `lazy import cycle: ${owner}/load.ts -> ${owner}/view.tsx -> ${owner}/entry/index.ts -> ${owner}/load.ts`,
      ]);
      assert.equal(inventory.rebuildRatchetActivation.lazyImportCycles, "tests/architecture/tooling/helpers/lazy-import-cycles.json");
      const key = owner === "dashboard" ? "dashboard" : "storage";
      const pins = { storage: {}, dashboard: {}, other: {}, [key]: { [`${owner}/load.ts`]: { [`${owner}/view.tsx`]: 1 } } };
      const audit = () => auditRebuildRatchetArm("import-cycles", root, [], pins).violations;
      assert.deepEqual(audit(), []);
      writeFixture(root, `src/${owner}/load.ts`, `export const load = () => [import("./view.js"), import(${argument})];`);
      assert.match(audit().join("\n"), /lazy import cycle/u);
      writeFixture(root, `src/${owner}/load.ts`, 'export type Load = typeof import("./view.js");');
      assert.match(audit().join("\n"), /stale lazy import cycle/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("distinguishes erased type dependencies from runtime cycles without relaxing layering", runtimeCycles);
  it("rejects source files without a classified root", unclassifiedRoots);
  it("classifies backend responsibilities and refuses lower-to-higher imports", backendLayers);
  it("ratchets exact layering import pairs and rejects stale entries", exactPairs);
  it("refuses backend imports from workflows and the dashboard, and dashboard imports from the backend", forbiddenDirections);
  it("pins the layering exceptions, including the approved parent-to-child workflow delegations", approvedDelegations);
  it("allows only listed cross-workflow delegation imports and rejects stale entries", workflowDelegations);
  it("checks workflow, dashboard and CLI layers as dependency targets", dependencyTargets);
  it("keeps fail-loud catch scanning semantic across multi-statement and nested handlers", () => {
    const violating = [
      "try { work(); } catch { log.warn('failed'); return []; }",
      "request().catch(() => { audit(); return {}; });",
      "try { work(); } catch { if (retryable) { recovered = false; } throw new Error('failed'); }",
      "request().catch(() => { if (missing) return 0; throw new Error('failed'); });",
      "try { work(); } catch { audit(); const fallback = null; return fallback; }",
    ];
    for (const [index, content] of violating.entries()) {
      assert.equal(auditFailLoudCatchDefaults(`fixture-${String(index)}.ts`, content).length > 0, true, content);
    }

    const allowed = [
      "try { work(); } catch (error) { log.warn('failed'); throw error; }",
      "request().catch((error) => { throw error; });",
      "try { work(); } catch (error) { return { state: 'unknown', reason: error.message }; }",
      "request().catch((error) => recoverKnownFailure(error));",
      "try { work(); } catch (error) { const nested = () => []; log.warn('return []; catch { result = false; }'); throw error; }",
      "const text = 'request.catch(() => { return []; })'; // catch { return {}; }",
    ];
    for (const [index, content] of allowed.entries()) {
      assert.deepEqual(auditFailLoudCatchDefaults(`allowed-${String(index)}.ts`, content), [], content);
    }
  });
});
