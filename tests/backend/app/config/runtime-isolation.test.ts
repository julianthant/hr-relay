import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os, { userInfo } from "node:os";
import { join,resolve,win32 } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { describe,it,vi } from "vitest";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { PREVIEW_FOLDER_MARKERS, previewViteCacheDirectory, reservePreviewFolders, validatePreviewRuntime } from "../../../../src/backend/app/config/launch-workspace.js";
import { defaultRuntimePaths } from "../../../../src/backend/app/config/runtime-paths.js";
import { runtimeProfiles, profileForDashboardPort } from "../../../../src/models/config/define-runtime-isolation.js";
import * as secrets from "../../../../src/models/config/secrets.js";
import { windowsLocalApplicationData } from "../../../../src/models/config/secrets.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { NativePathPickerRequestSchema } from "../../../../src/models/dashboard/native-path-picker.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../../../src/backend/storage/configuration/duo-signing.js";

describe("fixed application data", () => {
  it("uses OS identity and a fixed application name independently of cwd or HOME", () => {
    const workspace = process.platform === "win32"
      ? applicationDataWorkspace({ platform: "win32", localAppData: windowsLocalApplicationData() })
      : join(userInfo().homedir, "Library", "Application Support", "Relay");
    assert.equal(applicationDataWorkspace(), workspace);
    const paths = defaultRuntimePaths();
    assert.equal(paths.stateRoot, join(workspace, rebuildRuntimeIsolation.stateRoot));
    assert.equal(paths.artifactRoot, join(paths.stateRoot, "artifacts"));
    assert.equal(paths.browserProfileRoot, join(paths.stateRoot, "browsers"));
    assert.equal(paths.duoExtensionDir, resolve(import.meta.dirname, "../../../../fast-duo"));
    assert.notEqual(paths.stateRoot, resolve(rebuildRuntimeIsolation.stateRoot));
    assert.equal(applicationDataWorkspace({ platform: "linux", homeDirectory: "/isolated-home" }), "/isolated-home/Library/Application Support/Relay");
    assert.throws(() => applicationDataWorkspace({ platform: "linux", homeDirectory: "relative-home" }), /application-data-home-invalid/u);
  });
  it("keeps ordinary output folders separate from admitted authority", () => {
    const pair = { stateRoot: resolve("isolated-person"), artifactRoot: resolve("isolated-person/artifacts") };
    const reportsDir = resolve("chosen-reports");
    const resolved = resolveConfigWithProvenance({ paths: { reportsDir } }, { primaryDisplay: null }, undefined, pair);
    assert.equal(resolved.config.paths.reportsDir, reportsDir);
    assert.equal(resolved.config.paths.stateRoot, pair.stateRoot);
    assert.equal(resolved.config.paths.artifactRoot, pair.artifactRoot);
    assert.throws(() => resolveConfigWithProvenance({ paths: { stateRoot: reportsDir } }, { primaryDisplay: null }, undefined, pair));
    assert.throws(() => resolveConfigWithProvenance({ paths: { browserProfileRoot: reportsDir } }, { primaryDisplay: null }, undefined, pair), /fixed-person-browser-root-required/u);
    assert.equal(resolveConfigWithProvenance({ paths: { browserProfileRoot: join(pair.stateRoot, "browsers") } }, { primaryDisplay: null }, undefined, pair).config.paths.browserProfileRoot, join(pair.stateRoot, "browsers"));
  });
});

it.each(Object.values(runtimeProfiles).map(({ namespace }) => namespace))(
  "refuses the %s installed workspace and its children for a preview",
  namespace => {
    const workspace = join(applicationDataWorkspace(undefined, "production"), "..", namespace);
    const launch = { backendPort: 45100, lockPort: 45101, frontendPort: 45102 };
    for (const storeDirectory of [workspace, join(workspace, "preview")]) {
      assert.throws(() => validatePreviewRuntime({ ...launch, storeDirectory }), {
        name: "PreviewRuntimeRefusedError", field: "storeDirectory",
      });
    }
  },
);

