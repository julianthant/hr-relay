import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync,readFileSync,realpathSync } from "node:fs";
import { dirname,isAbsolute,join,relative,resolve } from "node:path";
import ts from "typescript";
import { describe,it } from "vitest";
import { TEST_DATA_CONFIG_PATH,TEST_DATA_LOCAL_CONFIG_PATH,TEST_DATA_LOCAL_EXAMPLE_PATH } from "../../../src/models/config/test-data.js";
import { gitVisibleFiles,repoRelative,REPO_ROOT } from "../support/helpers/guard-files.js";
import { childEntrypointBound } from "./child-entrypoint.js";
import {
  ancestors, capabilityViolations, DEFERRED_CAPABILITIES, FORBIDDEN_SHARED_IMPORTS, insideDeferredBody, parseSource,
} from "./fixture-capabilities.js";

function isUnitTest(path: string): boolean {
  return path.startsWith("tests/") && /\.test\.(?:ts|js)$/u.test(path) && !/\.integration\.test\.(?:ts|js)$/u.test(path)
    && !/^tests\/(?:architecture|perf)\//u.test(path);
}
const ARCHITECTURE_HELPERS_ROOT = /^tests\/architecture\/(?:support|[^/]+)\/helpers\//u;
const SHARED_RESOURCE_HARNESSES = new Set([
  "tests/support/helpers/predecessor-profile-credentials.ts",
  "tests/support/helpers/exclusive-session-leases.ts",
  "tests/support/helpers/backend/storage-restore-world.ts",
  "tests/support/helpers/backend/emergency-contact-retry-world.ts",
  'tests/support/helpers/backend/dashboard-port-world.ts',
  "tests/support/helpers/backend/dashboard-journey-process.ts",
  "tests/support/helpers/credential-persistence-fixtures.ts",
  "tests/support/helpers/credential-source-retention.ts",
  "tests/support/helpers/synthetic-database-admission.ts",
  "tests/support/fixtures/integration/separations-run-fixtures.ts",
  "tests/support/fixtures/integration/settings-runtime-corruption-fixtures.ts",
  "tests/support/helpers/integration/storage-recovery-fixture.ts",
  "tests/support/fixtures/preflight/corpus.ts",
  "tests/support/helpers/synthetic-storage-admission.ts",
  "tests/support/helpers/admission-fixture.ts",
  "tests/support/helpers/backend/dashboard-harness.ts",
  "tests/support/helpers/backend/settings-authority-world.ts",
  "tests/support/helpers/backend/http-route-harness.ts",
  "tests/support/helpers/assistant-m1-history-fixture.ts",
  "tests/support/fixtures/storage/historical-flat-profile-fixture.ts",
  "tests/support/fixtures/storage/historical-incomplete-profile-fixture.ts",
  "tests/support/fixtures/storage/retained-historical-data.ts",
  "tests/support/fixtures/storage/historical-run-schema.ts",
  "tests/support/fixtures/storage/historical-recent-schema.ts",
  "tests/support/fixtures/storage/historical-authority-archive.ts",
  "tests/support/fixtures/storage/older-build-authority.ts",
]);
const SHARED_ROOTS = ["tests/support/fixtures", "tests/support/helpers"];
const CROSS_TIER_ROOTS = ["tests", "scripts", "src"];
const IMPORT_SPECIFIER = /(?:from|import)\s*\(?\s*["']([^"']+)["']/gu;

function sourceFiles(roots: readonly string[]): string[] {
  return gitVisibleFiles(roots).filter((path) => /\.(?:ts|tsx|mts|js|mjs)$/u.test(path) && !path.endsWith(".d.ts"));
}

function importsFromText(path: string, text: string): { specifier: string; resolved: string }[] {
  return [...text.matchAll(IMPORT_SPECIFIER)].map((match) => {
    const specifier = match[1] ?? "";
    return { specifier, resolved: specifier.startsWith(".")
      ? repoRelative(resolve(REPO_ROOT, dirname(path), specifier)) : specifier };
  });
}
function importsOf(path: string) {
  return importsFromText(path, readFileSync(join(REPO_ROOT, path), "utf8"));
}

const RETENTION_CASE_IMPORTS = [["credential-source-retention-worker", "startup-upgrade-retention-cases"], ["startup-upgrade-retention-cases", "startup-upgrade-faults"], ["credential-source-retention-worker", "browser-root-retention"], ["credential-source-retention-worker", "logout-retention-cases"], ["credential-source-retention-worker", "setup-protected-close-retention"], ["credential-source-retention-worker", "source-retention-assertions"], ["logout-retention-cases", "logout-retention-seed"], ["logout-retention-cases", "logout-retention-resume"], ["logout-retention-cases", "logout-retention-faults"], ["logout-retention-seed", "logout-retention-cases"], ["logout-retention-resume", "logout-retention-cases"], ["logout-retention-faults", "logout-retention-fault-hooks"], ["logout-retention-fault-hooks", "logout-retention-cases"], ["logout-retention-faults", "logout-retention-cases"], ["logout-retention-faults", "source-retention-assertions"], ["setup-protected-close-retention", "source-retention-assertions"]].map(([owner, module]) => ({ owner: `tests/support/processes/${owner}.ts`, module: `tests/support/processes/${module}.js` }));
const RETENTION_CASE_FILES = [...new Set(RETENTION_CASE_IMPORTS.map(({ module }) => module))].map(path => path.split("/").at(-1)?.replace(/\.js$/u, ".ts"));
const PROCESS_ENTRYPOINTS = [
  { file: "fixed-layout-interruption.ts", consumers: ["tests/backend/app/composition/storage-compose.fixed-layout.integration.test.ts"] },
  { file: "owned-child-probe.ts", consumers: ["tests/support/helpers/owned-child.integration.test.ts"] },
  { file: "ec-member-retry-controller.ts", consumers: ["tests/workflows/emergency-contact/workflow.member-retry.crash.integration.test.ts"] },
  { file: "relay-launcher-parent.ts", consumers: ["tests/scripts/dev/relay.windows-native.integration.test.ts"] },
  { file: "relay-drain-child.ts", consumers: ["tests/scripts/dev/relay.integration.test.ts"] },
  { file: "relay-acquiring-launcher.ts", consumers: ["tests/scripts/dev/relay.integration.test.ts"] },
  { file: "output-lock-holder.ts", consumers: ["tests/scripts/build/backend.integration.test.ts"] },
  { file: "relay-build.ts", consumers: ["tests/scripts/build/backend.integration.test.ts"] },
  { file: "debug-event-child.ts", consumers: ["tests/backend/logs/debug-events.integration.test.ts"] },
  { file: "command-custody-worker.ts", consumers: ["tests/backend/runtime/browser/command-browser.integration.test.ts"] },
  { file: "credential-source-retention-worker.ts", consumers: ["tests/support/helpers/credential-source-retention.ts"] },
  { file: "duo-credential-worker.ts", consumers: ["tests/backend/storage/configuration/canonical-credential-store.recovery.integration.test.ts"] },
  { file: "chatgpt-credential-worker.ts", consumers: ["tests/backend/storage/configuration/chatgpt-credential-repository.integration.test.ts"] },
  { file: "failure-resolution-peer.ts", consumers: ["tests/support/helpers/failure-resolution/fixtures.ts"] },
  { file: 'child-execution-crash-worker.ts', consumers: ['tests/backend/app/composition/worker-compose.child-crash.integration.test.ts'] },
  { file: 'duo-credential-store-worker.ts', consumers: ['tests/backend/storage/configuration/duo-signing.integration.test.ts'] },
  { file: 'storage-restore-attempt-worker.ts', consumers: ['tests/support/helpers/backend/storage-restore-world.ts'] },
  { file: "worker-composition-child.ts", consumers: ["tests/support/helpers/backend/worker-composition-world.ts"] },
  { file: "onboarding-native-orphan-owner.ts", consumers: ["tests/backend/profiles/profile-session.onboarding-native-recovery.integration.test.ts"] },
  { file: "owner-image-close-retention.ts", consumers: ["tests/backend/storage/sqlite/readonly-authority-snapshot.snapshot-behaviour.integration.test.ts"] },
  { file: "owner-image-heartbeat-peer.ts", consumers: ["tests/backend/storage/sqlite/storage-doctor.heartbeat-claim.integration.test.ts"] },
  { file: "onboarding-closure-hold-worker.ts", consumers: ["tests/backend/profiles/profile-session.onboarding-native-recovery.integration.test.ts"] },
  { file: "profile-onboarding-abort-worker.ts", consumers: ["tests/backend/profiles/profile-session.onboarding-native-recovery.integration.test.ts"] },
  { file: "worker-stub-cli.ts", consumers: ["tests/support/helpers/backend/dashboard-child-world.ts"] },
  { file: "fixture-pool-worker.ts", consumers: ["tests/support/helpers/backend/dashboard-child-world.ts"] },
  { file: "dashboard-signal-child.ts", consumers: ["tests/backend/app/composition/dashboard/compose.ctrl-c-mid-run.integration.test.ts", "tests/scripts/test/affected-tests.test.ts",
    "tests/support/helpers/backend/dashboard-journey-process.ts"] },
  { file: "write-fence-owner.ts", consumers: ["tests/support/helpers/backend/worker-lifetime-world.ts"] },
  { file: "run-record-race-worker.ts", consumers: ["tests/support/helpers/backend/run-record-service-world.ts"] },
  { file: "workbook-queue-peer.ts", consumers: ["tests/backend/workbooks/workbook-library-service.master.integration.test.ts"] },
] as const;

function processImportViolations(path: string, text: string): string[] {
  return importsFromText(path, text).filter(({ resolved }) => resolved.startsWith("tests/support/processes/"))
    .filter(({ resolved }) => !RETENTION_CASE_IMPORTS.some(({ owner, module }) => owner === path && module === resolved))
    .map(({ resolved }) => `${path} -> ${resolved}`);
}

function privateSeamViolations(path: string, text: string): string[] {
  const source = parseSource(path, text);
  const failures: string[] = [];
  function visit(node: ts.Node) {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node))
      && /test-data\.local\.json|\.tracker\/credentials/u.test(node.getText(source))) failures.push(node.getText(source));
    if (ts.isPropertyAccessExpression(node) && /^process\.env\.HRAUTO_/u.test(node.getText(source))) failures.push(node.getText(source));
    if (ts.isElementAccessExpression(node) && node.expression.getText(source) === "process.env"
      && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text.startsWith("HRAUTO_")) failures.push(node.getText(source));
    ts.forEachChild(node, visit);
  }
  visit(source);
  return failures;
}

