import assert from "node:assert/strict";
import { join } from "node:path";
import { PNG } from "pngjs";
import { beforeEach, describe, it } from "vitest";
import { PlaywrightWorkerSessionFactory, type BrowserDeadlineScheduler } from "../../../../src/backend/runtime/browser/browser-session-factory.js";
import { FullPageCaptureRestoreError } from "../../../../src/backend/runtime/browser/full-page-capture.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createBrowserSessionFactoryFixtures, ucpathSessionFactoryInput } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { protectedSecretSource } from "../../../support/helpers/protected-secret-source.js";

const CLOCK = manualClock(new Date("2026-08-03T09:00:00.000Z"));
const SESSION_ID = "00000000-0000-4000-8000-000000000001";

const NEVER_SCHEDULER: BrowserDeadlineScheduler = {
  schedule: () => ({ cancel: () => undefined }),
};

const { fakePage, verifierFor, fakeLauncher, recordingBindings, withTempRuntime, factoryFor } =
  createBrowserSessionFactoryFixtures(CLOCK, SESSION_ID, NEVER_SCHEDULER);

let OPEN_INPUT: ReturnType<typeof ucpathSessionFactoryInput>;
beforeEach(() => {
  OPEN_INPUT = ucpathSessionFactoryInput(CLOCK);
});

