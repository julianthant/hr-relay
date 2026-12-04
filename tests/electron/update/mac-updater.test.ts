import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { installedMacBundle, MacUpdateLocationError } from "../../../electron/update/mac-release.js";
import { MacUpdater } from "../../../electron/update/mac-updater.js";

vi.mock(import("../../../electron/update/mac-release.js"), async importOriginal => ({
  ...await importOriginal(),
  installedMacBundle: vi.fn(),
}));

it("warns once per launch when the update location is read-only or translocated", async () => {
  const message = "Move Relay to a writable Applications folder and reopen it to install updates.";
  const locate = vi.mocked(installedMacBundle).mockRejectedValue(new MacUpdateLocationError(message));
  const onLocationError = vi.fn();
  const host = {
    executable: "/fixture/Relay.app/Contents/MacOS/Relay",
    version: "1.0.0",
    resources: "/fixture/Relay.app/Contents/Resources",
    userData: "/fixture",
    userDataOverride: undefined,
    canOffer: async () => false,
    confirmRestart: async () => false,
    onLocationError,
    requestRestart: async () => {},
    authorizeIdleQuit: async () => false,
    defer: true,
  };

  for (const launch of [1, 2]) {
    const updater = new MacUpdater(host);
    try {
      updater.check();
      await setImmediate();
      updater.check();
      await setImmediate();
      expect(locate).toHaveBeenCalledTimes(2 * launch);
      expect(onLocationError).toHaveBeenCalledTimes(launch);
      expect(onLocationError).toHaveBeenLastCalledWith(message);
    } finally {
      await updater.finishShutdown(false);
    }
  }
});
