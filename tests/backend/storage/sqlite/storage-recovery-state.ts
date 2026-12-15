import assert from "node:assert/strict";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import type { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

export const CLOCK = manualClock(new Date(NOW));
export const profiles = new Map<string, Awaited<ReturnType<typeof createBoundProfileFixture>>>();
export const timelineFixturePaths = new Map<string, string>();
export const timelineFixtureOwners = new Map<string, AuthorityDatabase>();

export function fixtureFor(path: string) {
  const entry = [...profiles.entries()].find(([root]) => path === root || path.startsWith(root + "/"));
  if (entry === undefined) throw new Error("recovery fixture profile owner missing");
  return entry[1];
}

export function ownedAuthorityPath(database: AuthorityDatabase): string {
  const path = [...timelineFixtureOwners].find(([, owner]) => owner === database)?.[0];
  assert.ok(path, "terminal fixture requires its owned authority path");
  const authorityPath = timelineFixturePaths.get(path);
  assert.ok(authorityPath);
  return authorityPath;
}