it.skipIf(process.platform === "win32")("refuses a preview store that overlaps an installed workspace under the temporary directory", () => {
  const homeDirectory = mkdtempSync(join(realpathSync(os.tmpdir()), "relay-preview-home-"));
  try {
    const host = { platform: "linux", homeDirectory } as const;
    const inside = join(applicationDataWorkspace(host, "staging"), "preview"), beside = join(homeDirectory, "preview");
    mkdirSync(inside, { recursive: true });
    mkdirSync(beside);
    const launch = { backendPort: 45100, lockPort: 45101, frontendPort: 45102 };
    assert.throws(() => validatePreviewRuntime({ ...launch, storeDirectory: inside }, host), { name: "PreviewRuntimeRefusedError", field: "storeDirectory" });
    assert.throws(() => validatePreviewRuntime({ ...launch, storeDirectory: homeDirectory }, host), { name: "PreviewRuntimeRefusedError", field: "storeDirectory" });
    assert.equal(validatePreviewRuntime({ ...launch, storeDirectory: beside }, host).storeDirectory, beside);
  } finally {
    rmSync(homeDirectory, { recursive: true, force: true });
  }
});

const previewLaunch = { backendPort: 45100, lockPort: 45101, frontendPort: 45102 };

function refusesPreviewStore(storeDirectory: string, reason: string): void {
  assert.throws(() => validatePreviewRuntime({ ...previewLaunch, storeDirectory }), (error: unknown) =>
    error instanceof Error && error.name === "PreviewRuntimeRefusedError" && error.cause instanceof Error && error.cause.message === reason);
}

it.each([
  { kind: "preview store", marker: PREVIEW_FOLDER_MARKERS.store, selfAdmitted: true },
  { kind: "preview Vite cache", marker: PREVIEW_FOLDER_MARKERS.cache, selfAdmitted: false },
  { kind: "preview reservation", marker: PREVIEW_FOLDER_MARKERS.reservation, selfAdmitted: false },
  { kind: "disposable profile workspace", marker: DISPOSABLE_PROFILE_CLONE_MARKER, selfAdmitted: false },
])("admits a preview store by the $kind marker on itself and on every ancestor, under any temporary root", ({ marker, selfAdmitted }) => {
  const temporary = realpathSync(os.tmpdir());
  const owned = mkdtempSync(join(temporary, "relay-preview-owned-")), nestedRoot = join(owned, "deps"), inside = join(nestedRoot, "preview");
  const sibling = mkdtempSync(join(temporary, "relay-preview-sibling-")), ordinary = join(sibling, "preview");
  try {
    mkdirSync(inside, { recursive: true });
    mkdirSync(ordinary);
    writeFileSync(join(owned, marker), "", { mode: 0o600 });
    refusesPreviewStore(inside, "preview-store-inside-an-owned-folder");
    if (selfAdmitted) assert.equal(validatePreviewRuntime({ ...previewLaunch, storeDirectory: owned }).storeDirectory, owned);
    else refusesPreviewStore(owned, "preview-store-is-another-owned-folder");
    assert.equal(validatePreviewRuntime({ ...previewLaunch, storeDirectory: ordinary }).storeDirectory, ordinary);
    // A later launch may run with its temporary root inside the owned folder, or in an ordinary one.
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, nestedRoot);
    refusesPreviewStore(inside, "preview-store-inside-an-owned-folder");
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, sibling);
    assert.equal(validatePreviewRuntime({ ...previewLaunch, storeDirectory: ordinary }).storeDirectory, ordinary);
  } finally {
    vi.unstubAllEnvs();
    rmSync(owned, { recursive: true, force: true });
    rmSync(sibling, { recursive: true, force: true });
  }
});

