import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it.each(["0", "201"])("rejects %s editor samples before opening a profile copy", async runs => {
  const entry = new URL("../../../scripts/bench/settings-editor.ts", import.meta.url);
  await expect(promisify(execFile)(process.execPath, [
    "--import", "tsx", fileURLToPath(entry), "development", "--runs", runs,
  ])).rejects.toMatchObject({ stderr: expect.stringContaining("ZodError") });
});
