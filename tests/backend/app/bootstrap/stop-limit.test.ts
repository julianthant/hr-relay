import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";

vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, unlinkSync: vi.fn(fs.unlinkSync) };
});

it.each(["non-empty file", "directory", "busy file"])("continues startup with a %s at the stop marker", async kind => {
  const { reportIncompleteStop } = await import("../../../../src/backend/app/bootstrap/stop-limit.js");
  const folder = mkdtempSync(join(tmpdir(), "relay-stop-"));
  const marker = join(folder, "stop-incomplete");
  const lines: string[] = [];
  try {
    if (kind === "directory") mkdirSync(marker);
    else writeFileSync(marker, "leftover");
    if (kind === "busy file") vi.mocked(unlinkSync).mockImplementationOnce(() => { throw new Error("busy"); });
    reportIncompleteStop(marker, line => lines.push(line));
    assert.equal(lines[0], "The last stop did not finish.");
    assert.equal(lines.length, kind === "non-empty file" ? 1 : 2);
    assert.equal(existsSync(marker), kind !== "non-empty file");
  } finally {
    vi.mocked(unlinkSync).mockReset();
    rmSync(folder, { recursive: true, force: true });
  }
});