it("refuses unmarked content in a preview store, keeps owned folders outside it and removes only folders its launch still marks", () => {
  const store = mkdtempSync(join(realpathSync(os.tmpdir()), "relay-preview-")), reservation = `${store}.preview-running`;
  const preview = { ...previewLaunch, storeDirectory: store }, nonce = `launch-${process.pid}`, cache = previewViteCacheDirectory(nonce);
  try {
    writeFileSync(join(store, "notes.txt"), "");
    refusesPreviewStore(store, "preview-store-holds-unmarked-content");
    rmSync(join(store, "notes.txt"));

    const release = reservePreviewFolders(validatePreviewRuntime(preview), nonce);
    assert.deepEqual(readdirSync(store), [PREVIEW_FOLDER_MARKERS.store]);
    assert.deepEqual([readdirSync(reservation), readdirSync(cache)], [[PREVIEW_FOLDER_MARKERS.reservation], [PREVIEW_FOLDER_MARKERS.cache]]);
    assert.throws(() => reservePreviewFolders(preview, "another-launch"), { name: "PreviewRuntimeRefusedError", field: "storeDirectory" });
    refusesPreviewStore(reservation, "preview-store-is-another-owned-folder");
    refusesPreviewStore(cache, "preview-store-is-another-owned-folder");

    writeFileSync(join(reservation, PREVIEW_FOLDER_MARKERS.reservation), "another-launch");
    release();
    assert.deepEqual([existsSync(cache), existsSync(reservation)], [false, true]);
    rmSync(reservation, { recursive: true });
    writeFileSync(join(store, "kept.txt"), "");
    reservePreviewFolders(validatePreviewRuntime(preview), nonce)();
    assert.deepEqual([existsSync(cache), existsSync(reservation), readdirSync(store).sort()], [false, false, [PREVIEW_FOLDER_MARKERS.store, "kept.txt"]]);
  } finally {
    for (const path of [store, reservation, cache]) rmSync(path, { recursive: true, force: true });
  }
});

it.each([false, true])("preserves the supplied store when cache creation fails (marked: %s)", marked => {
  const store = mkdtempSync(join(realpathSync(os.tmpdir()), "relay-preview-"));
  const preview = { ...previewLaunch, storeDirectory: store };
  const nonce = store, cache = previewViteCacheDirectory(nonce);
  const reservation = `${store}.preview-running`, marker = join(store, PREVIEW_FOLDER_MARKERS.store);
  try {
    if (marked) writeFileSync(marker, "original marker");
    mkdirSync(cache);
    assert.throws(() => reservePreviewFolders(validatePreviewRuntime(preview), nonce), {
      name: "PreviewRuntimeRefusedError", field: "launch",
    });
    assert.deepEqual(readdirSync(store), marked ? [PREVIEW_FOLDER_MARKERS.store] : []);
    if (marked) assert.equal(readFileSync(marker, "utf8"), "original marker");
    assert.deepEqual(readdirSync(cache), []);
    assert.equal(existsSync(reservation), false);
  } finally {
    for (const path of [store, cache, reservation]) rmSync(path, { recursive: true, force: true });
  }
});

