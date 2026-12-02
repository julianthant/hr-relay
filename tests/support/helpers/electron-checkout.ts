import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBackend } from "../../../scripts/build/backend.js";
import { BACKEND_ENTRIES } from "../../../src/backend/app/host/backend-entry.js";

const repository = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * A throwaway checkout for the Electron shell test: a copy of electron/main.ts beside a private backend bundle whose relay-backend
 * entry binds the fixture workspace before the real backend loads. It sits inside the repository so packages and sources resolve as they do for dist/backend.
 */
export async function electronCheckout(): Promise<{ root: string; main: string; generation: string }> {
  mkdirSync(join(repository, "dist"), { recursive: true });
  const root = mkdtempSync(join(repository, "dist", "electron-test-"));
  mkdirSync(join(root, "electron"));
  copyFileSync(join(repository, "electron", "main.ts"), join(root, "electron", "main.ts"));
  for (const name of ["src", "scripts"]) symlinkSync(join(repository, name), join(root, name), "junction");
  const outdir = join(root, "dist", "backend");
  const id = await buildBackend(outdir, { ...BACKEND_ENTRIES, "relay-backend": "tests/electron/bundle/relay-backend.ts",
    "electron-binding-probe": "tests/electron/bundle/electron-binding-probe.ts" });
  return { root, main: join(root, "electron", "main.ts"), generation: join(outdir, id) };
}

/** The NODE_OPTIONS preload that lets only that checkout's bundled sidecar bind the disposable workspace. */
export function electronFixtureOptions(workspace: string, generation: string, flags: Readonly<Record<string, string>> = {}): string {
  const bound = new URL("./electron-backend-fixture.mjs", import.meta.url);
  for (const [name, value] of Object.entries({ workspace, bundle: generation, ...flags })) bound.searchParams.set(name, value);
  return `--import ${bound.href}`;
}
