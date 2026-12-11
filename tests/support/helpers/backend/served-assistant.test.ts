import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { it } from "vitest";
import { runCloseInterleavings } from "../interleaving-harness.js";
import { startServedAssistant, withServedAssistant, type ServedAssistantFixture } from "./served-assistant.js";

it("finishes the served assistant fixture during each setup, readiness and release await", async () => {
  const originalFetch = globalThis.fetch;
  await runCloseInterleavings(hold => {
    let fixture: ServedAssistantFixture | undefined;
    let finish: (() => Promise<void>) | undefined;
    let heldAtFinish: string[] = [];
    return {
      open() {
        finish = startServedAssistant({ hold, body: async opened => { fixture = opened; } });
        return finish();
      },
      async close() {
        assert.ok(finish);
        await finish();
        assert.ok(fixture, "fixture body must settle before finish");
        if (existsSync(fixture.profile.workspace)) heldAtFinish.push("profile workspace");
        if (globalThis.fetch !== originalFetch) heldAtFinish.push("fetch probe");
      },
      stillHeld: () => heldAtFinish,
      dispose: () => finish?.(),
    };
  });
  await withServedAssistant(async () => {});
}, 75_000);
