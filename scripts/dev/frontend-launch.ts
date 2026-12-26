import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { BranchLaunch } from "../../src/backend/app/config/branch-registry.js";
import { currentApplicationDataHostFacts, installedApplicationDataWorkspace } from "../../src/backend/app/config/launch-workspace.js";
import { DASHBOARD_FRONTEND_HOST } from "../../src/backend/transports/http/frontend-owner.js";
import { runtimeProfiles, type RuntimeProfile, type SeededLaunch } from "../../src/models/config/define-runtime-isolation.js";

const VitePackageSchema = z.object({ bin: z.object({ vite: z.string().min(1) }) });
const ElectronProgramSchema = z.string().min(1);

type WindowTarget = Readonly<{ profile: RuntimeProfile; branch?: BranchLaunch; seeded?: SeededLaunch }>;

export function viteLaunchArgs(root: string): readonly string[] {
  const viteRoot = join(root, "node_modules", "vite");
  const { bin } = VitePackageSchema.parse(JSON.parse(readFileSync(join(viteRoot, "package.json"), "utf8")));
  return [join(viteRoot, bin.vite), "--config", "vite.dashboard.config.ts"];
}

function windowDataDirectory({ profile, branch, seeded }: WindowTarget): string {
  if (seeded !== undefined) return `${seeded.storeDirectory}.electron`;
  return join(branch?.workspace ?? installedApplicationDataWorkspace(currentApplicationDataHostFacts(), profile), "electron");
}

export function windowOption(mode: string, ref: string | undefined): { readonly window: true } {
  if (mode !== "dashboard") throw new TypeError("--window requires the combined dashboard.");
  if (ref !== undefined) throw new TypeError("--window opens this checkout only. Use npm run dashboard with --ref.");
  return { window: true };
}

export function windowArguments(root: string, target: WindowTarget): readonly string[] {
  if (target.profile === "production") throw new Error("A checkout window never opens production. Open the installed Relay app.");
  const { frontendPort } = target.seeded ?? target.branch?.binding ?? runtimeProfiles[target.profile];
  return [join(root, "electron", "dev-window.ts"), `--relay-window=http://${DASHBOARD_FRONTEND_HOST}:${String(frontendPort)}`,
    `--user-data-dir=${windowDataDirectory(target)}`];
}

export function windowLaunch(root: string, target: WindowTarget) {
  const args = windowArguments(root, target);
  return { command: ElectronProgramSchema.parse(createRequire(import.meta.url)("electron")), args };
}

export function publishFrontendOwner(file: string, nonce: string, writeError: (message: string) => void): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, nonce, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
    return true;
  } catch {
    writeError("[dashboard] frontend ownership handoff failed.\n");
    return false;
  }
}

export function releaseFrontendOwner(file: string, nonce: string, writeError: (message: string) => void): boolean {
  try {
    if (readFileSync(file, "utf8") === nonce) unlinkSync(file);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
    writeError("[dashboard] frontend ownership handoff cleanup failed.\n");
    return false;
  }
}
