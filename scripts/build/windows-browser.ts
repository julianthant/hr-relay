import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import lock from "../../package-lock.json" with { type: "json" };
import { workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { filesUnder } from "../../src/backend/runtime/source-digest.js";

function chromiumBuild(modules: string) {
  for (const name of ["playwright", "playwright-core"] as const) {
    const version = lock.packages[`node_modules/${name}`].version;
    z.object({ version: z.literal(version) }).parse(JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8")));
  }
  const metadata: unknown = JSON.parse(readFileSync(join(modules, "playwright-core", "browsers.json"), "utf8"));
  const { browsers } = z.object({ browsers: z.array(z.object({
    name: z.string(), revision: z.string(), browserVersion: z.string().optional(),
  })) }).parse(metadata);
  return z.tuple([z.object({ revision: z.string().regex(/^\d+$/u), browserVersion: z.string().regex(/^\d+(?:\.\d+){3}$/u) })])
    .parse(browsers.filter(item => item.name === "chromium"))[0];
}

export function verifyWindowsBrowser(browsers: string): string {
  try {
    const { revision, browserVersion } = chromiumBuild(dirname(dirname(browsers)));
    const folder = join(browsers, `chromium-${revision}`);
    const chrome = join(folder, "chrome-win64");
    const files: string[] = [];
    filesUnder(browsers, files);
    if (!files.includes(join(folder, "INSTALLATION_COMPLETE"))) throw new Error("missing-installation-marker");
    for (const name of ["chrome.exe", "chrome.dll", "icudtl.dat", "resources.pak", "locales/en-US.pak", browserVersion + ".manifest"]) {
      const file = join(chrome, name);
      if (!files.includes(file) || lstatSync(file).size === 0 || realpathSync.native(file) !== file) throw new Error(`invalid-browser-asset: ${name}`);
    }
    return join(chrome, "chrome.exe");
  } catch (cause) {
    throw new Error("windows-browser-incomplete", { cause });
  }
}

export function stageWindowsBrowser(runtime: string): string {
  const modules = join(runtime, "node_modules");
  const browsers = join(modules, "playwright-core", ".local-browsers");
  try {
    if (process.platform !== "win32" || process.arch !== "x64") throw new Error("windows-browser-platform-refused");
    chromiumBuild(modules);
    mkdirSync(browsers);
    execFileSync(process.execPath, [join(modules, "playwright", "cli.js"), "install", "--no-shell", "chromium"], {
      env: { ...workerBootstrapEnvironment(), PLAYWRIGHT_BROWSERS_PATH: browsers }, stdio: "inherit", timeout: 90_000,
    });
    rmSync(join(browsers, ".links"), { recursive: true });
  } catch (cause) {
    throw new Error("windows-browser-install-failed", { cause });
  }
  return verifyWindowsBrowser(browsers);
}