describe("disposable profile startup", () => {
  it("resolves development backend paths inside the marked copy and forwards it to child bootstraps", async () => {
    const workspace = mkdtempSync(join(realpathSync(os.tmpdir()), "relay-upgrade-test-"));
    try {
      writeFileSync(join(workspace, DISPOSABLE_PROFILE_CLONE_MARKER), "", { mode: 0o600 });
      const scratch = join(workspace, "worker-scratch");
      mkdirSync(scratch, { mode: 0o700 });
      vi.stubEnv("RELAY_RUNTIME_PROFILE", "development");
      vi.stubEnv("RELAY_DISPOSABLE_PROFILE_WORKSPACE", workspace);
      // Backup inspection workers use their own temporary directory.
      for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, scratch);
      vi.resetModules();
      const runtime = await import("../../../../src/backend/app/config/runtime-isolation.js");
      const paths = await import("../../../../src/backend/app/config/runtime-paths.js");
      const { workerBootstrapEnvironment } = await import("../../../../src/models/config/secrets.js");
      assert.equal(runtime.applicationDataWorkspace(), workspace);
      assert.equal(paths.defaultRuntimePaths().stateRoot, join(workspace, ".tracker", "data"));
      assert.equal(paths.defaultRuntimePaths().artifactRoot, join(workspace, ".tracker", "data", "artifacts"));
      assert.equal(runtime.applicationDataWorkspace(undefined, "production"), applicationDataWorkspace(undefined, "production"));
      const child = workerBootstrapEnvironment();
      assert.equal(child.RELAY_DISPOSABLE_PROFILE_WORKSPACE, workspace);
      assert.equal(child.LOCALAPPDATA, windowsLocalApplicationData());
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("refuses the real development workspace at bootstrap", async () => {
    vi.stubEnv("RELAY_RUNTIME_PROFILE", "development");
    vi.stubEnv("RELAY_DISPOSABLE_PROFILE_WORKSPACE", applicationDataWorkspace(undefined, "development"));
    vi.resetModules();
    try {
      await assert.rejects(import("../../../../src/backend/app/config/runtime-isolation.js"), (error: unknown) =>
        error instanceof Error && error.message === "disposable-profile-workspace-refused"
        && error.cause instanceof Error && error.cause.message === "disposable-profile-overlaps-installed-profile");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  for (const [profile, marked] of [["production", true], ["development", false]] as const) {
    it(`refuses a ${marked ? "marked" : "unmarked"} temporary workspace for ${profile}`, async () => {
      const workspace = mkdtempSync(join(realpathSync(os.tmpdir()), "relay-upgrade-test-"));
      try {
        if (marked) writeFileSync(join(workspace, DISPOSABLE_PROFILE_CLONE_MARKER), "", { mode: 0o600 });
        vi.stubEnv("RELAY_RUNTIME_PROFILE", profile);
        vi.stubEnv("RELAY_DISPOSABLE_PROFILE_WORKSPACE", workspace);
        vi.resetModules();
        await assert.rejects(import("../../../../src/backend/app/config/runtime-isolation.js"), /disposable-profile-workspace-refused/u);
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
        rmSync(workspace, { recursive: true, force: true });
      }
    });
  }
});

it("refuses authority folders at the native-picker boundary", () => {
  for (const field of ["paths.stateRoot", "paths.artifactRoot", "paths.browserProfileRoot"]) {
    assert.equal(NativePathPickerRequestSchema.safeParse({ field }).success, false);
  }
  for (const field of ["paths.onboardingDocsDir", "paths.downloadsDir", "paths.reportsDir"]) {
    assert.equal(NativePathPickerRequestSchema.safeParse({ field }).success, true);
  }
});

it("selects the Windows LOCALAPPDATA container instead of the OS home", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform"); assert.ok(platform);
  const identity = userInfo();
  vi.spyOn(os, "userInfo").mockReturnValue({ ...identity, homedir: "/synthetic-home" });
  vi.stubEnv("LOCALAPPDATA", "C:\\Users\\example Operator\\AppData\\Local");
  syncBuiltinESMExports();
  let workspace: string;
  let homeReads: number;
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    workspace = applicationDataWorkspace();
    homeReads = vi.mocked(os.userInfo).mock.calls.length;
  } finally { Object.defineProperty(process, "platform", platform); vi.restoreAllMocks(); vi.unstubAllEnvs(); syncBuiltinESMExports(); }
  assert.equal(homeReads, 0);
  assert.equal(workspace, "C:\\Users\\example Operator\\AppData\\Local\\Relay");
});

function assertWorkspaceRefused(localAppData: string | undefined): void {
  assert.throws(() => applicationDataWorkspace({ platform: "win32", localAppData }), error => {
    assert.ok(error instanceof Error);
    assert.equal(error.name, "ApplicationDataWorkspaceRefusedError");
    assert.equal(Reflect.get(error, "code"), "APPLICATION_DATA_WORKSPACE_REFUSED");
    assert.equal(Reflect.get(error, "reason"), localAppData === undefined ? "missing-local-appdata" : "invalid-local-appdata");
    assert.equal(error.message, ERROR_CATALOG.APPLICATION_DATA_WORKSPACE_REFUSED.text);
    return true;
  });
}

it("keeps macOS and other POSIX home-derived containers unchanged", () => {
  for (const platform of ["darwin", "linux"] as const) {
    assert.equal(applicationDataWorkspace({ platform, homeDirectory: "/Users/example Operator" }), "/Users/example Operator/Library/Application Support/Relay");
    for (const homeDirectory of ["relative", "", "/Users/example/../other", "/Users/example/", "/Users//synthetic"]) {
      assert.throws(() => applicationDataWorkspace({ platform, homeDirectory }), error => {
        assert.ok(error instanceof Error); assert.equal(error.message, "application-data-home-invalid"); return true;
      });
    }
  }
});

it("reads only the POSIX home authority on a POSIX host", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform"); assert.ok(platform);
  const identity = userInfo();
  vi.spyOn(os, "userInfo").mockReturnValue({ ...identity, homedir: "/synthetic-home" });
  const local = vi.spyOn(secrets, "windowsLocalApplicationData").mockImplementation(() => { throw new Error("Windows-authority-read-on-POSIX"); });
  syncBuiltinESMExports();
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    assert.equal(applicationDataWorkspace(), "/synthetic-home/Library/Application Support/Relay");
    assert.equal(local.mock.calls.length, 0);
  } finally { Object.defineProperty(process, "platform", platform); vi.restoreAllMocks(); syncBuiltinESMExports(); }
});

it("keeps the inner authority layout inside a canonical local Windows container", () => {
  for (const localAppData of [String.raw`C:\Users\example Operator\AppData\Local`, String.raw`D:\Owned Simulation\app-data`, String.raw`c:\Users\exampleé\AppData\Local`]) {
    const workspace = applicationDataWorkspace({ platform: "win32", localAppData });
    assert.equal(workspace, `${localAppData}\\Relay`);
    assert.equal(win32.join(workspace, ".tracker", "control"), `${workspace}\\.tracker\\control`);
    assert.equal(win32.join(workspace, rebuildRuntimeIsolation.stateRoot), `${workspace}\\.tracker\\data`);
  }
});

it("refuses missing LOCALAPPDATA without a home or cwd fallback", () => { assertWorkspaceRefused(undefined); });

const windowsFixtureUsers = String.raw`C:\Users`;
for (const localAppData of ["", " ", "relative", "C:relative", "C:", "\\relative", "C:\\", "C:/Users/example/AppData/Local",
  String.raw`\\server\share\Local`, String.raw`\\?\C:\Local`, String.raw`\\.\C:\Local`, String.raw`\??\C:\Local`,
  String.raw`C:\Users\example\..\Local`, String.raw`C:\Users\example\.\Local`, String.raw`C:\Users\\example\Local`,
  "C:\\Users\\example\\Local\\", String.raw`C:\Users\example\Local.`, String.raw`C:\Users\example\Local `,
  String.raw`C:\Users\ operator\Local`, String.raw`C:\Users\example:stream\Local`, String.raw`C:\Users\example?ator\Local`,
  "C:\\Users\\example\u0000ator\\Local", "C:\\Users\\example\u001fator\\Local",
  String.raw`${windowsFixtureUsers}\NUL\Local`, String.raw`${windowsFixtureUsers}\NUL.txt\Local`, String.raw`${windowsFixtureUsers}\CON .txt\Local`,
  String.raw`${windowsFixtureUsers}\COM1\Local`, String.raw`${windowsFixtureUsers}\LPT¹.txt\Local`]) {
  it(`refuses noncanonical Windows authority ${JSON.stringify(localAppData)}`, () => { assertWorkspaceRefused(localAppData); });
}

for (const localAppData of [undefined, ""] as const) {
  it(`refuses the default Windows host when LOCALAPPDATA is ${localAppData === undefined ? "missing" : "empty"}`, () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform"); assert.ok(platform);
    const identity = userInfo();
    const home = vi.spyOn(os, "userInfo").mockReturnValue({ ...identity, homedir: "/synthetic-fallback-home" });
    vi.stubEnv("LOCALAPPDATA", localAppData); syncBuiltinESMExports();
    try {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      assert.throws(() => applicationDataWorkspace(), error => {
        assert.ok(error instanceof Error);
        assert.equal(Reflect.get(error, "code"), "APPLICATION_DATA_WORKSPACE_REFUSED");
        assert.equal(error.message, ERROR_CATALOG.APPLICATION_DATA_WORKSPACE_REFUSED.text);
        return true;
      });
      assert.equal(home.mock.calls.length, 0);
    } finally { Object.defineProperty(process, "platform", platform); vi.restoreAllMocks(); vi.unstubAllEnvs(); syncBuiltinESMExports(); }
  });
}

