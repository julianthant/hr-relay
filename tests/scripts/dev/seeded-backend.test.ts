import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { seededBackendArguments, seededChildEnvironment } from "../../../scripts/dev/seeded-backend.js";

let storeDirectory: string;
beforeEach(() => { storeDirectory = mkdtempSync(join(realpathSync(tmpdir()), "relay-interactive-")); });
afterEach(() => { rmSync(storeDirectory, { recursive: true, force: true }); });

const launch = () => ({ storeDirectory, backendPort: 41001, lockPort: 41002, frontendPort: 41003 });

it("gives the interactive backend its own home, no display probe and the isolation guard", () => {
  const environment = seededChildEnvironment({ seeded: launch(), interactive: true });
  expect(environment).toMatchObject({ HOME: `${storeDirectory}.home`, HRAUTO_HOST_PRIMARY_DISPLAY: "none" });
  expect(JSON.parse(environment?.RELAY_SEEDED_LAUNCH ?? "null")).toEqual(launch());
  const args = seededBackendArguments(true);
  expect(args.slice(0, 2)).toEqual(["--conditions=development", "--import"]);
  expect(args[2]).toMatch(/\/scripts\/seeds\/interactive-preload\.ts$/u);
  expect(args[3]).toMatch(/interactive-dashboard\.ts$/u);
});

it("leaves the read-only seeded backend's home and entry alone", () => {
  expect(seededChildEnvironment({ seeded: launch() })?.HOME).not.toBe(`${storeDirectory}.home`);
  const args = seededBackendArguments(undefined);
  expect(args.at(-1)).toMatch(/seeded-dashboard\.ts$/u);
  expect(args.join(" ")).not.toContain("interactive");
});
