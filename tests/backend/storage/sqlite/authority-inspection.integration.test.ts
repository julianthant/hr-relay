import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { upgradeProfileAtStartup } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { hostFacts, rawEight, readyBoundEight } from "../../../support/helpers/storage/ready-bound-upgrade.js";

it("scans and refuses a tampered run while inspecting its predecessor for startup upgrade", async () => {
  const profile = await readyBoundEight("queued", 25);
  try {
    {
      using raw = new DatabaseSync(profile.path);
      expect(raw.prepare("UPDATE runs SET trace_id=?").run(randomUUID()).changes).toBe(1);
    }
    const before = rawEight(profile.path, 25);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      await expect(upgradeProfileAtStartup(profileBrowserClosure, profile.machine, profile.claim, hostFacts, systemClock))
        .rejects.toThrow(/run row trace_id does not match its whole-record JSON/u);
      expect(prepare.mock.calls.map(([sql]) => sql)).toContain("SELECT * FROM runs ORDER BY id");
    } finally { prepare.mockRestore(); }
    using guard = new DatabaseSync(profile.path, { readOnly: true });
    expect(guard.prepare("PRAGMA user_version").get()?.user_version).toBe(25);
    expect(rawEight(profile.path, 25)).toEqual(before);
  } finally { await profile.close(); }
});
