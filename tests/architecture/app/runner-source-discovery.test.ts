import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { auditSoleRunnerInvocation } from "../tooling/helpers/runner-invocation-audit.js";
import { packageDeclaredExternalProductionSources } from "../tooling/helpers/runner-source-discovery.js";

describe("secrets single source", () => {
  it("includes each package-declared Vite config outside src/scripts in runner admission enforcement", () => {
    const sources = [
      {
        path: "vite.dashboard.config.ts",
        content: 'void (await import("./src/cli.js")).runCli();',
      },
      { path: "src/cli.ts", content: "export function runCli(): void {}" },
      {
        path: "scripts/verify/test-target-document-number.ts",
        content: "export async function runTestTargetDocumentNumberSmoke(): Promise<number> { return 0; }",
      },
    ];
    assert.match(
      auditSoleRunnerInvocation(sources).join("\n"),
      /vite\.dashboard\.config\.ts:1: admitted runner is reachable outside src\/backend\/app\/bootstrap\/secure-env-bootstrap\.ts/u,
    );
  });

  it("scans the static local import and re-export closure of each external Vite config", () => {
    const files: Readonly<Record<string, string>> = {
      "vite.dashboard.config.ts": [
        'import { defineConfig } from "vite";',
        'import { config } from "./vite-support/config-helper.js";',
        "export default defineConfig(config);",
      ].join("\n"),
      "vite-support/config-helper.ts": [
        'export { config } from "./nested-config.js";',
      ].join("\n"),
      "vite-support/nested-config.ts": [
        'import { runCli } from "../src/cli.js";',
        "export const config = runCli();",
      ].join("\n"),
      "src/cli.ts": "export function runCli(): void {}",
    };
    const reads: string[] = [];
    const sources = packageDeclaredExternalProductionSources(
      { web: "vite --config vite.dashboard.config.ts" },
      (path) => {
        reads.push(path);
        const content = files[path];
        if (content === undefined) throw new Error("ENOENT");
        return content;
      },
    );

    assert.deepEqual(
      sources.map(({ path }) => path),
      [
        "vite.dashboard.config.ts",
        "vite-support/config-helper.ts",
        "vite-support/nested-config.ts",
        "src/cli.ts",
      ],
    );
    assert.equal(reads.includes("vite"), false, "package dependencies are intentionally outside the local closure");
    assert.match(
      auditSoleRunnerInvocation(sources).join("\n"),
      /vite-support\/nested-config\.ts:1: admitted runner is reachable outside src\/backend\/app\/bootstrap\/secure-env-bootstrap\.ts/u,
    );
  });

  it("reads helpers behind computed local imports in package-declared Vite configs", () => {
    const files: Readonly<Record<string, string>> = {
      "vite.dashboard.config.ts": [
        'const prefix = "./vite-support/";',
        'const specifier = prefix + "nested-config.js";',
        "export default (await import(specifier)).default;",
      ].join("\n"),
      "vite-support/nested-config.ts": "export default {};",
    };
    const reads: string[] = [];
    packageDeclaredExternalProductionSources(
      { web: "vite --config vite.dashboard.config.ts" },
      (path) => {
        reads.push(path);
        const content = files[path];
        if (content === undefined) throw new Error("ENOENT");
        return content;
      },
    );

    assert.deepEqual(reads, ["vite.dashboard.config.ts", "vite-support/nested-config.ts"]);
  });

  it("scans CommonJS and TypeScript import-equals requires from cts Vite configs", () => {
    const files: Readonly<Record<string, string>> = {
      "vite.dashboard.config.cts": [
        'import helper = require("./vite-support/config-helper.cjs");',
        "export = helper;",
      ].join("\n"),
      "vite-support/config-helper.cts": [
        'const nested = require("./nested-config.cjs");',
        "export = nested;",
      ].join("\n"),
      "vite-support/nested-config.cts": [
        'import { runCli } from "../src/cli.js";',
        "export const config = runCli();",
      ].join("\n"),
      "src/cli.ts": "export function runCli(): void {}",
    };
    const sources = packageDeclaredExternalProductionSources(
      { web: "vite --config vite.dashboard.config.cts" },
      (path) => {
        const content = files[path];
        if (content === undefined) throw new Error("ENOENT");
        return content;
      },
    );

    assert.deepEqual(
      sources.map(({ path }) => path),
      [
        "vite.dashboard.config.cts",
        "vite-support/config-helper.cts",
        "vite-support/nested-config.cts",
        "src/cli.ts",
      ],
    );
    assert.match(
      auditSoleRunnerInvocation(sources).join("\n"),
      /vite-support\/nested-config\.cts:1: admitted runner is reachable outside src\/backend\/app\/bootstrap\/secure-env-bootstrap\.ts/u,
    );
  });

  it("admits a path-invoked Vite binary as the package script executable", () => {
    const sources = packageDeclaredExternalProductionSources(
      { web: "./node_modules/.bin/vite --config vite.dashboard.config.ts" },
      (path) => {
        if (path === "vite.dashboard.config.ts") return "export default {};";
        throw new Error("ENOENT");
      },
    );

    assert.deepEqual(sources.map(({ path }) => path), ["vite.dashboard.config.ts"]);
  });

  it("refuses package scripts with unresolved executable config paths", () => {
    assert.throws(
      () => packageDeclaredExternalProductionSources(
        { web: "vite --config missing.dashboard.config.ts" },
        () => { throw new Error("ENOENT"); },
      ),
      /package-declared executable source missing\.dashboard\.config\.ts could not be read: ENOENT/u,
    );
    assert.throws(
      () => packageDeclaredExternalProductionSources(
        { web: "vite --config $VITE_CONFIG" },
        () => "",
      ),
      /cannot statically resolve/u,
    );
  });

  it("refuses unresolved, escaping, and unbounded local config closures", () => {
    assert.throws(
      () => packageDeclaredExternalProductionSources(
        { web: "vite --config vite.dashboard.config.ts" },
        (path) => {
          if (path === "vite.dashboard.config.ts") return 'import "./missing-helper.js";';
          throw new Error("ENOENT");
        },
      ),
      /vite\.dashboard\.config\.ts has unresolved local import "\.\/missing-helper\.js"/u,
    );
    assert.throws(
      () => packageDeclaredExternalProductionSources(
        { web: "vite --config vite.dashboard.config.ts" },
        (path) => path === "vite.dashboard.config.ts" ? 'export * from "../outside.ts";' : "",
      ),
      /imports outside the repository/u,
    );
    assert.throws(
      () => packageDeclaredExternalProductionSources(
        { web: "vite --config module-0.ts" },
        (path) => {
          const match = /^module-(\d+)\.ts$/u.exec(path);
          if (match === null) throw new Error("ENOENT");
          const index = Number(match[1]);
          return index < 256 ? `import "./module-${String(index + 1)}.js";` : "export {};";
        },
      ),
      /exceeds 256 files/u,
    );
  });

  it("refuses executable shell segments chained after an admitted Vite command", () => {
    for (const command of [
      "vite --config vite.dashboard.config.ts && tsx scripts/bypass.ts",
      "vite --config vite.dashboard.config.ts ; tsx scripts/bypass.ts",
      "vite --config vite.dashboard.config.ts | tsx scripts/bypass.ts",
    ]) {
      assert.throws(
        () => packageDeclaredExternalProductionSources(
          { web: command },
          () => "export default {};",
        ),
        /executable shell chain/u,
        command,
      );
    }
  });

  it("ignores type-only dependencies in the executable config closure", () => {
    const config = "vite.dashboard.config.ts";
    const content = [
      'import type { Config } from "./types-only-import.js";',
      'export type { Config } from "./types-only-export.js";',
      'export { type Config } from "./types-only-reexport.js";',
      'import type ConfigModule = require("./types-only-require.js");',
      "export default {};",
    ].join("\n");
    const sources = packageDeclaredExternalProductionSources(
      { web: `vite --config ${config}` },
      (path) => {
        assert.equal(path, config);
        return content;
      },
    );
    assert.deepEqual(sources, [{ path: config, content }]);
  });

  it("bounds the total config closure content length", () => {
    const config = "vite.dashboard.config.ts";
    const dependency = "config-helper.ts";
    const rootContent = 'import "./config-helper.js";';
    const exactLimit = 4 * 1024 * 1024;
    const scripts = { web: `vite --config ${config}` };
    const discover = (length: number) => packageDeclaredExternalProductionSources(
      scripts,
      (path) => {
        if (path === config) return rootContent;
        assert.equal(path, dependency);
        return " ".repeat(length);
      },
    );
    assert.deepEqual(discover(exactLimit - rootContent.length).map(({ path }) => path), [config, dependency]);
    assert.throws(
      () => discover(exactLimit - rootContent.length + 1),
      /exceeds 4194304 characters/u,
    );
  });
});
