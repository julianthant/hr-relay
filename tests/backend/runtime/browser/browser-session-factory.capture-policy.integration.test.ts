import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { describe, it } from "vitest";
import { createBrowserSessionFactoryFixtures } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { fixtureDuoCeremonyGate } from "../../../support/helpers/duo-ceremony-fixtures.js";
import type { AuthenticatedApplicationVerifier } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { FingerprintSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

const CLOCK = manualClock(new Date("2026-12-06T09:00:00.000Z"));
const WORKER_ID = WorkerIdSchema.parse("person-lookup-worker-1");
const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const { fakeLauncher, verifierFor, recordingBindings, withTempRuntime, factoryFor } =
  createBrowserSessionFactoryFixtures(CLOCK, SESSION_ID, { schedule: () => ({ cancel: () => undefined }) });

type FinalProof = "authenticated" | "unauthenticated" | "throws";

async function captureWith(finalProof: FinalProof) {
  let result: Readonly<{ screenshot: unknown; proofs: number; imageReads: number; observerStops: number; width: number; height: number }> | undefined;
  await withTempRuntime(async ({ config }) => {
    const launcher = fakeLauncher();
    const main = launcher.page.mainFrame();
    const evaluate = main.evaluate;
    let observerStops = 0, imageReads = 0, proofs = 0;
    main.evaluate = async (callback, arg) => {
      if (arg === undefined && callback.toString().includes("__relaySsnWatch?.stop()")) observerStops += 1;
      return evaluate(callback, arg);
    };
    const takeImage = launcher.page.screenshot;
    launcher.page.screenshot = options => { imageReads += 1; return takeImage(options); };
    const authenticated = verifierFor().verify, refused = verifierFor({ authenticated: false }).verify;
    const verify: AuthenticatedApplicationVerifier = async context => {
      proofs += 1;
      if (proofs === 1 || finalProof === "authenticated") return authenticated(context);
      if (finalProof === "throws") throw new Error("fixture final proof failure");
      return refused(context);
    };
    const resource = await factoryFor(config, launcher, recordingBindings({ verify })).open({
      workerId: WORKER_ID, workflowId: WorkflowIdSchema.parse("person-lookup"), system: "ucpath", instance: "prod",
      configFingerprint: FingerprintSchema.parse("ab".repeat(32)), acceptDownloads: false, exclusive: false,
      signal: new AbortController().signal, duoCeremony: await fixtureDuoCeremonyGate("ucpath", WORKER_ID, CLOCK),
    });
    try {
      await resource.authentication.authenticate("ucpath", {});
      const screenshot = await resource.screenshot?.();
      result = { screenshot, proofs, imageReads, observerStops, width: config.display.screenWidth + 24, height: config.display.screenHeight };
    } finally { await resource.close({ reason: "worker-stop" }); }
  });
  assert.ok(result);
  return result;
}

const identity = { pageVersion: 1, sessionId: SESSION_ID, observedAt: CLOCK.now().toISOString() };

describe("worker screenshot capture policy", () => {
  it("returns verified bytes only after a sign-in proof before and after the image read", async () => {
    const { screenshot, proofs, imageReads, observerStops, width, height } = await captureWith("authenticated");
    assert.ok(typeof screenshot === "object" && screenshot !== null && "state" in screenshot && screenshot.state === "available");
    assert.ok("bytes" in screenshot && screenshot.bytes instanceof Uint8Array);
    assert.deepEqual(Buffer.from(screenshot.bytes), PNG.sync.write(new PNG({ width, height })));
    assert.deepEqual({ proofs, observerStops, read: imageReads > 0 }, { proofs: 2, observerStops: 1, read: true });
  });

  it.each([
    { finalProof: "unauthenticated", expected: { state: "unavailable", reason: "page-changed", ...identity } },
    { finalProof: "throws", expected: { state: "unavailable", reason: "verification-failed", detail: "final-sign-in-check-error", ...identity } },
  ] as const)("withholds the read image and stops the observer when the final sign-in proof is $finalProof", async ({ finalProof, expected }) => {
    const { screenshot, proofs, imageReads, observerStops } = await captureWith(finalProof);
    assert.deepEqual(screenshot, expected);
    assert.deepEqual({ proofs, observerStops, read: imageReads > 0 }, { proofs: 2, observerStops: 1, read: true });
  });
});
