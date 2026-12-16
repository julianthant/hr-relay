import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { currentApplicationDataHostFacts, installedApplicationDataWorkspace, SEEDED_FOLDER_MARKERS } from "../../../src/backend/app/config/launch-workspace.js";
import { refusedStderr } from "./node-child.js";

const scenariosPath = join(import.meta.dirname, "../../../scripts/seeds/scenarios.ts");

async function inFreshDirectory(body: (directory: string) => Promise<void>) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-scenario-refusal-")));
  try { await body(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

it.each([undefined, "production"])("the scenario seeder refuses runtime profile %s", async profile => {
  await inFreshDirectory(async directory => {
    expect(await refusedStderr([scenariosPath, "empty", directory], profile)).toContain("Error: seed-requires-development-process");
    expect(readdirSync(directory)).toEqual([]);
  });
});

it("the scenario seeder refuses a non-empty store and leaves it untouched", async () => {
  await inFreshDirectory(async directory => {
    writeFileSync(join(directory, "existing.txt"), "keep");
    expect(await refusedStderr([scenariosPath, "empty", directory], "development")).toContain("seeded-store-holds-unmarked-content");
    expect(readdirSync(directory)).toEqual(["existing.txt"]);
  });
});

it("the scenario seeder refuses a marked store that already holds files", async () => {
  await inFreshDirectory(async directory => {
    writeFileSync(join(directory, SEEDED_FOLDER_MARKERS.store), "");
    writeFileSync(join(directory, "existing.txt"), "keep");
    expect(await refusedStderr([scenariosPath, "empty", directory], "development")).toContain("Error: seed-store-not-empty");
    expect(readdirSync(directory).sort()).toEqual([SEEDED_FOLDER_MARKERS.store, "existing.txt"]);
  });
});

it("the scenario seeder refuses the installed profile workspace", async () => {
  const installed = installedApplicationDataWorkspace(currentApplicationDataHostFacts(), "production");
  expect(await refusedStderr([scenariosPath, "empty", installed], "development")).toContain("seeded-store-must-be-a-canonical-temporary-directory");
});

it.each([["unknown scenario", ["nope", "/tmp/x"]], ["missing directory", ["empty"]], ["extra argument", ["empty", "/tmp/x", "more"]]])(
  "the scenario command refuses %s", async (_title, args) => {
    expect(await refusedStderr([scenariosPath, ...args], "development")).toContain(
      `Error: seed-arguments: ${JSON.stringify(args[0])} requires a registered scenario (empty, everyday, needs-you, signed-out)`,
    );
  });
