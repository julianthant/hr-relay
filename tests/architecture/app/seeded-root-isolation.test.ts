import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";
import { NODE_WORKER, SEEDED_ROOT, seededStartupViolations, repositorySource, type ReadSource } from "./helpers/seeded-startup-walk.js";

const LAUNCH_READERS: Readonly<Record<string, readonly string[]>> = {
  seededLaunchFromEnvironment: ["src/backend/app/bootstrap/seeded-dashboard.ts", "src/backend/app/config/launch-workspace.ts"],
  readSeededLaunch: ["src/backend/app/config/launch-workspace.ts", "src/models/config/secrets.ts"],
};

const at = (name: string): string => `src/backend/app/bootstrap/${name}.ts`;
const workerMember = (owner: string, member: string): string => `import { Worker } from "node:worker_threads";\nexport class ${owner} {\n  ${member}() { return new Worker("./job.js"); }\n}`;

const SECTION_READS = "src/backend/app/composition/dashboard/seeded-section-reads.ts";

function planted(rootSuffix: string, modules: Readonly<Record<string, string>> = {}): ReadSource {
  return path => path === SEEDED_ROOT ? `${repositorySource(path) ?? ""}\n${rootSuffix}`
    : path === SECTION_READS && modules[path] === undefined ? "export function mountSeededSectionReads(): void {}\n"
    : modules[path] ?? repositorySource(path);
}

