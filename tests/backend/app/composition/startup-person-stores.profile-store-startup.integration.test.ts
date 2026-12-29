import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { testProcessImport } from "../../../support/compiled-process.js";
import { credentialKeychainTestEnvironment } from "../../../support/helpers/credential-keychain-fake.js";
import { scaledMs } from "../../../support/time-scale.js";

function probe(workspace: string, ...args: string[]) {
  return execFileSync(process.execPath, [
    "--import", testProcessImport(), join(import.meta.dirname, "profile-store-startup.ts"), ...args, workspace,
  ], {
    encoding: "utf8",
    env: credentialKeychainTestEnvironment({ ...process.env, RELAY_RUNTIME_PROFILE: "development" }),
    timeout: scaledMs(60_000),
  });
}

function assertStopped(workspace: string) {
  const tracker = join(workspace, ".tracker");
  assert.equal(existsSync(join(tracker, "control", ".installation-mutation.lock")), false);
  assert.equal(existsSync(join(tracker, "data", "shutdown-backup.pending.json")), false);
  assert.equal(existsSync(join(tracker, "control", "shutdown-backup.pending.json")), false);
}

function assertRetainedProfile(root: string) {
  const database = new DatabaseSync(join(root, "state.db"), { readOnly: true });
  try {
    assert.equal(database.prepare("SELECT count(*) AS n FROM runs WHERE outcome='cancelled'").get()?.n, 191);
    assert.equal(database.prepare("SELECT count(*) AS n FROM workbook_library").get()?.n, 5);
  } finally { database.close(); }
  assert.ok(statSync(join(root, "browsers", "commands", "sharepoint")).isDirectory());
  const backups = readdirSync(join(root, "backups", "authority"));
  const copies = backups.filter(name => name.endsWith(".shutdown.sqlite"));
  assert.equal(copies.length, 3);
  for (const copy of copies) assert.ok(backups.includes(copy + ".manifest.json"));
  return copies.sort();
}

it("seeds a private startup profile and retains it through shell boot and resume", () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "profile-startup-")));
  try {
    const seeded = probe(workspace, "--seed");
    assert.match(seeded, /Seeded current-schema authority with 191 runs, 4,831 lifecycle commands, 56,695 timeline and diagnostic events, five workbooks, one retained browser root and three verified backups\./u);
    const data = join(workspace, ".tracker", "data");
    const profiles = join(data, "profiles");
    const ids = readdirSync(profiles);
    assert.equal(ids.length, 1);
    const root = join(profiles, ...ids);
    const seededCopies = assertRetainedProfile(root);
    {
      using dashboard = new DatabaseSync(join(root, "dashboard.db"), { readOnly: true });
      assert.equal(dashboard.prepare("SELECT count(*) AS n FROM debug_events WHERE json_extract(payload_json, '$.payload.event.reason') = 'synthetic-startup-profile'").get()?.n, 52_042);
    }
    assert.ok(readdirSync(join(workspace, ".tracker", "fixture-keychain")).length > 0);

    const receipt = join(root, ".startup-inspection.json");
    rmSync(receipt);
    const boot = probe(workspace, "--boot-only");
    assert.match(boot, /recovery authority open/u);
    assert.match(boot, /launch to shell ready/u);
    assertStopped(workspace);
    const bootCopies = assertRetainedProfile(root);
    assert.equal(bootCopies.filter(copy => !seededCopies.includes(copy)).length, 1);
    rmSync(receipt);
    const resumed = probe(workspace);
    assert.match(resumed, /recovery authority open/u);
    assert.match(resumed, /launch to shell ready/u);
    for (const phase of ["timeline-fold", "timeline-observer", "notification-observer"]) {
      assert.match(resumed, new RegExp(phase + ".*(completed|superseded)", "u"));
    }
    assert.equal(assertRetainedProfile(root).filter(copy => !bootCopies.includes(copy)).length, 1);
    assertStopped(workspace);
  } finally {
    rmSync(workspace, { recursive: true });
  }
  assert.equal(existsSync(workspace), false);
}, scaledMs(180_000));
