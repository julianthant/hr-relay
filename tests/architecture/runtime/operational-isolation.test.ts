import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { branchProfilePorts, runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";
import isolationJson from "../../../config/runtime-isolation.json" with { type: "json" };
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import {
  auditOperationalIsolation,
  DISTINCT_RESOURCE_KEYS,
  type OperationalIsolationContract,
} from "./helpers/operational-isolation-audit.js";



const isolation = isolationJson as unknown as OperationalIsolationContract;

function scriptsOf(root: string): Record<string, string> {
  return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  }).scripts;
}

function write(root: string, path: string, content: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function seedValidRuntime(root: string): void {
  const side = isolation.rebuild;
  const config = side.runtimeConfig;
  assert.ok(config);
  write(root, "src/models/config/define-runtime-isolation.ts",
    "export function defineRuntimeIsolation<T>(value: T): T { return value; }\n");
  write(root, "src/models/config/secrets.ts", 'export function readRuntimeProfile() { return "production"; }');
  write(root, "src/backend/app/config/launch-workspace.ts", "export const runtimeBranch = undefined;");
  write(root, config.module, [
    'import { runtimeBranch } from "./launch-workspace.js";',
    'import { readRuntimeProfile } from "../../../models/config/secrets.js";',
    "export const runtimeProfile = readRuntimeProfile();",
    `import { ${config.factory} } from "../../../models/config/define-runtime-isolation.js";`,
    `export const ${config.exportName} = ${config.factory}({`,
    `  stateRoot: ${JSON.stringify(side.stateRoot)},`,
    ...(side.archiveDatabaseFile === undefined ? [] : [`  archiveDatabaseFile: ${JSON.stringify(side.archiveDatabaseFile)},`]),
    `  artifactRoot: ${JSON.stringify(side.artifactRoot)},`,
    `  backendPort: ${String(side.backendPort)},`,
    ...(side.lockPort === undefined ? [] : [`  lockPort: ${String(side.lockPort)},`]),
    `  frontendPort: ${String(side.frontendPort)},`,
    `  processLockRoot: ${JSON.stringify(side.processLockRoot)},`,
    `  browserProfileRoot: ${JSON.stringify(side.browserProfileRoot)},`,
    `  browserSessionNamespace: ${JSON.stringify(side.browserSessionNamespace)},`,
    "}, runtimeProfile, runtimeBranch);",
    "",
  ].join("\n"));
  write(root, "src/backend/app/composition/runtime-composition.ts",
    "export function startRebuildRuntime(_input: { isolation: unknown }): void {}\n");
  write(root, "src/cli.ts", [
    `import { ${config.exportName} } from "./backend/app/config/runtime-isolation.js";`,
    'import { startRebuildRuntime } from "./backend/app/composition/runtime-composition.js";',
    `export function runCli(): void { startRebuildRuntime({ isolation: ${config.exportName} }); }`,
    "",
  ].join("\n"));
  writeFileSync(join(root, "package.json"), `${JSON.stringify({ scripts: side.commands }, null, 2)}\n`);
}

function withFixture(callback: (root: string) => void): void {
  const root = join(tmpdir(), `hrauto-operational-isolation-${String(process.pid)}`);
  rmSync(root, { recursive: true, force: true });
  try {
    seedValidRuntime(root);
    callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function fixtureViolations(root: string): string[] {
  return auditOperationalIsolation(root, isolation, scriptsOf(root), isolation.legacy.commands)
    .map(({ detail }) => detail);
}

describe("operational isolation", () => {
  it("pins two runtimes that share no resource on this machine", () => {
    assert.equal(isolation.schemaVersion, 4);
    assert.deepEqual(branchProfilePorts, isolationJson.branchProfiles);
    assert.deepEqual(runtimeProfiles, isolationJson.profiles);
    const ports = Object.values(runtimeProfiles).flatMap(profile => [profile.backendPort, profile.frontendPort, profile.lockPort, profile.launcherLockPort]);
    assert.equal(new Set([...ports, isolation.legacy.backendPort, isolation.legacy.frontendPort]).size, ports.length + 2);
    for (const key of DISTINCT_RESOURCE_KEYS) {
      assert.notEqual(isolation.legacy[key], isolation.rebuild[key], `${key} must differ`);
    }
    assert.notEqual(isolation.legacy.backendPort, isolation.rebuild.backendPort);
    assert.notEqual(isolation.legacy.frontendPort, isolation.rebuild.frontendPort);


    assert.deepEqual(Object.keys(isolation.rebuild.commands), ["dashboard", "dashboard:prod", "cli"]);
  });

  it("audits the rebuild checkout against the configured isolated launch scripts", () => {
    assert.deepEqual(
      auditOperationalIsolation(
        REPO_ROOT,
        isolation,
        scriptsOf(REPO_ROOT),
        isolation.legacy.commands,
      ),
      [],
    );
  });



  function assertThirdArgumentRefused(replacement: string): void {
    withFixture(root => {
      const config = isolation.rebuild.runtimeConfig;
      assert.ok(config);
      write(root, config.module, readFileSync(join(root, config.module), "utf8")
        .replace(", runtimeBranch);", replacement + ");"));
      assert.match(fixtureViolations(root).join("\n"), /exact isolated values/u);
    });
  }

  it("refuses a runtime config call without the validated branch argument", () => {
    assertThirdArgumentRefused("");
  });

  it.each([", undefined", ", rawBinding"])("refuses an unvalidated third argument %s", replacement => {
    assertThirdArgumentRefused(replacement);
  });

  it("requires an exported direct-const factory call carrying the exact isolated values", () => {
    withFixture((root) => {
      assert.deepEqual(fixtureViolations(root), []);

      const config = isolation.rebuild.runtimeConfig;
      assert.ok(config);

      write(root, config.module, readFileSync(join(root, config.module), "utf8")
        .replace(JSON.stringify(isolation.rebuild.stateRoot), JSON.stringify(".tracker-drift")));
      assert.match(fixtureViolations(root).join("\n"), /exact isolated values/);
      seedValidRuntime(root);

      write(root, config.module, readFileSync(join(root, config.module), "utf8")
        .replace("runtimeProfile = readRuntimeProfile()", 'runtimeProfile = "production"'));
      assert.match(fixtureViolations(root).join("\n"), /exact isolated values/);
      seedValidRuntime(root);

      write(root, config.module, [
        `function ${config.factory}<T>(value: T): T { return value; }`,
        readFileSync(join(root, config.module), "utf8"),
      ].join("\n"));
      assert.match(fixtureViolations(root).join("\n"), /exact isolated values/);
      seedValidRuntime(root);

      write(root, config.module, readFileSync(join(root, config.module), "utf8")
        .replace(`export const ${config.exportName}`, `const ${config.exportName}`));
      assert.match(fixtureViolations(root).join("\n"), /exact isolated values/);
    });
  });

  it("requires the declared exported runner to call the binding", () => {
    withFixture((root) => {
      const config = isolation.rebuild.runtimeConfig;
      assert.ok(config);

      write(root, "src/cli.ts", [
        `import { ${config.exportName} } from "./backend/app/config/runtime-isolation.js";`,
        'import { startRebuildRuntime } from "./backend/app/composition/runtime-composition.js";',
        `export const unused = [${config.exportName}, startRebuildRuntime];`,
        "",
      ].join("\n"));
      assert.match(fixtureViolations(root).join("\n"), /must export runCli with one direct factory call/);
      seedValidRuntime(root);

      write(root, "src/cli.ts", [
        `import { ${config.exportName} } from "./backend/app/config/runtime-isolation.js";`,
        'import { startRebuildRuntime } from "./backend/app/composition/runtime-composition.js";',
        `export function main(): void { startRebuildRuntime({ isolation: ${config.exportName} }); }`,
        "",
      ].join("\n"));
      assert.match(fixtureViolations(root).join("\n"), /must export runCli with one direct factory call/);
      seedValidRuntime(root);

      write(root, "src/cli.ts", [
        `import { ${config.exportName} } from "./backend/app/config/runtime-isolation.js";`,
        'import { startRebuildRuntime } from "./backend/app/composition/runtime-composition.js";',
        `export function runCli(): void { startRebuildRuntime({ notIsolation: ${config.exportName} }); }`,
        "",
      ].join("\n"));
      assert.match(fixtureViolations(root).join("\n"), /must export runCli with one direct factory call/);
    });
  });

  it("admits only the exact live RuntimeAdmission parameter alongside the zero-parameter fixture", () => {
    withFixture(root => {
      assert.deepEqual(fixtureViolations(root), []);
      const source = readFileSync(join(root, "src/cli.ts"), "utf8")
        .replace('export function runCli(): void {', 'export function runCli(admission: RuntimeAdmission): void { admission.assertLive();');
      const admitted = 'import type { RuntimeAdmission } from "./backend/storage/admission/admission.js";\n' + source;
      write(root, "src/backend/storage/admission/admission.ts", "export interface RuntimeAdmission { assertLive(): void; }\n");
      write(root, "src/cli.ts", admitted);
      assert.deepEqual(fixtureViolations(root), []);
      const lifetime = 'import type { RuntimeLifetime } from "./backend/app/bootstrap/secure-env-bootstrap.js";\n'
        + admitted.replace('admission: RuntimeAdmission', 'admission: RuntimeAdmission, acceptDashboardAdmission: (() => void) | undefined, lifetime: RuntimeLifetime');
      write(root, "src/cli.ts", lifetime);
      assert.deepEqual(fixtureViolations(root), []);
      for (const invalid of [
        lifetime.replace('lifetime: RuntimeLifetime', 'otherLifetime: RuntimeLifetime'),
        lifetime.replace('lifetime: RuntimeLifetime', 'lifetime?: RuntimeLifetime'),
        lifetime.replace('lifetime: RuntimeLifetime', 'lifetime: unknown'),
        lifetime.replace('./backend/app/bootstrap/secure-env-bootstrap.js', './wrong-bootstrap.js'),
        lifetime.replace('import type { RuntimeLifetime }', 'import type { Other as RuntimeLifetime }'),
        lifetime.replace('acceptDashboardAdmission:', 'otherAdmission:'),
        lifetime.replace('acceptDashboardAdmission:', 'acceptDashboardAdmission?:'),
        lifetime.replace('(() => void) | undefined', '((value: unknown) => void) | undefined'),
        lifetime.replace('(() => void) | undefined', '(() => unknown) | undefined'),
        lifetime.replace('(() => void) | undefined', '() => void'),
        lifetime.replace('lifetime: RuntimeLifetime', 'lifetime: RuntimeLifetime, extra?: unknown'),
        admitted.replace('admission: RuntimeAdmission', 'arbitrary: RuntimeAdmission'),
        admitted.replace('admission: RuntimeAdmission', 'admission: unknown'),
        admitted.replace('admission: RuntimeAdmission', 'admission: RuntimeAdmission, extra: unknown'),
        admitted.replace('./backend/storage/admission/admission.js', './wrong-admission.js'),
        admitted.replace('admission.assertLive();', ''),
        admitted.replace('admission.assertLive();', 'admission.assertLive("unchecked");'),
        admitted.replace('import type { RuntimeAdmission }', 'import type { Other as RuntimeAdmission }'),
      ]) {
        write(root, "src/cli.ts", invalid);
        assert.match(fixtureViolations(root).join("\n"), /must export runCli with one direct factory call/);
      }
    });
  });

  it("rejects a drifted or missing launch command on either side", () => {
    withFixture((root) => {
      const scripts = scriptsOf(root);
      const [first] = Object.keys(scripts);
      assert.ok(first);
      const drifted = { ...scripts, [first]: "tsx --env-file=.env src/cli.ts dashboard --capture-ngrok" };
      assert.match(
        auditOperationalIsolation(root, isolation, drifted, isolation.legacy.commands)
          .map(({ detail }) => detail).join("\n"),
        new RegExp(`${first} must equal`),
      );
      assert.match(
        auditOperationalIsolation(root, isolation, scripts, {})
          .map(({ detail }) => detail).join("\n"),
        /dashboard must equal/,
      );
    });
  });
});