it("does not resolve host workspace authority for an admitted Windows worker pair", () => {
  const pair = { stateRoot: resolve("synthetic-admitted-state"), artifactRoot: resolve("synthetic-admitted-state/artifacts") };
  const settings = { paths: { reportsDir: resolve("synthetic-chosen-reports") } };
  const baseline = resolveConfigWithProvenance(settings, { primaryDisplay: null }, undefined, pair);
  const platform = Object.getOwnPropertyDescriptor(process, "platform"); assert.ok(platform);
  const local = vi.spyOn(secrets, "windowsLocalApplicationData").mockImplementation(() => { throw new Error("unexpected-host-workspace-read"); });
  vi.stubEnv("LOCALAPPDATA", undefined);
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const observed = resolveConfigWithProvenance(settings, { primaryDisplay: null }, undefined, pair);
    assert.deepEqual(observed, baseline);
    assert.equal(observed.config.paths.stateRoot, pair.stateRoot);
    assert.equal(observed.config.paths.artifactRoot, pair.artifactRoot);
    assert.equal(observed.provenance["paths.reportsDir"], "settings");
    assert.equal(observed.provenance["paths.stateRoot"], "default");
    assert.equal(local.mock.calls.length, 0);
  } finally { Object.defineProperty(process, "platform", platform); vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

it("observes the host authority once when deriving unadmitted default paths", () => {
  const identity = userInfo();
  const home = vi.spyOn(os, "userInfo").mockReturnValue(identity);
  const local = vi.spyOn(secrets, "windowsLocalApplicationData").mockReturnValue(String.raw`C:\Users\example Operator\AppData\Local`);
  syncBuiltinESMExports();
  try {
    defaultRuntimePaths();
    assert.equal(home.mock.calls.length, process.platform === "win32" ? 0 : 1);
    assert.equal(local.mock.calls.length, process.platform === "win32" ? 1 : 0);
  } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); }
});