describe("worker browser session factory", () => {
  it("captures only PNG bytes and their actual dimensions", async () => {
    await withTempRuntime(async ({ config }) => {
      const launcher = fakeLauncher();
      const mainFrame = launcher.page.mainFrame();
      const emptyLocator = mainFrame.locator("");
      const frames = [0, 1, 2].map(frameId => ({ ...mainFrame, locator: (selector: string) => ({ ...emptyLocator, selector, frameId }) }));
      launcher.page.frames = () => frames;
      let screenshotOptions: unknown;
      const originalScreenshot = launcher.page.screenshot;
      launcher.page.screenshot = async options => { screenshotOptions = options; return originalScreenshot(options); };
      const factory = factoryFor(config, launcher, recordingBindings());
      const resource = await factory.open(OPEN_INPUT);
      await resource.authentication.authenticate("ucpath", {});
      const screenshot = await resource.screenshot?.();
      assert.ok(screenshot?.state === "available");
      assert.deepEqual(Buffer.from(screenshot.bytes), PNG.sync.write(new PNG({ width: config.display.screenWidth + 24, height: config.display.screenHeight })));
      assert.deepEqual(screenshotOptions, {
        type: "png",
        clip: { x: 0, y: 0, width: config.display.screenWidth + 24, height: Math.min(config.display.screenHeight, 1200) },
        mask: frames.flatMap(frame => [frame.locator("[data-relay-capture-mask]"), frame.locator('[id="DERIVED_HCR_SM_SM_CHAR_INPUT$0"]')]),
      });
      assert.deepEqual(
        { width: screenshot.width, height: screenshot.height },
        { width: config.display.screenWidth + 24, height: config.display.screenHeight },
      );
      await resource.close({ reason: "worker-stop" });
    });
  });

  it("captures a freshly verified authenticated page after navigation", async () => {
    await withTempRuntime(async ({ config }) => {
      const launcher = fakeLauncher();
      const verifier = verifierFor();
      const factory = factoryFor(config, launcher, recordingBindings({ verify: verifier.verify }));
      const resource = await factory.open(OPEN_INPUT);
      try {
        await resource.authentication.authenticate("ucpath", {});
        const url = "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/results";
        await launcher.page.goto(url);
        const screenshot = await resource.screenshot?.();
        assert.equal(screenshot?.state, "available");
        assert.ok(screenshot?.state === "available");
        assert.deepEqual(Buffer.from(screenshot.bytes), PNG.sync.write(new PNG({ width: config.display.screenWidth + 24, height: config.display.screenHeight })));
        assert.equal(screenshot.pageVersion, 2);
        assert.deepEqual(verifier.seen(), [url, url]);
      } finally { await resource.close({ reason: "worker-stop" }); }
    });
  });

  for (const refusal of ["authentication-unverified", "secret-controls-present", "page-changed", "verification-failed", "page-closed"] as const) {
    it(`refuses ${refusal} after navigation without exposing image bytes`, async () => {
      await withTempRuntime(async ({ config }) => {
        const launcher = fakeLauncher();
        const verifier = verifierFor({ authenticated: refusal !== "authentication-unverified" });
        let imageReads = 0;
        launcher.page.screenshot = async () => {
          imageReads += 1;
          await launcher.page.goto("https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/changed");
          return Buffer.from([137, 80, 78, 71]);
        };
        if (refusal === "secret-controls-present") launcher.page.locator = () => ({ count: async () => 1 });
        const factory = factoryFor(config, launcher, recordingBindings({
          verify: refusal === "verification-failed" ? async () => { throw new Error("private verifier detail"); } : verifier.verify,
        }));
        const resource = await factory.open(OPEN_INPUT);
        try {
          await resource.authentication.authenticate("ucpath", {});
          await launcher.page.goto("https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/results");
          if (refusal === "page-closed") launcher.page.closed = true;
          const screenshot = await resource.screenshot?.();
          assert.deepEqual(screenshot, {
            state: "unavailable", reason: refusal, pageVersion: 2,
            sessionId: SESSION_ID, observedAt: CLOCK.now().toISOString(),
            ...(refusal === "verification-failed" ? { detail: "sign-in-check-error" } : {}),
            ...(refusal === "authentication-unverified" ? { detail: "sign-in-check-application-route" } : {}),
          });
          assert.equal(imageReads, refusal === "page-changed" ? 1 : 0);
        } finally { await resource.close({ reason: "worker-stop" }); }
      });
    });
  }

  it("captures stable child frames while reporting navigation only for the main frame", async () => {
    await withTempRuntime(async ({ config, root }) => {
      const navigation: string[] = [];
      class NavigationFactory extends PlaywrightWorkerSessionFactory {
        constructor(options: ConstructorParameters<typeof PlaywrightWorkerSessionFactory>[0]) {
          super({ ...options, onNavigation: url => navigation.push(url) });
        }
      }
      const launcher = fakeLauncher();
      const child = {
        ...launcher.page.mainFrame(),
        url: () => "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/embedded",
      };
      const frames = [...launcher.page.frames(), child];
      launcher.page.frames = () => frames;
      const navigationConfig = { ...config, paths: { ...config.paths, browserProfileRoot: join(root, "navigation-profiles") } };
      const resource = await factoryFor(navigationConfig, launcher, recordingBindings(), {
        scheduler: NEVER_SCHEDULER, factory: NavigationFactory,
        protectedSecrets: protectedSecretSource({ ucpathUserId: "fixture-user", ucpathPassword: "fixture-value" }),
      }).open(OPEN_INPUT);
      try {
        await resource.authentication.authenticate("ucpath", {});
        launcher.page.emitFrameEvent("frameattached", child);
        launcher.page.emitFrameEvent("framenavigated", child);
        assert.deepEqual(navigation, []);
        const url = "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/results";
        await launcher.page.goto(url);
        assert.deepEqual(navigation, [url]);
        const screenshot = await resource.screenshot?.();
        assert.ok(screenshot?.state === "available");
        assert.equal(screenshot.pageVersion, 4);
        assert.deepEqual(Buffer.from(screenshot.bytes), PNG.sync.write(new PNG({ width: config.display.screenWidth + 24, height: config.display.screenHeight })));
      } finally { await resource.close({ reason: "worker-stop" }); }
    });
  });

  for (const phase of ["before", "after"] as const) {
    for (const control of ['input[type="password"]', 'input[autocomplete="one-time-code"]']) {
      it(`refuses a child-frame ${control} ${phase} capture without returning bytes`, async () => {
        await withTempRuntime(async ({ config }) => {
          const launcher = fakeLauncher();
          let present = phase === "before";
          let imageReads = 0;
          const mainFrame = launcher.page.mainFrame();
          const child = {
            ...mainFrame,
            url: () => "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/embedded",
            locator: (selector: string) => ({ ...mainFrame.locator(selector), count: async () => present && selector.includes(control) ? 1 : 0 }),
          };
          const frames = [...launcher.page.frames(), child];
          launcher.page.frames = () => frames;
          launcher.page.screenshot = async () => { imageReads += 1; present = true; return Buffer.from([137, 80, 78, 71]); };
          const resource = await factoryFor(config, launcher, recordingBindings()).open(OPEN_INPUT);
          try {
            await resource.authentication.authenticate("ucpath", {});
            assert.deepEqual(await resource.screenshot?.(), {
              state: "unavailable", reason: "secret-controls-present", pageVersion: 1,
              sessionId: SESSION_ID, observedAt: CLOCK.now().toISOString(),
            });
            assert.equal(imageReads, phase === "before" ? 0 : 1);
          } finally { await resource.close({ reason: "worker-stop" }); }
        });
      });
    }
  }

  for (const event of ["framenavigated", "frameattached", "framedetached"] as const) {
    it(`refuses child-frame ${event} during capture without returning bytes`, async () => {
      await withTempRuntime(async ({ config }) => {
        const launcher = fakeLauncher();
        const child = {
          ...launcher.page.mainFrame(),
          url: () => "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/embedded",
        };
        const mainFrames = launcher.page.frames();
        let frames = event === "frameattached" ? mainFrames : [...mainFrames, child];
        launcher.page.frames = () => frames;
        let imageReads = 0;
        launcher.page.screenshot = async () => {
          imageReads += 1;
          frames = event === "framedetached" ? mainFrames : [...mainFrames, child];
          launcher.page.emitFrameEvent(event, child);
          return Buffer.from([137, 80, 78, 71]);
        };
        const resource = await factoryFor(config, launcher, recordingBindings()).open(OPEN_INPUT);
        try {
          await resource.authentication.authenticate("ucpath", {});
          assert.deepEqual(await resource.screenshot?.(), {
            state: "unavailable", reason: "page-changed", pageVersion: 1,
            sessionId: SESSION_ID, observedAt: CLOCK.now().toISOString(),
          });
          assert.equal(imageReads, 1);
        } finally { await resource.close({ reason: "worker-stop" }); }
      });
    });
  }

  it("returns the captured image when a child frame attaches after capture verification", async () => {
    await withTempRuntime(async ({ config }) => {
      const launcher = fakeLauncher();
      const main = launcher.page.mainFrame();
      const child = { ...main, url: () => "https://example.test/embedded" };
      const evaluate = main.evaluate;
      let imageReads = 0;
      const takeImage = launcher.page.screenshot;
      launcher.page.screenshot = options => { imageReads += 1; return takeImage(options); };
      main.evaluate = async (callback, arg) => {
        const result = await evaluate(callback, arg);
        if (arg === undefined && callback.toString().includes("__relaySsnWatch?.stop()")) {
          assert.ok(imageReads > 0);
          launcher.page.frames = () => [main, child];
          launcher.page.emitFrameEvent("frameattached", child);
        }
        return result;
      };
      const resource = await factoryFor(config, launcher, recordingBindings()).open(OPEN_INPUT);
      try {
        await resource.authentication.authenticate("ucpath", {});
        const screenshot = await resource.screenshot?.();
        assert.equal(launcher.page.frames().length, 2);
        assert.ok(screenshot?.state === "available", screenshot?.state === "unavailable" ? screenshot.reason : "missing screenshot");
        assert.equal(screenshot.pageVersion, 1);
        assert.deepEqual(Buffer.from(screenshot.bytes), PNG.sync.write(new PNG({ width: config.display.screenWidth + 24, height: config.display.screenHeight })));
      } finally { await resource.close({ reason: "worker-stop" }); }
    });
  });

  const contextDestroyed = "Execution context was destroyed, most likely because of a navigation";
  const unrelatedFailure = "Error: fixture operation failed";
  const childInterruptions = [
    { event: "framedetached", occurrence: "the child detaches", message: "Frame was detached", available: true },
    { event: "framedetached", occurrence: "the child detaches with a genuine error", message: unrelatedFailure, available: false },
    { event: "framenavigated", occurrence: "the attached child navigates", message: contextDestroyed, available: true },
    { event: "framenavigated", occurrence: "the attached child navigates with a genuine error", message: unrelatedFailure, available: false },
    { event: "framenavigated", occurrence: "a different child navigates", message: contextDestroyed, available: false, sibling: true },
  ] as const;
  for (const phase of ["observer cleanup", "final secret probe"] as const) {
    for (const interruption of childInterruptions) {
      const { event, occurrence, message, available } = interruption;
      const result = available ? "returns the verified image" : "reports the operation error";
      it(`${result} when ${occurrence} during ${phase}`, async () => {
        await withTempRuntime(async ({ config }) => {
          const launcher = fakeLauncher();
          const main = launcher.page.mainFrame();
          const childDocument = fakePage({ url: "https://example.test/embedded" }).mainFrame();
          const sibling = "sibling" in interruption ? fakePage({ url: "https://example.test/sibling" }).mainFrame() : undefined;
          let childDetached = false;
          let observerStopped = false;
          let emitted = false;
          const call = phase === "observer cleanup" ? "frame.evaluate" : "locator.count";
          const fault = new Error(`${call}: ${message}`);
          const interruptCall = async (): Promise<never> => {
            await Promise.resolve();
            childDetached = event === "framedetached";
            launcher.page.emitFrameEvent(event, sibling ?? child);
            emitted = true;
            throw fault;
          };
          const child: typeof main = {
            ...childDocument,
            isDetached: () => childDetached,
            evaluate: async (callback, arg) => {
              const stopsObserver = arg === undefined && callback.toString().includes("__relaySsnWatch?.stop()");
              if (stopsObserver && phase === "observer cleanup") return interruptCall();
              const value = await childDocument.evaluate(callback, arg);
              if (stopsObserver) observerStopped = true;
              return value;
            },
            locator(selector) {
              const locator = childDocument.locator(selector);
              return { ...locator, count: async () => {
                if (observerStopped && selector.includes('input[type="password"]')) return interruptCall();
                return locator.count();
              } };
            },
          };
          const attachedFrames = sibling === undefined ? [main, child] : [main, child, sibling];
          launcher.page.frames = () => childDetached ? [main] : attachedFrames;
          const resource = await factoryFor(config, launcher, recordingBindings()).open(OPEN_INPUT);
          try {
            await resource.authentication.authenticate("ucpath", {});
            const pending = resource.screenshot?.();
            assert.ok(pending);
            if (!available && phase === "observer cleanup") {
              await assert.rejects(pending, error => error instanceof FullPageCaptureRestoreError && error.errors.includes(fault));
            } else {
              const screenshot = await pending;
              if (available) {
                assert.ok(screenshot.state === "available", screenshot.state === "unavailable" ? screenshot.reason : "expected an available screenshot");
                assert.equal(screenshot.pageVersion, 1);
                assert.deepEqual(Buffer.from(screenshot.bytes), PNG.sync.write(new PNG({ width: config.display.screenWidth + 24, height: config.display.screenHeight })));
              } else {
                const detail = message === unrelatedFailure ? "secret-check-locator-count-error" : "secret-check-locator-count";
                assert.deepEqual(screenshot, { state: "unavailable", reason: "verification-failed", detail,
                  pageVersion: 1, sessionId: SESSION_ID, observedAt: CLOCK.now().toISOString() });
              }
            }
            assert.equal(emitted, true);
            assert.equal(child.isDetached(), event === "framedetached");
          } finally { await resource.close({ reason: "worker-stop" }); }
        });
      });
    }
  }

  it("refuses mismatched secret counts when a child navigation provides no context-loss error", async () => {
    await withTempRuntime(async ({ config }) => {
      const launcher = fakeLauncher();
      const main = launcher.page.mainFrame();
      const childDocument = fakePage({ url: "https://example.test/embedded" }).mainFrame();
      let observerStopped = false;
      let navigated = false;
      const child: typeof main = {
        ...childDocument,
        evaluate: async (callback, arg) => {
          if (observerStopped && typeof arg === "string" && arg.includes('input[type="password"]')) {
            launcher.page.emitFrameEvent("framenavigated", child);
            navigated = true;
          }
          const result = await childDocument.evaluate(callback, arg);
          if (arg === undefined && callback.toString().includes("__relaySsnWatch?.stop()")) observerStopped = true;
          return result;
        },
        locator(selector) {
          const locator = childDocument.locator(selector);
          if (!observerStopped || !selector.includes('input[type="password"]')) return locator;
          return { ...locator, count: async () => 1, filter: () => locator };
        },
      };
      launcher.page.frames = () => [main, child];
      const resource = await factoryFor(config, launcher, recordingBindings()).open(OPEN_INPUT);
      try {
        await resource.authentication.authenticate("ucpath", {});
        const screenshot = await resource.screenshot?.();
        assert.equal(navigated, true);
        assert.deepEqual(screenshot, { state: "unavailable", reason: "secret-controls-present", pageVersion: 1,
          sessionId: SESSION_ID, observedAt: CLOCK.now().toISOString() });
      } finally { await resource.close({ reason: "worker-stop" }); }
    });
  });
});

