import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";

const args = z.union([
  z.tuple([z.enum(["seed", "launch"])]),
  z.tuple([z.literal("--owned-backend"), z.literal("development")]),
]).safeParse(process.argv.slice(2));

async function main(mode: "seed" | "launch" | "--owned-backend"): Promise<void> {
  process.env[RUNTIME_PROFILE_ENV] = "development";
  if (mode === "seed") {
    const { seedDemoProfile } = await import("../seeds/docs-demo.js");
    await seedDemoProfile();
    process.stdout.write("Demo profile refreshed. Start it with npm run dashboard:demo.\n");
    return;
  }
  if (mode === "--owned-backend") {
    if (process.send === undefined || !process.connected) throw new Error("docs-demo-launcher-required");
    await startDemoBackend();
    return;
  }
  await openDemoDashboard();
}

async function startDemoBackend(): Promise<void> {
  const { bindDemoWorkspace, demoDuo, demoWorkspace } = await import("../seeds/docs-demo.js");
  bindDemoWorkspace(demoWorkspace());
  const [{ captureBuildId }, { runSecureEnvironmentBootstrap }, { startRebuildRuntime },
    { rebuildRuntimeIsolation }, { composeDashboardApplication }] = await Promise.all([
    import("../../src/backend/runtime/build-id.js"),
    import("../../src/backend/app/bootstrap/secure-env-bootstrap.js"),
    import("../../src/backend/app/composition/runtime-composition.js"),
    import("../../src/backend/app/config/runtime-isolation.js"),
    import("../../src/backend/app/composition/dashboard/compose.js"),
  ]);
  captureBuildId();
  await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
    async runCli(admission, acceptDashboardAdmission, lifetime) {
      const { RuntimeLifetimeLock } = await import("../../src/backend/storage/admission/lifetime-lock.js");
      if (!(lifetime.lock instanceof RuntimeLifetimeLock)) throw new Error("docs-demo-launcher-lock-required");
      const lifetimeLock = lifetime.lock;
      await startRebuildRuntime({ args: ["dashboard"], isolation: rebuildRuntimeIsolation, stopSignal: lifetime.parentSignal,
        async dashboard(isolation, { frontend }) {
          const app = await composeDashboardApplication({ admission, isolation, frontend, lifetimeLock, onboardingDuo: demoDuo,
            workerProcess: { spawn() { throw new Error("docs-demo-worker-refused"); } } });
          acceptDashboardAdmission?.();
          return app;
        } });
    },
  });
}

async function demoResumeProof(origin: string): Promise<string> {
  const { bindDemoWorkspace, demoPorts, demoWorkspace } = await import("../seeds/docs-demo.js");
  const [{ docsDemoRegistryBinding }, { acquireEntrypointAdmission }, { acquireRuntimeLifetimeLock }, { createProfileVerifiers }] = await Promise.all([
    import("../../src/backend/app/composition/dashboard/runtime-contracts.js"),
    import("../../src/backend/storage/admission/bootstrap-admission.js"),
    import("../../src/backend/storage/admission/lifetime-lock.js"),
    import("../../src/backend/storage/configuration/verifier-store.js"),
  ]);
  const workspace = demoWorkspace();
  bindDemoWorkspace(workspace);
  const lock = await acquireRuntimeLifetimeLock(demoPorts.lockPort);
  try {
    const machine = acquireEntrypointAdmission(workspace, "shared", lock);
    try {
      const binding = docsDemoRegistryBinding(machine);
      if (binding === undefined) throw new Error("docs-demo-profile-invalid");
      return createProfileVerifiers(machine.stateRoot).issueResumeProof({ ...binding, origin });
    } finally { machine.release(); }
  } finally { await lock.close(); }
}

async function openDemoDashboard(): Promise<void> {
  const [{ demoCopy, demoPorts }, { runDevDashboard }, { resumeKey, stateRoute, waitForFrontend, copySigninLaunchOptions }, { chromium }] = await Promise.all([
    import("../seeds/docs-demo.js"), import("../dev/dashboard.js"), import("./copy-signin.js"), import("playwright"),
  ]);
  const origin = `http://127.0.0.1:${demoPorts.frontendPort}`;
  const proof = await demoResumeProof(origin);
  const ready = Promise.withResolvers<string>(), stopped = new AbortController(), signals = new EventEmitter();
  const finished = runDevDashboard({ profile: demoCopy, signals, copySignin: {
    backendEntry: fileURLToPath(import.meta.url), ready: ready.resolve, phone() {},
  } }).finally(() => { stopped.abort(); });
  const halt = () => { signals.emit("SIGTERM"); };
  process.on("SIGINT", halt);
  process.on("SIGTERM", halt);
  try {
    const nonce = await Promise.race([ready.promise, finished.then(() => { throw new Error("docs-demo-dashboard-stopped"); })]);
    await waitForFrontend(demoPorts.frontendPort, nonce, stopped.signal);
    const browser = await chromium.launch(copySigninLaunchOptions(false));
    try {
      const context = await browser.newContext({ viewport: null, serviceWorkers: "block" });
      await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto(`${origin}${stateRoute}`);
      await page.evaluate(({ origin, resumeKey, proof }) => {
        if (location.origin !== origin) throw new Error("docs-demo-frontend-not-owned");
        localStorage.setItem(resumeKey, proof);
      }, { origin, resumeKey, proof });
      await page.goto(origin);
      await Promise.race([page.waitForEvent("close", { timeout: 0 }), finished]);
    } finally { await browser.close(); }
  } finally {
    halt();
    try { process.exitCode = await finished; }
    finally { process.off("SIGINT", halt); process.off("SIGTERM", halt); }
  }
}

if (!args.success) {
  process.stderr.write("Usage: npm run profile:demo or npm run dashboard:demo\n");
  process.exitCode = 1;
} else {
  try { await main(args.data[0]); }
  catch (error) {
    process.stderr.write(`${error instanceof Error && /^docs-demo-[a-z-]+$/u.test(error.message) ? error.message : "docs-demo-command-failed"}\n`);
    process.exitCode = 1;
  }
}