function isIgnored(path: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "-q", "--", path], { cwd: REPO_ROOT, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("test-data ownership", () => {
  it("no cross-tier module imports a unit-only fixture or helper", () => {
    const observed: { importer: string; module: string }[] = [];
    for (const path of sourceFiles(CROSS_TIER_ROOTS).filter((file) => !isUnitTest(file))) {
      for (const { resolved } of importsOf(path)) {
        if (isUnitTest(resolved)) observed.push({ importer: path, module: resolved.replace(/\.js$/u, "") });
      }
    }
    assert.deepEqual(observed, [], "cross-tier code must use shared fixture homes");
    assert.equal(isUnitTest("tests/backend/helper.test.js"), true);
    assert.equal(isUnitTest("tests/support/helpers/helper.test.ts"), true);
    for (const path of ["tests/backend/helper.integration.test.js", "tests/architecture/guard.test.ts", "tests/perf/reference.test.ts", "tests/perf/benchmark.ts", "tests/support/helpers/helper.ts"]) {
      assert.equal(isUnitTest(path), false, path);
    }
    assert.equal(importsFromText("tests/backend/composition.integration.test.ts", 'import "../models/helper.test.js";')[0]?.resolved, "tests/models/helper.test.js");
  });

  it("cross-tier imports use shared architecture helpers", () => {
    const files = sourceFiles(CROSS_TIER_ROOTS).filter((file) => !isUnitTest(file));
    assert.ok(files.length > 0);
    for (const path of files) {
      for (const { resolved } of importsOf(path)) {
        if (ARCHITECTURE_HELPERS_ROOT.test(resolved) && !path.startsWith("tests/architecture/")) {
          assert.fail(`${path} imports an architecture-owned helper directly: ${resolved}`);
        }
      }
    }
  });

  it("process fixtures are exactly recorded child entrypoints and cannot be imported", () => {
    const files = sourceFiles(["tests", "scripts", "src"]);
    assert.deepEqual(sourceFiles(["tests/support/processes"]).map((path) => path.split("/").at(-1)).toSorted(),
      [...PROCESS_ENTRYPOINTS.map((entry) => entry.file), ...RETENTION_CASE_FILES].toSorted());
    for (const { owner, module } of RETENTION_CASE_IMPORTS) {
      assert.equal(importsOf(owner).filter(({ resolved }) => resolved === module).length, 1);
      assert.equal(processImportViolations("tests/support/helpers/violation.ts", `import "../processes/${module.split("/").at(-1) ?? ""}";`).length, 1);
    }
    assert.equal(processImportViolations("tests/support/helpers/violation.ts", 'import "../processes/startup-upgrade-retention-cases.js";').length, 1);
    assert.deepEqual(files.filter((path) => path !== "tests/architecture/tooling/test-data-ownership.test.ts").flatMap((path) => processImportViolations(path, readFileSync(join(REPO_ROOT, path), "utf8"))), []);
    for (const entry of PROCESS_ENTRYPOINTS) {
      const consumers = files.filter((path) => path !== "tests/architecture/tooling/test-data-ownership.test.ts" && !path.startsWith("tests/support/processes/")
        && readFileSync(join(REPO_ROOT, path), "utf8").includes(entry.file));
      assert.deepEqual(consumers.toSorted(), [...entry.consumers].toSorted(), entry.file);
      for (const path of consumers) assert.ok(childEntrypointBound(path, readFileSync(join(REPO_ROOT, path), "utf8"), entry.file), `${path}: ${entry.file} must bind a canonical child entrypoint`);
    }
    assert.equal(processImportViolations("tests/support/helpers/violation.ts", 'import "../processes/worker-stub-cli.js";').length, 1);
    const importer = 'tests/backend/app/composition/worker-compose.child-crash.integration.test.ts';
    const file = 'child-execution-crash-worker.ts';
    const canonical = `new URL('../../../support/processes/${file}', import.meta.url)`;
    const prefix = `import { fileURLToPath as fromUrl } from 'node:url'; import { spawn } from 'node:child_process';`;
    assert.equal(childEntrypointBound(importer, `${prefix} spawn(process.execPath, [fromUrl(${canonical})]);`, file), true);
    assert.equal(childEntrypointBound(importer, `${prefix} spawn(process.execPath, [fromUrl(new URL('file:///foreign/${file}'))]);`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} let root = new URL('file:///foreign/'); spawn(process.execPath, [fromUrl(new URL('../../../support/processes/${file}', root))]);`, file), false);
    assert.equal(childEntrypointBound(importer, `import { spawn } from 'node:child_process'; const fromUrl = (value: URL) => value; spawn(process.execPath, [fromUrl(${canonical})]);`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} spawn(process.execPath, [fromUrl(${canonical}, 'extra')]);`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} function launch(fromUrl: (value: URL) => URL) { spawn(process.execPath, [fromUrl(${canonical})]); }`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} function launch({ fromUrl }: { fromUrl: (value: URL) => URL }) { spawn(process.execPath, [fromUrl(${canonical})]); }`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} const [fromUrl] = supplied; spawn(process.execPath, [fromUrl(${canonical})]);`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} const { nested: { ...fromUrl } } = supplied; spawn(process.execPath, [fromUrl(${canonical})]);`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} function launch() { class fromUrl {} spawn(process.execPath, [fromUrl(${canonical})]); }`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} const URL = supplied; spawn(process.execPath, [fromUrl(${canonical})]);`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} import { URL } from 'untrusted'; spawn(process.execPath, [fromUrl(${canonical})]);`, file), false);
    assert.equal(childEntrypointBound(importer, `${prefix} function launch({ URL }: { URL: unknown }) { spawn(process.execPath, [fromUrl(${canonical})]); }`, file), false);
    assert.equal(childEntrypointBound(importer, `import { fileURLToPath as wrapper } from "node:url"; const holder = function wrapper() { spawn(wrapper(${canonical}), []); };`, file), false);
    assert.equal(childEntrypointBound(importer, `import { fileURLToPath as wrapper } from "node:url"; const holder = class wrapper { launch() { spawn(wrapper(${canonical}), []); } };`, file), false);
    const owned = `import { startOwnedChild } from '../../../support/helpers/owned-child.js'; import { join } from 'node:path';`;
    assert.equal(childEntrypointBound(importer, `${owned} startOwnedChild({ command: process.execPath, args: [join(process.cwd(), 'tests', 'support', 'processes', '${file}')] });`, file), true);
    assert.equal(childEntrypointBound(importer, `${owned} startOwnedChild({ command: process.execPath, env: [join(process.cwd(), 'tests', 'support', 'processes', '${file}')] });`, file), false);
    assert.equal(childEntrypointBound(importer, `import { startOwnedChild } from './elsewhere.js'; import { join } from 'node:path'; startOwnedChild({ args: [join(process.cwd(), 'tests', 'support', 'processes', '${file}')] });`, file), false);

  });

  it("child-entrypoint controls require canonical executable launch binding", () => {
    const path = "tests/scripts/test/child-proof.integration.test.ts", file = "worker-stub-cli.ts";
    const literal = 'join(process.cwd(), "tests", "support", "processes", "worker-stub-cli.ts")';
    assert.equal(childEntrypointBound(path, `const child = ${literal}; spawn(process.execPath, ["--import", "tsx", child]);`, file), true);
    assert.equal(childEntrypointBound(path, `import { join as join_m1 } from "node:path"; const child = ${literal.replace("join(", "join_m1(")}; spawn(process.execPath, ["--import", "tsx", child]);`, file), true);
    assert.equal(childEntrypointBound(path, `const child = ${literal.replace("join(", "join_m1(")}; spawn(process.execPath, ["--import", "tsx", child]);`, file), false);
    const imported = 'import { runInheritedRuntimeChild as runFile } from "../../support/helpers/backend/runtime-lifetime.js";';
    const fileUrl = 'new URL("../../support/processes/worker-stub-cli.ts", import.meta.url)';
    assert.equal(childEntrypointBound(path, `${imported} runFile(lock, ${fileUrl}, []);`, file), true);
    for (const text of [
      `runFile(lock, ${fileUrl}, []);`,
      `${imported} const runFile = () => {}; runFile(lock, ${fileUrl}, []);`,
      `${imported.replace("import {", "import type {")} runFile(lock, ${fileUrl}, []);`,
      `${imported} const URL = class {}; runFile(lock, ${fileUrl}, []);`,
      `${imported} runFile(lock, new URL("../../support/process-fixtures/worker-stub-cli.ts", import.meta.url), []);`,
    ]) assert.equal(childEntrypointBound(path, text, file), false, text);
    for (const text of [`// spawn(process.execPath, [${literal}]);`, `const unused = ${literal};`, `spawn(process.execPath, [${literal.replace('"support", "processes"', '"process-fixtures"')}]);`, 'import "../../support/processes/worker-stub-cli.ts";']) {
      assert.equal(childEntrypointBound(path, text, file), false, text);
    }
  });

  it("binds launcher fixture arguments only through the real imported launcher", () => {
    const path = "tests/scripts/dev/relay.integration.test.ts", file = "relay-drain-child.ts";
    const imported = 'import { startRelay as launch } from "../../../scripts/dev/relay.js"; import { fileURLToPath } from "node:url";';
    const target = 'fileURLToPath(new URL("../../support/processes/relay-drain-child.ts", import.meta.url))';
    const options = `{ backendArguments: ["--import", "tsx", ${target}] }`;
    assert.equal(childEntrypointBound(path, `${imported} launch(${options});`, file), true);
    for (const source of [
      `launch(${options});`, `${imported} function launch() {} launch(${options});`,
      `${imported.replace("import { startRelay", "import type { startRelay")} launch(${options});`,
      `${imported.replace("scripts/dev/relay.js", "scripts/dev/foreign.js")} launch(${options});`,
      `${imported} const unused = ${options};`, `${imported} launch(${options.replace("backendArguments", "args")});`,
      `${imported} launch(${options.replace("support/processes", "support/foreign")});`,
    ]) assert.equal(childEntrypointBound(path, source, file), false, source);
  });

  it("recorded credential capabilities are deferred producer functions", () => {
    for (const entry of DEFERRED_CAPABILITIES) {
      if (entry.module === "playwright" || entry.module === "node:sqlite") continue;
      const path = entry.module.replace(/\.js$/u, ".ts");
      const source = parseSource(path, readFileSync(join(REPO_ROOT, path), "utf8"));
      const producer = source.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === entry.symbol);
      assert.ok(producer !== undefined && ts.isFunctionDeclaration(producer) && producer.body !== undefined, `${path}:${entry.symbol}`);
      const declarationName = producer.name;
      function rejectEagerProducer(node: ts.Node) {
        if (ts.isIdentifier(node) && node.text === entry.symbol && node !== declarationName
          && !ancestors(node).some(ts.isTypeNode)) assert.ok(insideDeferredBody(node), `${path}: eager producer ${entry.symbol}`);
        ts.forEachChild(node, rejectEagerProducer);
      }
      rejectEagerProducer(source);
      assert.equal(capabilityViolations(entry.importer, readFileSync(join(REPO_ROOT, entry.importer), "utf8")).length, 0);
    }
  });

  it("capability checks reject eager calls, aliases, namespaces, unlisted symbols and IIFEs", () => {
    const store = "../../../src/backend/storage/configuration/credential-store.js";
    const current = "../../../src/backend/storage/configuration/current-credential-document.js";
    for (const [path, modulePath, symbol] of [
      ["tests/support/helpers/admission-fixture.ts", store, "createCredentialStore"],
      ["tests/support/helpers/predecessor-profile-credentials.ts", current, "authenticateDocument"],
      ["tests/support/fixtures/storage/historical-incomplete-profile-fixture.ts", "../" + current, "authenticateDocument"],
    ] as const) {
      const prefix = `import { ${symbol} as factory } from "${modulePath}";`;
      assert.deepEqual(capabilityViolations(path, `${prefix} export function fixture() { return factory({}); }`), []);
      for (const suffix of [
        `import { authenticateDocument } from "${modulePath.replace("current-credential-document", "credential-store")}";`,
        `export * from "${modulePath}";`,
        `import * as credential from "${modulePath}";`,
        `import { unlisted } from "${modulePath}";`,
        `import("${modulePath}");`,
        'factory({});', 'new factory({});', 'const alias = factory;', '(() => factory({}))();',
        'function fixture() { return factory({}); } fixture();', '[1].map(() => factory({}));',
        'const fixture = () => factory({}); fixture();',
        'function inner() { return factory({}); } function outer() { return inner(); } outer();']) {
        assert.ok(capabilityViolations(path, `${prefix} ${suffix}`).length > 0, suffix);
      }
    }
    const path = "tests/support/helpers/admission-fixture.ts";
    assert.ok(capabilityViolations(path, 'import * as credential from "../../../src/backend/storage/configuration/credential-store.js";').length > 0);
    assert.ok(capabilityViolations(path, 'import { unlisted } from "../../../src/backend/storage/configuration/credential-store.js";').length > 0);
    assert.ok(capabilityViolations(path, 'import("../../../src/backend/storage/configuration/credential-store.js");').length > 0);
    for (const entry of DEFERRED_CAPABILITIES.filter((item) => item.module === "node:sqlite")) {
      const prefix = 'import { DatabaseSync as database } from "node:sqlite";';
      assert.deepEqual(capabilityViolations(entry.importer, `${prefix} export function fixture() { return new database(":memory:"); }`), []);
      assert.ok(capabilityViolations(entry.importer, `${prefix} const eager = new database(":memory:");`).length > 0, entry.importer);
      assert.ok(capabilityViolations(`${dirname(entry.importer)}/unrecorded-sibling.ts`, `${prefix} export function fixture() { return new database(":memory:"); }`).length > 0, entry.importer);
    }
    const corpus = "tests/support/fixtures/preflight/corpus.ts";
    assert.deepEqual(capabilityViolations(corpus, 'import { chromium } from "playwright"; function test() { vi.spyOn(chromium, "launch"); }'), []);
    assert.ok(capabilityViolations(corpus, 'import { chromium } from "playwright"; function test() { chromium.launch(); }').length > 0);
  });

  it("shared fixtures and helpers stay pure at import", () => {
    const files = sourceFiles(SHARED_ROOTS).filter((path) => !path.endsWith(".test.ts"));
    assert.ok(files.length > 10, "shared fixtures exist");
    const violations: string[] = [];
    const observedResourceHarnesses = new Set<string>();
    for (const path of files) {
      violations.push(...capabilityViolations(path, readFileSync(join(REPO_ROOT, path), "utf8")));
      const source = parseSource(path, readFileSync(join(REPO_ROOT, path), "utf8"));
      const typeOnly = new Set(source.statements.flatMap((statement) =>
        ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly
          && ts.isStringLiteral(statement.moduleSpecifier) ? [statement.moduleSpecifier.text] : []));
      for (const statement of source.statements) {
        if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly
          && ts.isStringLiteral(statement.moduleSpecifier)) typeOnly.delete(statement.moduleSpecifier.text);
      }
      for (const { specifier, resolved } of importsOf(path)) {
        if (typeOnly.has(specifier)) continue;
        if (!FORBIDDEN_SHARED_IMPORTS.some((pattern) => pattern.test(resolved) || pattern.test(specifier))) continue;
        if (SHARED_RESOURCE_HARNESSES.has(path)) observedResourceHarnesses.add(path);
        else violations.push(`${path} -> ${specifier}`);
      }
      const text = readFileSync(join(REPO_ROOT, path), "utf8");
      assert.deepEqual(privateSeamViolations(path, text), [], `${path} names a private seam`);
    }
    assert.deepEqual(violations, []);
    assert.deepEqual(observedResourceHarnesses, SHARED_RESOURCE_HARNESSES);
  });

  it("private-seam controls ignore comments and reject executable references", () => {
    const path = "tests/support/fixtures/private-seam-proof.ts";
    assert.deepEqual(privateSeamViolations(path, '// config/test-data.local.json .tracker/credentials process.env.HRAUTO_SECRET'), []);
    for (const text of ['const path = "config/test-data.local.json";', 'read(".tracker/credentials");', 'process.env.HRAUTO_SECRET;', 'process.env["HRAUTO_SECRET"];']) {
      assert.ok(privateSeamViolations(path, text).length > 0, text);
    }
  });

  it("tracks the shared inputs, ignores the private file and keeps the example value-free", () => {
    const visible = new Set(gitVisibleFiles(["config", "tests/support/fixtures/documents"]));
    assert.ok(visible.has(TEST_DATA_CONFIG_PATH), `${TEST_DATA_CONFIG_PATH} must be visible to git`);
    assert.ok(visible.has(TEST_DATA_LOCAL_EXAMPLE_PATH), `${TEST_DATA_LOCAL_EXAMPLE_PATH} must be visible to git`);
    assert.equal(visible.has(TEST_DATA_LOCAL_CONFIG_PATH), false, `${TEST_DATA_LOCAL_CONFIG_PATH} must never be visible to git`);
    assert.equal(isIgnored(TEST_DATA_LOCAL_CONFIG_PATH), true, `${TEST_DATA_LOCAL_CONFIG_PATH} must be gitignored`);
    assert.equal(isIgnored(`${dirname(TEST_DATA_LOCAL_CONFIG_PATH)}/.test-data.local.00000000-0000-4000-8000-000000000000.tmp`), true, "an orphaned private staging file must be gitignored");
    assert.equal(isIgnored(TEST_DATA_CONFIG_PATH), false);
    assert.equal(isIgnored(TEST_DATA_LOCAL_EXAMPLE_PATH), false);
    const example = JSON.parse(readFileSync(join(REPO_ROOT, TEST_DATA_LOCAL_EXAMPLE_PATH), "utf8")) as { inputs: Record<string, { value: string | Record<string, string | number> }>; files: Record<string, string> };
    for (const [name, entry] of Object.entries(example.inputs)) {
      if (name === "onboardingCanaryRosterRow") {
        assert.ok(typeof entry.value === "object");
        const { expectedVersion, ...placeholders } = entry.value;
        assert.deepEqual([expectedVersion, Object.keys(placeholders).sort()], [1, ["libraryId", "rowId", "sheetId"]]);
        for (const value of Object.values(placeholders)) assert.ok(typeof value === "string" && /^<[^<>]+>$/u.test(value));
      } else {
        assert.ok(typeof entry.value === "string");
        assert.match(entry.value, /^<[^<>]+>$/u, `example input ${name} must be a <placeholder>`);
      }
    }
    for (const [name, path] of Object.entries(example.files)) {
      assert.match(path, /^<[^<>]+>$/u, `example file ${name} must be a <placeholder>`);
    }

    const shared = JSON.parse(readFileSync(join(REPO_ROOT, TEST_DATA_CONFIG_PATH), "utf8")) as { files: Record<string, { path: string }> };
    const repoReal = realpathSync(REPO_ROOT);
    for (const [name, file] of Object.entries(shared.files)) {
      const declared = resolve(REPO_ROOT, dirname(TEST_DATA_CONFIG_PATH), file.path);
      assert.ok(existsSync(declared), `declared file ${name} must exist`);
      const real = realpathSync(declared);
      const rel = relative(repoReal, real).replaceAll("\\", "/");
      assert.ok(rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel), `declared file ${name} must resolve inside the repository`);
      assert.ok(visible.has(rel), `declared file ${name} (${rel}) must be visible to git`);
      assert.equal(isIgnored(rel), false, `declared file ${name} must not be ignored`);
    }
  });

  it("the shared-fixture README names every shared module", () => {
    const readme = readFileSync(join(REPO_ROOT, "tests/support/fixtures/README.md"), "utf8");
    const missing = sourceFiles(SHARED_ROOTS)
      .filter((path) => !path.endsWith(".test.ts"))
      .map((path) => path.replace(/^tests\/support\/(?:fixtures|helpers)\//u, "").replace(/\.(?:ts|tsx)$/u, ""))
      .filter((stem) => !stem.includes("/"))
      .filter((stem) => !readme.includes(stem) && !isCoveredByFamily(readme, stem));
    assert.deepEqual(missing, [], "add the module to the ownership map in tests/support/fixtures/README.md");
  });
});

function isCoveredByFamily(readme: string, stem: string): boolean {
  if (stem.endsWith("-seams")) return readme.includes("seams");
  return false;
}
