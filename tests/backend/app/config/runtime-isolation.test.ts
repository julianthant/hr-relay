import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os, { userInfo } from "node:os";
import { join,resolve,win32 } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { describe,it,vi } from "vitest";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { branchProfilesRoot, currentApplicationDataHostFacts, SEEDED_FOLDER_MARKERS, seededViteCacheDirectory, reserveSeededFolders, validateSeededLaunch } from "../../../../src/backend/app/config/launch-workspace.js";
import { defaultRuntimePaths } from "../../../../src/backend/app/config/runtime-paths.js";
import * as windowsData from "../../../../src/backend/app/config/windows-local-data.js";
import { runtimeProfiles } from "../../../../src/models/config/define-runtime-isolation.js";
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
  "refuses the %s installed workspace and its children for a seeded launch",
  namespace => {
    const workspace = join(applicationDataWorkspace(undefined, "production"), "..", namespace);
    const launch = { backendPort: 45100, lockPort: 45101, frontendPort: 45102 };
    for (const storeDirectory of [workspace, join(workspace, "seeded")]) {
      assert.throws(() => validateSeededLaunch({ ...launch, storeDirectory }), {
        name: "SeededLaunchRefusedError", field: "storeDirectory",
      });
    }
  },
);

it.skipIf(process.platform === "win32")("refuses a seeded store that overlaps an installed workspace under the temporary directory", () => {
  const homeDirectory = mkdtempSync(join(realpathSync(os.tmpdir()), "relay-seeded-home-"));
  try {
    const host = { platform: "linux", homeDirectory } as const;
    const inside = join(applicationDataWorkspace(host, "staging"), "seeded"), beside = join(homeDirectory, "seeded");
    mkdirSync(inside, { recursive: true });
    mkdirSync(beside);
    const launch = { backendPort: 45100, lockPort: 45101, frontendPort: 45102 };
    assert.throws(() => validateSeededLaunch({ ...launch, storeDirectory: inside }, host), { name: "SeededLaunchRefusedError", field: "storeDirectory" });
    assert.throws(() => validateSeededLaunch({ ...launch, storeDirectory: homeDirectory }, host), { name: "SeededLaunchRefusedError", field: "storeDirectory" });
    assert.equal(validateSeededLaunch({ ...launch, storeDirectory: beside }, host).storeDirectory, beside);
  } finally {
    rmSync(homeDirectory, { recursive: true, force: true });
  }
});

const seededLaunch = { backendPort: 45100, lockPort: 45101, frontendPort: 45102 };

function refusesSeededStore(storeDirectory: string, reason: string): void {
  assert.throws(() => validateSeededLaunch({ ...seededLaunch, storeDirectory }), (error: unknown) =>
    error instanceof Error && error.name === "SeededLaunchRefusedError" && error.cause instanceof Error && error.cause.message === reason);
}

it.each([
  { kind: "seeded store", marker: SEEDED_FOLDER_MARKERS.store, selfAdmitted: true },
  { kind: "seeded Vite cache", marker: SEEDED_FOLDER_MARKERS.cache, selfAdmitted: false },
  { kind: "seeded reservation", marker: SEEDED_FOLDER_MARKERS.reservation, selfAdmitted: false },
  { kind: "disposable profile workspace", marker: DISPOSABLE_PROFILE_CLONE_MARKER, selfAdmitted: false },
])("admits a seeded store by the $kind marker on itself and on every ancestor, under any temporary root", ({ marker, selfAdmitted }) => {
  const temporary = realpathSync(os.tmpdir());
  const owned = mkdtempSync(join(temporary, "relay-seeded-owned-")), nestedRoot = join(owned, "deps"), inside = join(nestedRoot, "seeded");
  const sibling = mkdtempSync(join(temporary, "relay-seeded-sibling-")), ordinary = join(sibling, "seeded");
  try {
    mkdirSync(inside, { recursive: true });
    mkdirSync(ordinary);
    writeFileSync(join(owned, marker), "", { mode: 0o600 });
    refusesSeededStore(inside, "seeded-store-inside-an-owned-folder");
    if (selfAdmitted) assert.equal(validateSeededLaunch({ ...seededLaunch, storeDirectory: owned }).storeDirectory, owned);
    else refusesSeededStore(owned, "seeded-store-is-another-owned-folder");
    assert.equal(validateSeededLaunch({ ...seededLaunch, storeDirectory: ordinary }).storeDirectory, ordinary);
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, nestedRoot);
    refusesSeededStore(inside, "seeded-store-inside-an-owned-folder");
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, sibling);
    assert.equal(validateSeededLaunch({ ...seededLaunch, storeDirectory: ordinary }).storeDirectory, ordinary);
  } finally {
    vi.unstubAllEnvs();
    rmSync(owned, { recursive: true, force: true });
    rmSync(sibling, { recursive: true, force: true });
  }
});

