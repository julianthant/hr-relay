import { once } from "node:events";
import { scaledMs } from "../../support/time-scale.js";
import { fileURLToPath } from "node:url";
import { startOwnedChild } from "../../support/helpers/owned-child.js";
import { expect, it, vi } from "vitest";

it.each(["0", "201"])("rejects %s editor samples before opening a profile copy", async runs => {
  const entry = new URL("../../../scripts/bench/settings-editor.ts", import.meta.url);
  let stderr = "";
  let closed: Promise<unknown[]> | undefined;
  await expect(startOwnedChild({
    command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(entry), "development", "--runs", runs],
    readyMs: scaledMs(30_000),
    stopMs: 500,
    async ready(child) {
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      closed = once(child, "close");
      await closed;
    },
    async release() {
      await closed;
    },
  })).rejects.toMatchObject({ name: "ChildExitError", exitCode: 1 });
  expect(stderr).toContain("ZodError");
});

it("reports only measured editor reads and closes the copy in ownership order", async () => {
  const events: string[] = [];
  const close = (name: string) => () => { events.push(name); };
  vi.doMock("../../../scripts/bench/profile-clone.js", () => ({
    runReadBenchOnClone: (_profile: string, _entry: string, run: (path: string) => Promise<void>) => run("copy"),
  }));
  vi.doMock("../../../scripts/bench/profile-launch.js", () => ({ benchGit: () => "fixture" }));
  vi.doMock("../../../src/backend/app/host/primary-display.js", () => ({ probePrimaryDisplay: vi.fn() }));
  vi.doMock("../../../src/models/config/secrets.js", () => ({ RUNTIME_PROFILE_ENV: "RELAY_RUNTIME_PROFILE", hostAwareResolutionEnvironment: () => ({}) }));
  vi.doMock("../../../src/models/config/host-display.js", () => ({ hostConfigFacts: () => ({}) }));
  vi.doMock("../../../src/backend/storage/admission/lifetime-lock.js", () => ({ acquireRuntimeLifetimeLock: () => ({ close: close("lock") }) }));
  vi.doMock("../../../scripts/bench/bench-store.js", () => ({
    benchAdmission: () => ({ stateRoot: "copy", readProfileRegistry: () => ({ activeProfileId: "fixture" }), release: close("admission") }),
  }));
  vi.doMock("../../../src/backend/app/composition/profile-runtime.js", () => ({ composeProfileRuntime: () => ({
    storage: { session: { openInstallationPerson: () => ({ state: "active" }) }, selectedContext: () => ({ credentials: { read: close("read") } }) },
    logout: { close: close("logout") },
  }) }));
  vi.doMock("../../../src/backend/app/composition/dashboard/runtime-resources.js", () => ({ createComposedDashboardReadHost: () => ({ close: close("lanes") }) }));
  vi.doMock("../../../src/backend/runtime/settings/settings-runtime.js", () => ({ activeSettingsRuntimeIdentity: vi.fn() }));
  vi.doMock("../../../src/backend/runs/queries/settings-editor.js", () => ({ buildSettingsEditor: close("build") }));
  vi.doMock("../../../src/backend/app/composition/dashboard/settings.js", () => ({
    composeSettings: ({ credentials, buildEditor }: { credentials: { read(): void }; buildEditor: () => void }) => ({
      editable: () => {
        credentials.read();
        buildEditor();
      },
    }),
  }));
  const argv = process.argv;
  vi.stubEnv("RELAY_RUNTIME_PROFILE", "development");
  vi.spyOn(process, "threadCpuUsage").mockReturnValue({ user: 2000, system: 0 });
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    process.argv = [process.execPath, fileURLToPath(new URL("../../../scripts/bench/settings-editor.ts", import.meta.url)), "development", "--runs", "2"];
    await import("../../../scripts/bench/settings-editor.js");
    const report: unknown = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    expect(report).toMatchObject({ profile: "development", gate: { measure: "buildCpuMs", limitMs: 5, everySampleBuilt: true, pass: true },
      buildCpuMs: { p50: 2, p95: 2, max: 2 }, samples: [{ protectedReadCpuMs: 2 }, { protectedReadCpuMs: 2 }] });
    expect(events).toEqual(["read", "build", "read", "build", "read", "build", "lanes", "logout", "admission", "lock"]);
  } finally {
    process.argv = argv;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