describe("seeded root isolation", () => {
  it("constructs no credential store, browser or worker in the seeded dashboard", () => {
    assert.deepEqual(seededStartupViolations(repositorySource), []);
  });

  it.each(["createCanonicalCredentials", "createChatGptCredentialRepository", "createCredentialStore"])(
    "rejects %s in seeded section reads", constructor => {
      assert.deepEqual(seededStartupViolations(planted("", {
        [SECTION_READS]: `export function mountSeededSectionReads() { ${constructor}({}); }`,
      })), [`${SECTION_READS}: ${constructor}`]);
    },
  );

  it("rejects a constructor in the root and one reached through a startup dynamic import", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted(
      'function later() { return createCredentialStore({}); }\nawait import("./planted-owner.js");',
      { [owner]: 'export const browser = await chromium.launchPersistentContext("profile");' },
    )), [`${owner}: launchPersistentContext`, `${SEEDED_ROOT}: createCredentialStore`]);
  });

  it("rejects construction reached through a helper the root invokes", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted(
      'import { boot as start } from "./planted-owner.js";\nstart();',
      { [owner]: "export function boot() { return open(); }\nconst open = () => createCredentialStore({});" },
    )), [`${owner}: createCredentialStore`]);
  });

  it("rejects the production worker-pool factory reached from a module initializer", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted(
      'import "./planted-owner.js";',
      { [owner]: "function startWorkers() { return createWorkerPool({}); }\nexport const workers = startWorkers();" },
    )), [`${owner}: createWorkerPool`]);
  });

  it("activates nothing through a parameter that shares a constructing function's name", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted('import { boot } from "./planted-owner.js";\nboot(() => 1);', {
      [owner]: "export function boot(open: () => number) { return open(); }\nexport function open() { return createCredentialStore({}); }",
    })), []);
  });

  it("rejects a constructing callback passed from startup", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted('import { boot, make } from "./planted-owner.js";\nboot(make);', {
      [owner]: "export function boot(run: () => unknown) { return run(); }\nexport function make() { return createCredentialStore({}); }",
    })), [`${owner}: createCredentialStore`]);
  });

  it("rejects an imported constructing function called from startup", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted('import { make } from "./planted-owner.js";\nmake();', {
      [owner]: "export function make() { return createCredentialStore({}); }",
    })), [`${owner}: createCredentialStore`]);
  });

  it("rejects a Node worker constructed in a #private method reached from startup", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted('import { Owner } from "./planted-owner.js";\nnew Owner().run();', {
      [owner]: 'import { Worker } from "node:worker_threads";\nexport class Owner {\n  #spawn() { return new Worker("./job.js"); }\n  run() { return this.#spawn(); }\n}',
    })), [`${owner}: ${NODE_WORKER}`]);
  });

  it("allows a #private method that constructs a browser when startup never reaches it", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted('import "./planted-owner.js";', {
      [owner]: 'export class Owner {\n  async #open() { return await chromium.launchPersistentContext("profile"); }\n}',
    })), []);
  });

  it.each([
    { title: "an imported alias", suffix: 'import { Worker as Thread } from "node:worker_threads";\nnew Thread("./job.js");' },
    { title: "its own name", suffix: 'import { Worker } from "node:worker_threads";\nfunction run() { return new Worker("./job.js"); }' },
    { title: "the module namespace", suffix: 'import * as threads from "worker_threads";\nnew threads.Worker("./job.js");' },
  ])("rejects a Node worker constructed in the root under $title", ({ suffix }) => {
    assert.deepEqual(seededStartupViolations(planted(suffix)), [`${SEEDED_ROOT}: ${NODE_WORKER}`]);
  });

  it("allows importing the Node worker constructor without constructing one", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted(
      'import { Worker as Thread } from "node:worker_threads";\nimport { plantedThread } from "./planted-owner.js";\nexport const kept = [Thread, plantedThread];',
      { [owner]: 'import { Worker } from "node:worker_threads";\nexport function plantedThread() { return new Worker("./job.js"); }' },
    )), []);
  });

  it("allows importing a module that only defines a constructor call", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(seededStartupViolations(planted(
      'import { open } from "./planted-owner.js";\nexport const reader = open;',
      { [owner]: "export function open() { return createCredentialStore({}); }" },
    )), []);
  });

  it.each([
    { title: "keeps a module-private function from activating another module's member of the same name",
      suffix: 'import { boot } from "./planted-owner.js";\nimport "./planted-loader.js";\nboot();', expected: [], modules: {
        [at("planted-owner")]: "function request(input: unknown) { return input; }\nexport function boot() { return request(1); }",
        [at("planted-loader")]: 'import "./planted-backup.js";', [at("planted-backup")]: workerMember("Backup", "request") } },
    { title: "keeps a member call from activating a same-named member of a module the caller does not import",
      suffix: 'import { boot } from "./planted-owner.js";\nimport "./planted-loader.js";\nboot({ run() {} });', expected: [], modules: {
        [at("planted-owner")]: 'import { AsyncLocalStorage } from "node:async_hooks";\nconst operationProof = new AsyncLocalStorage<number>();\n'
          + "export function boot(statement: { run(): void }) { statement.run(); return operationProof.run(1, () => 0); }",
        [at("planted-loader")]: 'import "./planted-upgrade.js";', [at("planted-upgrade")]: workerMember("StoppedUpgrade", "run") } },
    { title: "does not follow a method reached only through injection from a module the caller does not import",
      suffix: 'import { Service } from "./planted-service.js";\nimport { boot } from "./planted-owner.js";\nboot(new Service());', expected: [], modules: {
        [at("planted-owner")]: "export function boot(service: { spawn(): unknown }) { return service.spawn(); }",
        [at("planted-service")]: workerMember("Service", "spawn") } },
    { title: "rejects a constructor imported from a repository module under an alias",
      suffix: 'import { createWorkerPool as startPool } from "./planted-pool.js";\nstartPool();', expected: [`${SEEDED_ROOT}: createWorkerPool`],
      modules: { [at("planted-pool")]: "export function createWorkerPool() { return 1; }" } },
    { title: "rejects a constructing function stored in a local object inside a reached function",
      suffix: 'import { boot } from "./planted-owner.js";\nboot();', expected: [`${at("planted-owner")}: createCredentialStore`], modules: {
        [at("planted-owner")]: "export function boot() { const deps = { create: make }; return run(deps); }\n"
          + "function make() { return createCredentialStore({}); }\nfunction run(deps: unknown) { return deps; }" } },
    { title: "keeps a local alias in another function from silencing a call to a same-named constructing import",
      suffix: 'import { make } from "./planted-owner.js";\nfunction unrelated(other: () => void) { const make = other; return make; }\nmake();',
      expected: [`${at("planted-owner")}: createCredentialStore`], modules: { [at("planted-owner")]: "export function make() { return createCredentialStore({}); }" } },
    { title: "rejects a constructing export invoked through an awaited import",
      suffix: 'const { boot } = await import("./planted-owner.js");\nboot();', expected: [`${at("planted-owner")}: createCredentialStore`],
      modules: { [at("planted-owner")]: "export function boot() { return createCredentialStore({}); }" } },
    { title: "allows an awaited import whose constructing export is never invoked",
      suffix: 'const { boot } = await import("./planted-owner.js");\nexport const kept = boot;', expected: [],
      modules: { [at("planted-owner")]: "export function boot() { return createCredentialStore({}); }" } },
    { title: "rejects a constructing function invoked through a renamed re-export",
      suffix: 'import { build } from "./planted-barrel.js";\nbuild();', expected: [`${at("planted-owner")}: createCredentialStore`], modules: {
        [at("planted-barrel")]: 'export { make as build } from "./planted-owner.js";', [at("planted-owner")]: "export function make() { return createCredentialStore({}); }" } },
    { title: "allows importing a renamed re-export without invoking it",
      suffix: 'import { build } from "./planted-barrel.js";\nexport const kept = build;', expected: [], modules: {
        [at("planted-barrel")]: 'export { make as build } from "./planted-owner.js";', [at("planted-owner")]: "export function make() { return createCredentialStore({}); }" } },
    { title: "rejects a constructor invoked through a renamed re-export",
      suffix: 'import { startPool } from "./planted-barrel.js";\nstartPool();', expected: [`${SEEDED_ROOT}: createWorkerPool`], modules: {
        [at("planted-barrel")]: 'export { createWorkerPool as startPool } from "./planted-pool.js";', [at("planted-pool")]: "export function createWorkerPool() { return 1; }" } },
    { title: "allows importing a renamed re-export of a constructor without invoking it",
      suffix: 'import { startPool } from "./planted-barrel.js";\nexport const kept = startPool;', expected: [], modules: {
        [at("planted-barrel")]: 'export { createWorkerPool as startPool } from "./planted-pool.js";', [at("planted-pool")]: "export function createWorkerPool() { return 1; }" } },
    { title: "allows a constructing property function in a returned object when nothing invokes the property",
      suffix: 'import { build } from "./planted-owner.js";\nexport const kept = build();', expected: [],
      modules: { [at("planted-owner")]: "export function build() { const facet = { open: () => createCredentialStore({}) }; return facet; }" } },
    { title: "rejects a constructing property function in a returned object invoked through a member call",
      suffix: 'import { build } from "./planted-owner.js";\nbuild().open();', expected: [`${at("planted-owner")}: createCredentialStore`],
      modules: { [at("planted-owner")]: "export function build() { const facet = { open: () => createCredentialStore({}) }; return facet; }" } },
    { title: "rejects a constructing property function passed inline to an imported runner",
      suffix: 'import { boot } from "./planted-owner.js";\nboot();', expected: [`${at("planted-owner")}: createCredentialStore`], modules: {
        [at("planted-owner")]: 'import { run } from "./planted-runner.js";\nexport function boot() { return run({ open: () => createCredentialStore({}) }); }',
        [at("planted-runner")]: "export function run(deps: { open(): unknown }) { return deps.open(); }" } },
    { title: "rejects a constructing property function invoked by a runner independent of its builder",
      suffix: 'import { build } from "./planted-owner.js";\nimport { run } from "./planted-runner.js";\nrun(build());',
      expected: [`${at("planted-owner")}: createCredentialStore`], modules: {
        [at("planted-owner")]: "export function build() { return { open: () => createCredentialStore({}) }; }\n"
          + "export function idle() { return { open: () => createWorkerPool({}) }; }",
        [at("planted-runner")]: "export function run(deps: { open(): unknown }) { return deps.open(); }" } },
  ])("$title", ({ suffix, modules, expected }) => { assert.deepEqual(seededStartupViolations(planted(suffix, modules)), expected); });

  it("keeps the seeded launch readers out of every other source module", () => {
    const sources = gitVisibleFiles(["src"]).filter(path => /\.tsx?$/u.test(path));
    for (const [reader, owners] of Object.entries(LAUNCH_READERS)) {
      const users = sources.filter(path => repositorySource(path)?.includes(reader) === true);
      assert.deepEqual(users.sort(), owners, `${reader} is read only by the seeded's own modules`);
    }
  });
});
