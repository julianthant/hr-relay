import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Arch, build, Platform } from "electron-builder";
import builder from "../../electron/electron-builder.json" with { type: "json" };
import project from "../../package.json" with { type: "json" };
import { prepareWindowsRuntime } from "./windows-runtime.js";

const output = resolve(import.meta.dirname, "../../dist/windows-package");
const setup = `Relay-${project.version}-win-x64-Setup.exe`;
const proof = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted"
  && process.env.GITHUB_JOB === "windows-setup"
  && process.env.GITHUB_EVENT_NAME === "push" && process.env.GITHUB_REF?.startsWith("refs/heads/task/") === true
  && process.env.GITHUB_WORKFLOW_REF === `julianthant/hr-relay/.github/workflows/development.yml@${process.env.GITHUB_REF}`;

async function packageWindows(stage: string): Promise<void> {
  const resources = join(stage, "resources");
  await prepareWindowsRuntime(resources);
  const artifacts = join(stage, "artifacts");
  await build({
    projectDir: join(resources, "app"),
    targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
    publish: "never",
    config: {
      appId: builder.appId, productName: builder.productName, publish: builder.publish,
      forceCodeSigning: !proof, electronVersion: project.devDependencies.electron,
      ...(proof ? { compression: "store" as const } : {}),
      extraMetadata: { name: builder.productName },
      directories: { output: artifacts }, files: ["main.mjs", "package.json"], asar: false,
      win: { requestedExecutionLevel: "asInvoker" },
      nsis: { artifactName: setup, oneClick: true, perMachine: false, packElevateHelper: false,
        differentialPackage: false, runAfterFinish: false },
      beforeBuild: () => false,
      afterPack: ({ appOutDir }) => {
        for (const name of ["node", "relay"]) {
          cpSync(join(resources, name), join(appOutDir, "resources", name), { recursive: true });
        }
      },
    },
  });
  const installers = readdirSync(artifacts).filter(name => name.toLowerCase().endsWith(".exe"));
  if (installers.length !== 1 || installers[0] !== setup) throw new Error("Expected one Windows x64 Setup");
  mkdirSync(output, { recursive: true });
  if (readdirSync(output).some(name => name !== setup)) throw new Error("Unexpected files in dist/windows-package");
  copyFileSync(join(artifacts, setup), join(output, setup));
}

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Build Relay Setup on Windows x64");
const stage = mkdtempSync(join(tmpdir(), "relay-package-"));
try {
  await packageWindows(stage);
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 5 });
}