it("keeps each installation, credential namespace and listener on its approved profile", () => {
  for (const [profile, folder, backend, frontend, lock, launcher] of [
    ["production", "Relay", 3938, 5174, 3939, 3944],
    ["staging", "Relay-staging", 3941, 5175, 3942, 3945],
    ["development", "Relay-development", 3940, 5176, 3943, 3946],
  ] as const) {
    assert.deepEqual(runtimeProfiles[profile], { backendPort: backend, frontendPort: frontend, lockPort: lock, launcherLockPort: launcher, namespace: folder });
    assert.equal(profileForDashboardPort(String(backend)), profile);
    assert.equal(profileForDashboardPort(String(frontend)), profile);
    assert.equal(profileForDashboardPort(String(lock)), undefined);
    assert.equal(applicationDataWorkspace({ platform: "darwin", homeDirectory: "/fixture" }, profile), `/fixture/Library/Application Support/${folder}`);
    assert.equal(applicationDataWorkspace({ platform: "win32", localAppData: "C:\\Fixture" }, profile), `C:\\Fixture\\${folder}`);
    assert.equal(secrets.readRuntimeProfile(secrets.workerBootstrapEnvironment({ RELAY_RUNTIME_PROFILE: profile })), profile);
  }
  assert.equal(secrets.readRuntimeProfile({}), "production");
  for (const invalid of ["", "prod", "../Relay"]) assert.throws(() => secrets.workerBootstrapEnvironment({ RELAY_RUNTIME_PROFILE: invalid }));
});
