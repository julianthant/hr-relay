import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { isDirectExecution } from "./scope-files.js";

const settingsPath = "scripts/test/test-settings.json";
const testSettingsSchema = z.strictObject({
  RELAY_TEST_RAM_MB: z.string().regex(/^[1-9]\d*$/u),
  RELAY_TEST_TIME_SCALE: z.string().regex(/^\d+(?:\.\d+)?$/u),
});
type TestSettings = z.infer<typeof testSettingsSchema>;

export function readTestSettings(root: string): TestSettings {
  const raw = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(join(root, settingsPath), "utf8")));
  for (const key of testSettingsSchema.keyof().options) {
    if (!(key in raw)) throw new Error(`Missing test setting ${key} in ${settingsPath}`);
  }
  return testSettingsSchema.parse(raw);
}

if (isDirectExecution(import.meta.url)) {
  const githubEnv = process.env.GITHUB_ENV;
  if (!githubEnv) throw new Error("Set GITHUB_ENV to the file that receives the test settings");
  const settings = readTestSettings(resolve(fileURLToPath(import.meta.url), "../../.."));
  appendFileSync(githubEnv, Object.entries(settings).map(([key, value]) => `${key}=${value}\n`).join(""));
}
