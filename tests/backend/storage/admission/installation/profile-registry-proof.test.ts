import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";

type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;

function countProfileOpens(fixture: Fixture): { count: () => number } {
  const profiles = join(fixture.machine.stateRoot, "machine", "profiles.json");
  const open = fs.openSync;
  let opened = 0;
  vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (typeof target === "string" && target === profiles) opened += 1;
    return open(target, flags, mode);
  });
  syncBuiltinESMExports();
  return { count: () => opened };
}

afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });

const authorityIdentity = [
  ["database", ""],
  ["wal", "-wal"],
  ["shm", "-shm"],
] as const;

it.each(authorityIdentity)("proves profiles.json again after the authority %s identity changes and reuses it while that identity is unchanged", async (_name, suffix) => {
  const fixture = await createBoundProfileFixture();
  const target = `${fixture.path}${suffix}`;
  const created = !fs.existsSync(target);
  try {
    const proved = fixture.machine.readProfileRegistry();
    const opens = countProfileOpens(fixture);
    const reused = fixture.machine.readProfileRegistry();
    assert.equal(opens.count(), 0);
    assert.equal(reused, proved);
    if (created) fs.writeFileSync(target, "", { flag: "wx", mode: 0o600 });
    else fs.utimesSync(target, new Date("2019-01-01T00:00:00.000Z"), new Date("2019-01-01T00:00:00.000Z"));
    const current = fixture.machine.readProfileRegistry();
    assert.ok(opens.count() > 0);
    assert.notEqual(current, proved);
    assert.deepEqual(current, proved);
    const afterProof = opens.count();
    const settled = fixture.machine.readProfileRegistry();
    assert.equal(opens.count(), afterProof);
    assert.equal(settled, current);
  } finally {
    if (created) fs.rmSync(target, { force: true });
    await fixture.close();
  }
});

it("reads profiles.json when custody is first sampled and reuses that proof while the sample stays unchanged", async () => {
  const fixture = await createBoundProfileFixture();
  try {
    fixture.machine.readProfileRegistry();
    const opens = countProfileOpens(fixture);
    const first = fixture.admission.checks.observeDashboardReadCustody(fixture.path);
    assert.ok(first);
    const proved = fixture.machine.readProfileRegistry();
    assert.ok(opens.count() > 0);
    assert.equal(proved.activeProfileId, fixture.admission.profileBinding.profileId);
    const settled = opens.count();
    const again = fixture.admission.checks.observeDashboardReadCustody(fixture.path);
    assert.ok(again);
    const reused = fixture.machine.readProfileRegistry();
    assert.equal(opens.count(), settled);
    assert.equal(reused, proved);
    assert.equal(again(), true);
  } finally { await fixture.close(); }
});
