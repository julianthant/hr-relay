import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { refusedStderr } from "../../support/helpers/node-child.js";

const scenariosPath = join(import.meta.dirname, "../../../scripts/seeds/scenarios.ts");

async function inFreshDirectory(body: (directory: string) => Promise<void>) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-scenario-refusal-")));
  try { await body(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

it.each([undefined, "production"])("the scenario seeder refuses runtime profile %s", async profile => {
  await inFreshDirectory(async directory => {
    expect(await refusedStderr([scenariosPath, "empty", directory], profile)).toContain("preview-seed-requires-development-process");
    expect(readdirSync(directory)).toEqual([]);
  });
});

it("the scenario seeder refuses a non-empty store and leaves it untouched", async () => {
  await inFreshDirectory(async directory => {
    writeFileSync(join(directory, "existing.txt"), "keep");
    expect(await refusedStderr([scenariosPath, "empty", directory], "development")).toContain("preview-store-holds-unmarked-content");
    expect(readdirSync(directory)).toEqual(["existing.txt"]);
  });
});

it.each([["unknown scenario", ["nope", "/tmp/x"]], ["missing directory", ["empty"]], ["extra argument", ["empty", "/tmp/x", "more"]]])(
  "the scenario command refuses %s", async (_title, args) => {
    expect(await refusedStderr([scenariosPath, ...args], "development")).toContain("preview-seed-arguments");
  });
