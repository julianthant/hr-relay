import type { RuntimeProfile } from "../../../models/config/define-runtime-isolation.js";
import { currentBuildId } from "../../runtime/build-id.js";
import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { createShutdownBackupLaunch } from "../../storage/maintenance/shutdown-backup-launch.js";
import { withStoppedMachineStorage } from "./storage-compose.js";
import { isStartupProfileHeld } from "../../storage/maintenance/startup-person-stores.js";

export const { backupRegisteredPeopleAtCleanShutdown, backupNotedPeopleAtCleanShutdown, detachedShutdownBackup, noteShutdownBackup } =
  createShutdownBackupLaunch({ isStartupProfileHeld, profileBrowserClosure, startupBuild: currentBuildId, withStoppedMachineStorage });

export function dashboardShutdownBackup(platform: NodeJS.Platform, profile: RuntimeProfile, launch: Parameters<typeof detachedShutdownBackup>[0]) {
  if (platform === "win32" && profile !== "production") return {};
  return { shutdownBackup: detachedShutdownBackup(launch) };
}