describe("required profile custody admission", () => {
  it("performs zero DOM and image reads while unauthenticated, then refuses fresh secret controls", async () => {
    await withTempRuntime(async ({ config }) => {
      const page = fakePage();
      let domReads = 0, imageReads = 0;
      page.locator = () => ({ count: async () => { domReads += 1; return 1; } });
      page.screenshot = async () => { imageReads += 1; return Buffer.from([]); };
      const harness = fakeLauncher({ page });
      let authenticated = false;
      const factory = factoryFor(config, harness, recordingBindings({
        onLogin: () => { authenticated = true; },
        verify: async context => verifierFor({ authenticated }).verify(context),
      }));
      const resource = await factory.open(OPEN_INPUT);
      try {
        assert.equal((await resource.screenshot?.())?.state, "unavailable");
        assert.equal(domReads, 0);
        assert.equal(imageReads, 0);
        await resource.authentication.authenticate("ucpath", { signal: OPEN_INPUT.signal });
        const screenshot = await resource.screenshot?.();
        assert.equal(screenshot?.state, "unavailable");
        if (screenshot?.state === "unavailable") assert.equal(screenshot.reason, "secret-controls-present");
        assert.equal(domReads, 1);
        assert.equal(imageReads, 0);
      } finally { await resource.close({ reason: "worker-stop" }); }
    });
  });
});
