import { BrowserProfileStillClosingError, BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import { mockBrowserRootPort } from "../../../support/helpers/browser/browser-roots.js";
import { fixtureDuoSigningSource, fixtureWorkflowWorker } from "../../../support/helpers/browser/duo-signing.js";
import { createBrowserSessionFactoryFixtures, ucpathSessionFactoryInput } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { BrowserLoginError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tsImport } from "tsx/esm/api";
import { beforeEach, describe, it } from "vitest";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { applicationDataWorkspace,rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { assertFastDuoReady, BrowserProfileAdmissionSchema, browserSignInFingerprint, DuoProvisioningError, PlaywrightWorkerSessionFactory, ProfileCustodyUnavailableError, workerProfileDirectory, type BrowserDeadlineScheduler } from "../../../../src/backend/runtime/browser/browser-session-factory.js";
import type { AuthenticatedApplicationEvidence } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import type { Config } from "../../../../src/models/config/schema.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { BROWSER_SYSTEM_BINDINGS } from "../../../../src/backend/runtime/browser/system-bindings.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { protectedSecretSource } from "../../../support/helpers/protected-secret-source.js";
import { workerSessionDiagnostics } from "../../../../src/backend/app/composition/worker-compose.js";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { fillDiagnosticBudget } from "../../../support/helpers/backend/full-diagnostic-budget.js";
import { foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";

const CLOCK = manualClock(new Date("2026-08-03T09:00:00.000Z"));
const OTHER_FINGERPRINT = FingerprintSchema.parse("cd".repeat(32));
const SESSION_ID = "00000000-0000-4000-8000-000000000001";

const IMMEDIATE_SCHEDULER: BrowserDeadlineScheduler = {
  schedule: (_deadline, onDeadline) => {
    const handle = setTimeout(onDeadline, 0);
    return { cancel: () => { clearTimeout(handle); } };
  },
};

const NEVER_SCHEDULER: BrowserDeadlineScheduler = {
  schedule: () => ({ cancel: () => undefined }),
};

const { fakePage, verifierFor, fakeLauncher, recordingBindings, withTempRuntime, factoryFor } =
  createBrowserSessionFactoryFixtures(CLOCK, SESSION_ID, NEVER_SCHEDULER);

let OPEN_INPUT: ReturnType<typeof ucpathSessionFactoryInput>;
beforeEach(() => {
  OPEN_INPUT = ucpathSessionFactoryInput(CLOCK);
});

const closureCause = (pattern: RegExp) => (error: unknown): boolean => error instanceof BrowserSessionClosureUnprovedError
  && error.errors.some(cause => cause instanceof Error && pattern.test(cause.message));

describe("worker browser session factory", () => {
  it("authenticates and closes the session at diagnostic capacity", async () => {
    const f = await foundationFixture();
    try {
      const timeline = f.db.authority.timelineEvents;
      fillDiagnosticBudget(DatabaseSync, f.path, timeline, f.clock);
      const before = timeline.highWaterMark();
      const report = workerSessionDiagnostics(createDebugEventWriter({ repository: timeline, clock: f.clock, build: "test" }));
      const phases: string[] = [];
      class ObservedFactory extends PlaywrightWorkerSessionFactory {
        constructor(options: ConstructorParameters<typeof PlaywrightWorkerSessionFactory>[0]) {
          super({ ...options, onDebug(workerId, event) { phases.push(event.phase); report("session", workerId, event); } });
        }
      }
      await withTempRuntime(async ({ config }) => {
        const launcher = fakeLauncher();
        const factory = factoryFor(config, launcher, recordingBindings(), { scheduler: NEVER_SCHEDULER, factory: ObservedFactory });
        const session = await factory.open(OPEN_INPUT);
        try { assert.equal(await session.authentication.authenticate("ucpath", {}), "logged-in"); }
        finally { await session.close({ reason: "worker-stop" }); }
        assert.equal(launcher.contextClosed(), true);
      });
      assert.deepEqual(phases, ["started", "settled", "released"]);
      assert.equal(timeline.highWaterMark(), before);
    } finally { await f.dispose(); }
  });

  it("probes native availability without profile reset, credential reads, provisioning or login", async () => {
    await withTempRuntime(async ({ config }) => {
      const native = fakeLauncher(); let profileAdmissions = 0, secretReads = 0, logins = 0;
      const binding = recordingBindings().ucpath; assert.ok(binding);
      const factory = new PlaywrightWorkerSessionFactory({ ...mockBrowserRootPort(), config, isolation: rebuildRuntimeIsolation, clock: CLOCK,
        scheduler: NEVER_SCHEDULER, slotOrdinal: () => 1, newSessionId: () => SESSION_ID,
        protectedSecrets: { read: () => { secretReads++; throw new Error("probe must not read credentials"); } },
        assertCurrent: () => undefined,
      admitProfile: async input => { profileAdmissions++; return BrowserProfileAdmissionSchema.parse({ ...input, profileRevision: 1, resetRequired: true }); },
        bindings: { ucpath: { ...binding, login: async () => { logins++; throw new Error("probe must not log in"); } } }, launcher: native.launcher });
      await factory.probeProfile({ workerId: OPEN_INPUT.workerId, system: "ucpath", signal: new AbortController().signal });
      assert.equal(native.launches().length, 1); assert.equal(native.contextClosed(), true);
      assert.equal(profileAdmissions, 0); assert.equal(secretReads, 0); assert.equal(logins, 0);
      assert.equal(existsSync(workerProfileDirectory({ profileRoot: config.paths.browserProfileRoot, slotOrdinal: 1, system: "ucpath" })), true);
    });
  });
  it("maps Chromium profile-in-use refusal without reserving the queued run's next acquisition", async () => {
    await withTempRuntime(async ({ config }) => {
      const harness = fakeLauncher(); let launches = 0;
      const factory = factoryFor(config, { ...harness, launcher: { launch: async input => {
        launches++;
        if (launches === 1) throw new Error("Failed to create a ProcessSingleton for your profile directory.");
        return harness.launcher.launch(input);
      } } }, recordingBindings());
      await assert.rejects(factory.open(OPEN_INPUT), BrowserProfileStillClosingError);
      const resource = await factory.open(OPEN_INPUT);
      assert.equal(launches, 2);
      await resource.close({ reason: "worker-stop" });
      assert.equal(harness.contextClosed(), true);
    });
  });
  it("refuses a second launch of the stable profile after an uncertain launcher rejection", async () => {
    await withTempRuntime(async ({config}) => {
      let launches = 0;
      const factory = factoryFor(config, {
        ...fakeLauncher(),
        launcher: {launch: () => { launches += 1; return Promise.reject(new Error("uncertain launch failure")); }},
      }, recordingBindings());
      await assert.rejects(factory.open(OPEN_INPUT), error => error instanceof AggregateError
        && error.cause instanceof Error && /uncertain launch failure/u.test(error.cause.message)
        && error.errors.includes(error.cause) && /closure is unproved/u.test(error.message));
      await assert.rejects(factory.open(OPEN_INPUT), ProfileCustodyUnavailableError);
      assert.equal(launches, 1);
    });
  });
  it("derives every profile segment from the isolation contract and an absolute root", () => {
    const production = resolveConfigWithProvenance({}, hostConfigFacts({}), CLOCK).config.paths;
    assert.equal(production.browserProfileRoot, join(applicationDataWorkspace(), rebuildRuntimeIsolation.browserProfileRoot));
    assert.equal(production.duoCredential, join(applicationDataWorkspace(), rebuildRuntimeIsolation.stateRoot, "credentials", "duo-webauthn.json"));

    const profileRoot = join(tmpdir(), "hrauto-profile-derivation");
    const directory = workerProfileDirectory({ profileRoot: profileRoot, slotOrdinal: 1, system: "ucpath" });
    assert.equal(
      directory,
      resolvePath(profileRoot, "w1", "ucpath"),
    );

    assert.doesNotMatch(directory, /\.auth\/|hrauto-legacy/u);


    assert.throws(
      () => workerProfileDirectory({ profileRoot: rebuildRuntimeIsolation.browserProfileRoot, slotOrdinal: 1, system: "ucpath" }),
      /path must be absolute/,
    );

    const distinct = new Set([
      directory,
      workerProfileDirectory({ profileRoot: profileRoot, slotOrdinal: 1, system: "crm" }),
      workerProfileDirectory({ profileRoot: profileRoot, slotOrdinal: 1, system: "ucpath" }),
      workerProfileDirectory({ profileRoot: profileRoot, slotOrdinal: 1, system: "ucpath" }),
      workerProfileDirectory({ profileRoot: profileRoot, slotOrdinal: 2, system: "ucpath" }),
    ]);
    assert.equal(distinct.size, 3, "only global slot and system partition the profile directory");
  });

  it("launches full Chromium with the configured extension and profile", async () => {
    await withTempRuntime(async ({ config }) => {
      const harness = fakeLauncher();
      const factory = factoryFor(config, harness, recordingBindings());
      const resource = await factory.open(OPEN_INPUT);
      const launch = harness.launches()[0];
      assert.ok(launch);
      assert.equal(launch.extensionDirectory, join(String(launch.profileDirectory), "relay-extension"));
      assert.equal(launch.nativeOnly, true);
      assert.equal(launch.headless, config.browser.headless);
      assert.equal(launch.downloadsPath, config.paths.downloadsDir);
      assert.deepEqual(launch.viewport, {
        width: config.display.screenWidth,
        height: config.display.screenHeight,
      });
      assert.equal(
        launch.profileDirectory,
        workerProfileDirectory({ profileRoot: config.paths.browserProfileRoot, slotOrdinal: 1, system: "ucpath" }),
      );
      assert.ok(typeof launch.profileDirectory === "string");
      assert.equal(existsSync(launch.profileDirectory), true);
      assert.equal(launch.profileDirectory.startsWith(`${config.paths.browserProfileRoot}/`), true);
      assert.equal(resource.configFingerprint, OPEN_INPUT.configFingerprint);
      assert.equal(resource.system, "ucpath");
      await resource.close({ reason: "worker-stop" });
    });
  });

  it("launches the run's headed presentation in its own profile partition", async () => {
    await withTempRuntime(async ({ config }) => {
      const harness = fakeLauncher();
      const factory = factoryFor(config, harness, recordingBindings());
      const resource = await factory.open({ ...OPEN_INPUT, browserMode: "headed" });
      const launch = harness.launches()[0];
      assert.ok(launch);
      assert.equal(launch.headless, false);
      assert.equal(launch.viewport, null);
      assert.match(String(launch.profileDirectory), /w1\/ucpath$/u);
      assert.equal((resource as { browserMode?: unknown }).browserMode, "headed");
      await resource.close({ reason: "worker-stop" });
    });
  });

  it("refuses to launch when the Duo extension or credential is not ready", async () => {
    await withTempRuntime(async ({ config, root }) => {
      const missingExtension: Config = {
        ...config,
        paths: { ...config.paths, duoExtensionDir: join(root, "absent-extension") },
      };
      assert.throws(
        () => { assertFastDuoReady({ ...missingExtension, features: { ...config.features, duoWebAuthn: true } }); },
        /Fast Duo extension is not loadable/,
      );

      const missingCredential: Config = {
        ...config,
        paths: { ...config.paths, duoCredential: join(root, "absent.json") },
      };
      assert.throws(
        () => { assertFastDuoReady({ ...missingCredential, features: { ...config.features, duoWebAuthn: true } }); },
        /Duo extension session provisioning could not be verified/,
      );

      const loosePermissions = join(root, "loose.json");
      writeFileSync(loosePermissions, "{}\n");
      chmodSync(loosePermissions, 0o644);
      assert.throws(
        () => {
          assertFastDuoReady({
            ...config, features: { ...config.features, duoWebAuthn: true },
            paths: { ...config.paths, duoCredential: loosePermissions },
          }, fixtureDuoSigningSource({ assertCurrent() { throw new DuoProvisioningError(); } }));
        },
        /Duo extension session provisioning could not be verified/,
      );

      assert.doesNotThrow(() => {
        assertFastDuoReady({
          ...missingExtension,
          features: { ...config.features, duoWebAuthn: false },
        });
      });
    });
  });

  it("hands the login recipe resolved credentials and never names a value", async () => {
    await withTempRuntime(async ({ config }) => {
      const seen: { userId: string; password: string; label: string; instance: string }[] = [];
      const harness = fakeLauncher();
      const factory = factoryFor(config, harness, recordingBindings({
        onLogin: (context) => seen.push({ ...context.credentials, label: context.label, instance: context.instance }),
      }));
      const resource = await factory.open(OPEN_INPUT);
      assert.equal(await resource.authentication.authenticate("ucpath", {}), "logged-in");
      assert.deepEqual(seen, [{
        userId: "fixture-user",
        password: "fixture-value",
        label: `worker ${OPEN_INPUT.workerId} ucpath session`,
        instance: "prod",
      }]);

      await assert.rejects(
        resource.authentication.authenticate("crm", {}),
        /cannot authenticate crm/,
      );
      await assert.rejects(
        resource.authentication.authenticate("ucpath", { instance: "test" }),
        /opened for instance prod but login requested test/,
      );
      await resource.close({ reason: "worker-stop" });
    });
  });

  it("reads rotated credentials on the next authentication of an existing session", async () => {
    await withTempRuntime(async ({ config }) => {
      let current = protectedSecretSource({ ucpathUserId: "first-user", ucpathPassword: "first-password" });
      const seen: Readonly<{ userId: string; password: string }>[] = [];
      const factory = factoryFor(config, fakeLauncher(), recordingBindings({
        onLogin: ({ credentials }) => seen.push(credentials),
      }), { scheduler: NEVER_SCHEDULER, protectedSecrets: { read: () => current.read() } });
      const resource = await factory.open(OPEN_INPUT);
      await resource.authentication.authenticate("ucpath", {});
      current = protectedSecretSource({ ucpathUserId: "second-user", ucpathPassword: "second-password" });
      await resource.authentication.authenticate("ucpath", {});
      assert.deepEqual(seen, [
        { userId: "first-user", password: "first-password" },
        { userId: "second-user", password: "second-password" },
      ]);
      await resource.close({ reason: "worker-stop" });
    });
  });

  it("fails loud when a secret is missing rather than logging in blank", async () => {
    await withTempRuntime(async ({ config }) => {
      const harness = fakeLauncher();
      const factory = factoryFor(
        config,
        harness,
        recordingBindings(),
        { scheduler: NEVER_SCHEDULER, protectedSecrets: protectedSecretSource() },
      );
      const resource = await factory.open(OPEN_INPUT);
      await assert.rejects(
        resource.authentication.authenticate("ucpath", {}),
        (error: unknown) => error instanceof Error
          && /ucpathUserId is missing from registered source protected-store/.test(error.message),
      );
      await resource.close({ reason: "login-failed" });
    });
  });

  it("runs the system's full authentication proof on the neutral reset", async () => {
    await withTempRuntime(async ({ config }) => {
      const page = fakePage();
      const harness = fakeLauncher({ page });
      const verifier = verifierFor();
      const evidence: AuthenticatedApplicationEvidence[] = [];
      const factory = new PlaywrightWorkerSessionFactory({ ...mockBrowserRootPort(),
        config,
        protectedSecrets: protectedSecretSource({ ucpathUserId: "fixture-user", ucpathPassword: "fixture-value" }),
        isolation: rebuildRuntimeIsolation,
        clock: CLOCK,
        scheduler: NEVER_SCHEDULER,
        slotOrdinal: () => 1,
    newSessionId: () => SESSION_ID,
    assertCurrent: () => undefined,
      admitProfile: input => Promise.resolve(BrowserProfileAdmissionSchema.parse({ ...input, profileRevision: 7, resetRequired: false })),
        bindings: recordingBindings({ verify: verifier.verify }),
        launcher: harness.launcher,
        onAuthenticationEvidence: (observed) => evidence.push(observed),
      });
      const resource = await factory.open(OPEN_INPUT);
      await resource.reset({ signal: new AbortController().signal });
      assert.deepEqual(page.gotoUrls, [config.urls.ucpath.prod.smartHr]);
      assert.deepEqual(verifier.seen(), [config.urls.ucpath.prod.smartHr]);
      assert.equal(evidence.length, 1);
      assert.equal(evidence[0]?.positive, "fake PS_TOKEN session cookie");
      await resource.close({ reason: "worker-stop" });

      const droppedPage = fakePage();
      const droppedHarness = fakeLauncher({ page: droppedPage });
      const droppedFactory = factoryFor(
        config,
        droppedHarness,
        recordingBindings({
          verify: verifierFor({
            authenticated: false,
            reason: "the PeopleSoft signon form is still present on the page",
            check: "sign-in-form-absent",
          }).verify,
        }),
      );
      const dropped = await droppedFactory.open(OPEN_INPUT);
      await assert.rejects(
        dropped.reset({ signal: new AbortController().signal }),
        (error: unknown) => {
          assert.ok(error instanceof BrowserLoginError);
          assert.equal(error.code, "UCPATH_SIGN_IN_FAILED");
          assert.equal(error.message, "UCPath sign-in failed.");
          assert.match(error.detail, /the neutral reset did not land on the authenticated application/);
          assert.match(error.detail, /PeopleSoft signon form is still present/);
          return true;
        },
      );
      await dropped.close({ reason: "poisoned" });
    });
  });

  it("returns a close proof only when page AND context closure are observed", async () => {
    await withTempRuntime(async ({ config }) => {
      const clean = fakeLauncher();
      const cleanResource = await factoryFor(config, clean, recordingBindings()).open(OPEN_INPUT);
      const proof = await cleanResource.close({ reason: "fresh-boundary" });
      assert.deepEqual(proof, {
        sessionId: SESSION_ID,
        system: "ucpath",
        pagesClosed: true,
        contextClosed: true,
      });
      assert.equal(clean.contextClosed(), true);

      const silent = fakeLauncher({ emitCloseEvent: false });
      const silentResource = await factoryFor(config, silent, recordingBindings()).open(OPEN_INPUT);
      await assert.rejects(
        silentResource.close({ reason: "worker-stop" }),
        closureCause(/never emitted its context close event/u),
      );

      const stuck = fakeLauncher({ page: fakePage({ refuseClose: true }) });
      const stuckResource = await factoryFor({ ...config, paths: { ...config.paths, browserProfileRoot: `${config.paths.browserProfileRoot}-stuck` } }, stuck, recordingBindings()).open(OPEN_INPUT);
      await assert.rejects(
        stuckResource.close({ reason: "worker-stop" }),
        closureCause(/injected page close failure/u),
      );

      const hanging = fakeLauncher({ hangOnClose: true });
      const hangingResource = await factoryFor(
        { ...config, paths: { ...config.paths, browserProfileRoot: `${config.paths.browserProfileRoot}-hanging` } },
        hanging,
        recordingBindings(),
        { scheduler: IMMEDIATE_SCHEDULER },
      ).open(OPEN_INPUT);
      await assert.rejects(
        hangingResource.close({ reason: "worker-stop" }),
        closureCause(/did not complete within its .*proof deadline/u),
      );
    });
  });

  it("refuses an unbound system and an exclusive request for a system without that policy", async () => {
    await withTempRuntime(async ({ config }) => {
      const harness = fakeLauncher();
      const factory = factoryFor(
        config,
        harness,
        recordingBindings(),
        { scheduler: NEVER_SCHEDULER, protectedSecrets: protectedSecretSource() },
      );
      await assert.rejects(
        factory.open({ ...OPEN_INPUT, system: "onbase" }),
        /onbase has no landed browser-session binding/,
      );
      await assert.rejects(
        factory.open({ ...OPEN_INPUT, exclusive: true }),
        /browser-session-exclusivity-mismatch/,
      );
      assert.deepEqual(harness.launches(), [], "no browser may be launched for a refused session");
    });
  });
});


describe("required profile custody admission", () => {
  it("names missing extension provisioning and proves its launched context closed", async () => {
    await withTempRuntime(async ({ config }) => {
      writeFileSync(config.paths.duoCredential, JSON.stringify({ rpId: "duosecurity.com", credentialId: "fixture-public-id", privateKey: "fixture-private-key", signCount: 0, transport: "usb" }));
      const harness = fakeLauncher();
      const factory = factoryFor({ ...config, features: { ...config.features, duoWebAuthn: true } }, harness, recordingBindings());
      await assert.rejects(factory.open(OPEN_INPUT), error => error instanceof DuoProvisioningError && error.code === "duo-extension-provisioning-unavailable");
      assert.equal(harness.contextClosed(), true);
    });
  });
  it("provisions Fast Duo for the retained operator before exposing a login page", async () => {
    await withTempRuntime(async ({ config }) => {
      const credential = { rpId: "duosecurity.com", credentialId: "fixture-public-id", privateKey: "fixture-private-key", signCount: 0, transport: "usb" };
      writeFileSync(config.paths.duoCredential, JSON.stringify(credential));
      const broker = fixtureWorkflowWorker();
      const serviceWorker = broker.worker;
      const resource = await factoryFor({ ...config, features: { ...config.features, duoWebAuthn: true } }, fakeLauncher({ serviceWorker }), recordingBindings()).open(OPEN_INPUT);
      try { assert.deepEqual(broker.installed.map(args => [...args]), [[]]); }
      finally { await resource.close({ reason: "worker-stop" }); }
    });
  });
  it("provisions Fast Duo from runtime-compiled source in an isolated worker scope", async () => {
    await withTempRuntime(async ({ config }) => {
      const credential = { rpId: "duosecurity.com", credentialId: "fixture-public-id", privateKey: "fixture-private-key", signCount: 0, transport: "usb" };
      writeFileSync(config.paths.duoCredential, JSON.stringify(credential));
      const runtime = await tsImport("../../../../src/backend/runtime/browser/browser-session-factory.ts", import.meta.url) as
        typeof import("../../../../src/backend/runtime/browser/browser-session-factory.js");
      const broker = fixtureWorkflowWorker();
      const serviceWorker = broker.worker;
      const resource = await factoryFor({ ...config, features: { ...config.features, duoWebAuthn: true } }, fakeLauncher({ serviceWorker }),
        recordingBindings(), { scheduler: NEVER_SCHEDULER, factory: runtime.PlaywrightWorkerSessionFactory }).open(OPEN_INPUT);
      try { assert.equal(JSON.stringify(broker.installed), "[[]]"); }
      finally { await resource.close({ reason: "worker-stop" }); }
    });
  });
  it("separates sign-in identity from viewport, presentation and private values", async () => {
    await withTempRuntime(({ config }) => {
      const source = protectedSecretSource({ ucpathUserId: "fixture-user", ucpathPassword: "fixture-password" });
      const fingerprint = browserSignInFingerprint(config, source, { system: "ucpath", instance: "prod" });
      assert.equal(browserSignInFingerprint({ ...config, display: { ...config.display, screenWidth: config.display.screenWidth + 1 },
        browser: { ...config.browser, headless: !config.browser.headless } }, source, { system: "ucpath", instance: "prod" }), fingerprint);
      assert.equal(browserSignInFingerprint(config, protectedSecretSource({ ucpathUserId: "other-fixture-user", ucpathPassword: "other-fixture-password" }), { system: "ucpath", instance: "prod" }), fingerprint);
      assert.notEqual(browserSignInFingerprint(config, protectedSecretSource({}), { system: "ucpath", instance: "prod" }), fingerprint);
    });
  });
  it("refuses unavailable ownership before reading credentials, profile creation or launch", async () => {
    await withTempRuntime(async ({ config }) => {
      let secretReads = 0, launches = 0;
      const harness = fakeLauncher({ page: fakePage() });
      const factory = new PlaywrightWorkerSessionFactory({ ...mockBrowserRootPort(), config, isolation: rebuildRuntimeIsolation, clock: CLOCK,
        scheduler: NEVER_SCHEDULER, slotOrdinal: () => 1, newSessionId: () => SESSION_ID,
        protectedSecrets: { read: () => { secretReads++; return protectedSecretSource({}).read(); } }, bindings: recordingBindings(),
        assertCurrent: () => { throw new ProfileCustodyUnavailableError(); },
        admitProfile: () => { throw new Error("unavailable owner must refuse before profile admission"); },
        launcher: { launch: input => { launches++; return harness.launcher.launch(input); } },
      });
      await assert.rejects(factory.open(OPEN_INPUT), ProfileCustodyUnavailableError);
      assert.deepEqual({ secretReads, launches, profileCreated: existsSync(config.paths.browserProfileRoot) }, { secretReads: 0, launches: 0, profileCreated: false });
    });
  });
  it("refuses unavailable ownership after fingerprinting before profile creation or launch", async () => {
    await withTempRuntime(async ({ config }) => {
      let secretReads = 0, launches = 0;
      const harness = fakeLauncher({ page: fakePage() });
      const factory = new PlaywrightWorkerSessionFactory({ ...mockBrowserRootPort(), config, isolation: rebuildRuntimeIsolation, clock: CLOCK,
        scheduler: NEVER_SCHEDULER, slotOrdinal: () => 1, newSessionId: () => SESSION_ID,
        protectedSecrets: { read: () => { secretReads++; return protectedSecretSource({}).read(); } }, bindings: recordingBindings(),
        assertCurrent: () => undefined,
        admitProfile: () => { throw new ProfileCustodyUnavailableError(); },
        launcher: { launch: input => { launches++; return harness.launcher.launch(input); } },
      });
      await assert.rejects(factory.open(OPEN_INPUT), ProfileCustodyUnavailableError);
      assert.deepEqual({ secretReads, launches, profileCreated: existsSync(config.paths.browserProfileRoot) }, { secretReads: 1, launches: 0, profileCreated: false });
    });
  });
  it("refuses a revision admitted for a different profile identity before launch", async () => {
    await withTempRuntime(async ({ config }) => {
      const harness = fakeLauncher({ page: fakePage() });
      let launches = 0;
      const factory = new PlaywrightWorkerSessionFactory({ ...mockBrowserRootPort(), config, isolation: rebuildRuntimeIsolation, clock: CLOCK,
        scheduler: NEVER_SCHEDULER, slotOrdinal: () => 1, newSessionId: () => SESSION_ID,
        protectedSecrets: protectedSecretSource({}), bindings: recordingBindings(),
        assertCurrent: () => undefined,
      admitProfile: input => Promise.resolve(BrowserProfileAdmissionSchema.parse({ ...input, configFingerprint: OTHER_FINGERPRINT, profileRevision: 7, resetRequired: false })),
        launcher: { launch: input => { launches += 1; return harness.launcher.launch(input); } },
      });
      await assert.rejects(factory.open(OPEN_INPUT), ProfileCustodyUnavailableError);
      assert.equal(launches, 0);
      assert.equal(existsSync(config.paths.browserProfileRoot), false);
    });
  });

  it("refuses a system without a registered binding before launching a browser", async () => {
    await withTempRuntime(async ({ config }) => {
      const harness = fakeLauncher();
      const factory = factoryFor(
        config,
        harness,
        BROWSER_SYSTEM_BINDINGS,
        { scheduler: NEVER_SCHEDULER, protectedSecrets: protectedSecretSource() },
      );
      await assert.rejects(
        factory.open({ ...OPEN_INPUT, system: "old-kronos" }),
        /old-kronos has no landed browser-session binding/,
      );
      assert.deepEqual(harness.launches(), [], "no browser may be launched for a refused session");
    });
  });
});
