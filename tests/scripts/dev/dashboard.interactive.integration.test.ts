import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { runDevDashboard } from "../../../scripts/dev/dashboard.js";
import { rehearsalEnvironment, rehearsalFolder, seedRehearsal } from "./interactive-rehearsal.js";

it("serves an interactive rehearsal that names itself, refuses outside work and closes cleanly", async () => {
  const temporary = rehearsalFolder();
  try {
    const { launch, origin } = await seedRehearsal(temporary);
    const signals = new EventEmitter(), errors: string[] = [];
    const done = runDevDashboard({ seeded: launch, interactive: true, signals,
      writeError: error => { errors.push(error); } });
    try {
      const environment = await Promise.race([
        done.then(code => { throw new Error(`interactive exited ${String(code)}: ${errors.join("")}`); }),
        vi.waitFor(() => rehearsalEnvironment(origin), { timeout: 18_000 }),
      ]);
      expect(environment).toEqual({ kind: "installed", profile: "development", scenario: "everyday", interactive: true });
      const state = await (await fetch(`${origin}/api/v1/profile/state`)).json() as unknown;
      expect(state).toMatchObject({ state: "active" });
      for (const path of ["/api/v1/settings/path-picker", "/api/v1/settings/chatgpt-account/sign-in", "/api/v1/profile/delete-account"]) {
        const reply = await fetch(origin + path, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
        assert.equal(reply.status, 403);
        expect(await reply.json()).toMatchObject({ code: "SAMPLE_RUN_REFUSED" });
      }
    } finally { signals.emit("SIGTERM"); }
    assert.equal(await done, 0, errors.join(""));
    assert.equal(existsSync(`${launch.storeDirectory}.seeded-running`), false);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 60_000);