it("refuses unmarked content in a seeded store, keeps owned folders outside it and removes only folders its launch still marks", () => {
  const store = mkdtempSync(join(realpathSync(os.tmpdir()), "relay-seeded-")), reservation = `${store}.seeded-running`;
  const seeded = { ...seededLaunch, storeDirectory: store }, nonce = `launch-${process.pid}`, cache = seededViteCacheDirectory(nonce);
  try {
    writeFileSync(join(store, "notes.txt"), "");
    refusesSeededStore(store, "seeded-store-holds-unmarked-content");
    rmSync(join(store, "notes.txt"));

    const release = reserveSeededFolders(validateSeededLaunch(seeded), nonce);
    assert.deepEqual(readdirSync(store), [SEEDED_FOLDER_MARKERS.store]);
    assert.deepEqual([readdirSync(reservation), readdirSync(cache)], [[SEEDED_FOLDER_MARKERS.reservation], [SEEDED_FOLDER_MARKERS.cache]]);
    assert.throws(() => reserveSeededFolders(seeded, "another-launch"), { name: "SeededLaunchRefusedError", field: "storeDirectory" });
    refusesSeededStore(reservation, "seeded-store-is-another-owned-folder");
    refusesSeededStore(cache, "seeded-store-is-another-owned-folder");

    writeFileSync(join(reservation, SEEDED_FOLDER_MARKERS.reservation), "another-launch");
    release();
    assert.deepEqual([existsSync(cache), existsSync(reservation)], [false, true]);
    rmSync(reservation, { recursive: true });
    writeFileSync(join(store, "kept.txt"), "");
    reserveSeededFolders(validateSeededLaunch(seeded), nonce)();
    assert.deepEqual([existsSync(cache), existsSync(reservation), readdirSync(store).sort()], [false, false, [SEEDED_FOLDER_MARKERS.store, "kept.txt"]]);
  } finally {
    for (const path of [store, reservation, cache]) rmSync(path, { recursive: true, force: true });
  }
});

it.each([false, true])("preserves the supplied store when cache creation fails (marked: %s)", marked => {
  const store = mkdtempSync(join(realpathSync(os.tmpdir()), "relay-seeded-"));
  const seeded = { ...seededLaunch, storeDirectory: store };
  const nonce = store, cache = seededViteCacheDirectory(nonce);
  const reservation = `${store}.seeded-running`, marker = join(store, SEEDED_FOLDER_MARKERS.store);
  try {
    if (marked) writeFileSync(marker, "original marker");
    mkdirSync(cache);
    assert.throws(() => reserveSeededFolders(validateSeededLaunch(seeded), nonce), {
      name: "SeededLaunchRefusedError", field: "launch",
    });
    assert.deepEqual(readdirSync(store), marked ? [SEEDED_FOLDER_MARKERS.store] : []);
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

  it.each([
    ["development", applicationDataWorkspace(undefined, "development")],
    ["branch", join(branchProfilesRoot(currentApplicationDataHostFacts()), "branch-example")],
  ] as const)("refuses the real %s workspace at bootstrap", async (_, path) => {
    vi.stubEnv("RELAY_RUNTIME_PROFILE", "development");
    vi.stubEnv("RELAY_DISPOSABLE_PROFILE_WORKSPACE", path);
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
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(platform);
  const identity = userInfo();
  vi.spyOn(os, "userInfo").mockReturnValue({ ...identity, homedir: "/synthetic-home" });
  vi.stubEnv("LOCALAPPDATA", "C:\\Users\\example Operator\\AppData\\Local");
  syncBuiltinESMExports();
  let workspace: string;
  let homeReads: number;
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const check = windowsData.existingWindowsLocalFolder;
    const drive = vi.fn((root: string) => root === "C:\\");
    vi.spyOn(windowsData, "existingWindowsLocalFolder").mockImplementation(path => check(path, { localDrive: drive, resolveFolder: local => local }));
    workspace = applicationDataWorkspace();
    assert.deepEqual(drive.mock.calls, [["C:\\"]]);
    homeReads = vi.mocked(os.userInfo).mock.calls.length;
  } finally {
    Object.defineProperty(process, "platform", platform);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    syncBuiltinESMExports();
  }
  assert.equal(homeReads, 0);
  assert.equal(workspace, "C:\\Users\\example Operator\\AppData\\Local\\Relay");
});

it("refuses a Windows application data folder on a nonlocal drive", () => {
  const drive = vi.fn((root: string) => root !== "Z:\\");
  const resolveFolder = vi.fn((local: string) => local);
  assert.equal(windowsData.existingWindowsLocalFolder("Z:\\Local", { localDrive: drive, resolveFolder }), false);
  assert.deepEqual(drive.mock.calls, [["Z:\\"]]);
  assert.equal(resolveFolder.mock.calls.length, 0);
});

it("rejects an alias for a development data folder even when both drives are local", () => {
  const options = { localDrive: () => true, resolveFolder: () => "D:\\Local" };
  assert.equal(windowsData.existingWindowsLocalFolder("C:\\Local", options), true);
  assert.equal(windowsData.existingWindowsLocalFolder("C:\\Local", { ...options, exact: true }), false);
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
    assert.equal(applicationDataWorkspace({ platform: "darwin", homeDirectory: "/fixture" }, profile), `/fixture/Library/Application Support/${folder}`);
    assert.equal(applicationDataWorkspace({ platform: "win32", localAppData: "C:\\Fixture" }, profile), `C:\\Fixture\\${folder}`);
    assert.equal(secrets.readRuntimeProfile(secrets.workerBootstrapEnvironment({ RELAY_RUNTIME_PROFILE: profile })), profile);
  }
  assert.equal(secrets.readRuntimeProfile({}), "production");
  for (const invalid of ["", "prod", "../Relay"]) assert.throws(() => secrets.workerBootstrapEnvironment({ RELAY_RUNTIME_PROFILE: invalid }));
});
