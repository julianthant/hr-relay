import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

it("keeps default Chromium user data inside Relay/electron under appData", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-app-data-"));
  const paths = new Map([["appData", root], ["userData", join(root, "Relay")]]);
  const app = {
    setName: vi.fn(), commandLine: { hasSwitch: () => false },
    getPath: (key: string) => paths.get(key), setPath: (key: string, path: string) => paths.set(key, path),
    requestSingleInstanceLock: () => false, exit: vi.fn(),
  };
  vi.doMock("electron", () => ({ app, BrowserWindow: vi.fn(), dialog: {} }));
  try {
    await import("../../electron/main.js");
    const expected = join(root, "Relay", "electron");
    expect(paths.get("userData")).toBe(expected);
    expect(existsSync(expected)).toBe(true);
    expect(app.exit).toHaveBeenCalledWith(0);
  } finally {
    vi.doUnmock("electron");
    rmSync(root, { recursive: true, force: true });
  }
});
