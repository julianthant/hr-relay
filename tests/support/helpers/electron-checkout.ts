import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBackend } from "../../../scripts/build/backend.js";
import { BACKEND_ENTRIES } from "../../../src/backend/app/host/backend-entry.js";

const repository = fileURLToPath(new URL("../../..", import.meta.url));
export const ELECTRON_FIXTURE_NODE_OPTIONS = "RELAY_ELECTRON_FIXTURE_NODE_OPTIONS";

/**
 * A throwaway checkout for the Electron shell test: a copy of electron/main.ts beside a private backend bundle whose relay-backend
 * entry binds the fixture workspace before the real backend loads. It sits inside the repository so packages and sources resolve as they do for dist/backend.
 */
export async function electronCheckout(): Promise<{ root: string; main: string; launchEntry: string; generation: string }> {
  mkdirSync(join(repository, "dist"), { recursive: true });
  const root = mkdtempSync(join(repository, "dist", "electron-test-"));
  mkdirSync(join(root, "electron"));
  const main = join(root, "electron", "main.ts");
  copyFileSync(join(repository, "electron", "main.ts"), main);
  const launchEntry = join(root, "electron", "fixture-main.mjs");
  // Playwright clears NODE_OPTIONS at launch. Restore the preload before the shell spawns Node.
  writeFileSync(launchEntry, `import process from "node:process";
const options = process.env.${ELECTRON_FIXTURE_NODE_OPTIONS};
if (!options) throw new Error("electron-fixture-node-options-missing");
process.env.NODE_OPTIONS = options;
delete process.env.${ELECTRON_FIXTURE_NODE_OPTIONS};
await import("./main.ts");
`);
  for (const name of ["src", "scripts"]) symlinkSync(join(repository, name), join(root, name), "junction");
  const outdir = join(root, "dist", "backend");
  const id = await buildBackend(outdir, { ...BACKEND_ENTRIES, "relay-backend": "tests/electron/bundle/relay-backend.ts",
    "electron-binding-probe": "tests/electron/bundle/electron-binding-probe.ts" });
  return { root, main, launchEntry, generation: join(outdir, id) };
}

/** The NODE_OPTIONS preload that lets only that checkout's bundled sidecar bind the disposable workspace. */
export function electronFixtureOptions(workspace: string, generation: string, flags: Readonly<Record<string, string>> = {}): string {
  const bound = new URL("./electron-backend-fixture.mjs", import.meta.url);
  for (const [name, value] of Object.entries({ workspace, bundle: generation, ...flags })) bound.searchParams.set(name, value);
  return `--import ${bound.href}`;
}
