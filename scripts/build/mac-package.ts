import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { Arch, build as buildApp, Platform } from "electron-builder";
import { build as bundle } from "esbuild";
import builderConfig from "../../electron/electron-builder.json" with { type: "json" };
import project from "../../package.json" with { type: "json" };
import { assertDashboardBuildCurrent } from "../../src/backend/app/composition/dashboard/build-identity.js";
import { workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { buildBackend } from "./backend.js";

const root = realpathSync(resolve(import.meta.dirname, "../.."));
const output = join(root, "dist", "mac-package");
const nodeVersion = "26.13.1";
const targets = {
  arm64: { builder: Arch.arm64, macho: "arm64", playwright: "mac14-arm64", nodeSha256: "aec2514ea1ceb2ba52455e9ec65986f6749a06dd759e5db2a72e6889668c9735" },
  x64: { builder: Arch.x64, macho: "x86_64", playwright: "mac14", nodeSha256: "82bb96078a24ca50b9c9a38f2379e6be6d87171fcd400fc14c8934b3bce96e2f" },
} as const;
type MacArch = keyof typeof targets;

function command(file: string, args: readonly string[], env?: NodeJS.ProcessEnv): void {
  execFileSync(file, args, { cwd: root, env, stdio: "inherit" });
}

function copyTrackedRuntime(runtime: string): void {
  // The dashboard verifies the same source inputs at startup. Keep private local config out.
  const files = execFileSync("git", ["ls-files", "-z", "--", "src", "fast-duo/src", "fast-duo/*-manifest.json",
    "fast-duo/LICENSE", "fast-duo/THIRD_PARTY_NOTICES.md", "config/dashboard-workflow-sources.json", "config/test-data.json",
    "tests/support/fixtures/documents/synthetic-sample.pdf", "package.json", "package-lock.json", "tsconfig.json",
    "vite.dashboard.config.ts"], { cwd: root, encoding: "utf8" });
  for (const file of files.split("\0").filter(Boolean)) {
    const source = join(root, file);
    const destination = join(runtime, file);
    if (realpathSync(source) !== source || !statSync(source).isFile()) throw new Error(`Unsafe package input: ${file}`);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
  const distDir = join(runtime, "dist", "dashboard");
  cpSync(join(root, "dist", "dashboard"), distDir, { recursive: true });
  assertDashboardBuildCurrent({ repoRoot: runtime, distDir });
}

function installNode(stage: string, destination: string, arch: MacArch): void {
  const distribution = `node-v${nodeVersion}-darwin-${arch}`;
  const archive = join(stage, `${distribution}.tar.gz`);
  command("curl", ["--fail", "--silent", "--show-error", "--location", "--output", archive,
    `https://nodejs.org/dist/v${nodeVersion}/${distribution}.tar.gz`]);
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (digest !== targets[arch].nodeSha256) throw new Error(`Node ${nodeVersion} ${arch} checksum mismatch`);
  mkdirSync(destination, { recursive: true });
  command("tar", ["-xzf", archive, "-C", destination, "--strip-components", "1", `${distribution}/bin/node`, `${distribution}/LICENSE`]);
}

function installRuntimeDependencies(runtime: string, arch: MacArch): void {
  command("npm", ["ci", "--prefix", runtime, "--omit=dev", "--ignore-scripts", "--os=darwin", `--cpu=${arch}`, "--no-audit", "--no-fund"]);
  const env = { ...workerBootstrapEnvironment(), PLAYWRIGHT_BROWSERS_PATH: "0", PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: targets[arch].playwright };
  command(process.execPath, [join(runtime, "node_modules", "playwright", "cli.js"), "install", "--no-shell", "chromium"], env);
  const browsers = join(runtime, "node_modules", "playwright-core", ".local-browsers");
  rmSync(join(browsers, ".links"), { recursive: true });
  for (const pattern of [
    `@napi-rs/keyring-darwin-${arch}/*.node`,
    `@koromix/koffi-darwin-${arch}/**/*.node`,
    `@napi-rs/canvas-darwin-${arch}/*.node`,
    `playwright-core/.local-browsers/chromium-*/chrome-mac-${arch}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  ]) {
    const matches = globSync(pattern, { cwd: join(runtime, "node_modules") });
    if (matches.length !== 1) throw new Error(`Expected one ${arch} package binary matching ${pattern}, got ${matches.length}`);
    const binary = execFileSync("lipo", ["-archs", join(runtime, "node_modules", matches[0])], { encoding: "utf8" }).trim();
    if (binary !== targets[arch].macho) throw new Error(`Package binary ${matches[0]} has architecture ${binary}, expected ${targets[arch].macho}`);
  }
}

async function packageMac(arch: MacArch): Promise<void> {
  const stage = mkdtempSync(join(output, `stage-${arch}-`));
  const cleanStage = () => rm(stage, { recursive: true, force: true, maxRetries: 5 });
  try {
    const shell = join(stage, "shell");
    const runtime = join(stage, "relay");
    const node = join(stage, "node");
    mkdirSync(shell);
    writeFileSync(join(shell, "package.json"), JSON.stringify({ name: project.name, version: project.version,
      description: "Relay dashboard", main: "main.mjs", type: "module", license: project.license }));
    copyFileSync(join(root, "LICENSE"), join(shell, "LICENSE"));
    const shellBundle = { bundle: true, platform: "node", format: "esm", target: "node24" } as const;
    await bundle({ ...shellBundle, entryPoints: [join(root, "electron", "main.ts")], outfile: join(shell, "main.mjs"), external: ["electron"] });
    await bundle({ ...shellBundle, outfile: join(shell, "mac-installer.mjs"), stdin: { resolveDir: root, contents: `
      import { text } from "node:stream/consumers";
      import { MacUpdateLaunchSchema, runMacInstaller } from "./electron/update/mac-installer.js";
      try { await runMacInstaller(MacUpdateLaunchSchema.parse(JSON.parse(await text(process.stdin)))); }
      catch (error) { process.stderr.write(\`Mac update failed: \${String(error)}\\n\`); process.exitCode = 1; }
    ` } });
    copyTrackedRuntime(runtime);
    await buildBackend(join(runtime, "dist", "backend"), undefined, undefined, undefined, runtime);
    installNode(stage, node, arch);
    installRuntimeDependencies(runtime, arch);
    await buildApp({
      projectDir: shell,
      targets: Platform.MAC.createTarget(["dmg", "zip"], targets[arch].builder),
      publish: "never",
      config: { ...structuredClone(builderConfig), electronVersion: project.devDependencies.electron, directories: { output },
        beforeBuild: () => false,
        afterPack: ({ appOutDir }) => {
          // Builder's file rules omit node_modules from extraResources, including the browser cache.
          const resources = join(appOutDir, "Relay.app", "Contents", "Resources");
          command("ditto", [runtime, join(resources, "relay")]);
          command("ditto", [node, join(resources, "node")]);
        } },
    });
  } catch (error) {
    await cleanStage().catch(cleanupError => {
      throw new AggregateError([error, cleanupError], `Failed to build and clean up the ${arch} macOS package`, { cause: error });
    });
    throw error;
  }
  await cleanStage();
}

if (process.platform !== "darwin") throw new Error("Relay macOS packages must be built on macOS");
const requested = process.argv.slice(2);
const arch = requested[0];
if (requested.length > 1 || (arch !== undefined && arch !== "arm64" && arch !== "x64")) {
  throw new Error("Usage: npm run app:package:mac -- [arm64|x64]");
}
const architectures: readonly MacArch[] = arch === undefined ? ["arm64", "x64"] : [arch];
mkdirSync(output, { recursive: true });
command("npm", ["run", "web:build"]);
// shortcut: the pinned signer opens files concurrently, remove this when its scanner bounds file opens.
const signerHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "fs" && context.parentURL?.endsWith("/node_modules/isbinaryfile/lib/index.js")) {
      return nextResolve("graceful-fs", context);
    }
    return nextResolve(specifier, context);
  },
});
try {
  for (const target of architectures) await packageMac(target);
} finally {
  signerHooks.deregister();
}
