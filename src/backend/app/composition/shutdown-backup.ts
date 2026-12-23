import { currentBuildId } from "../../runtime/build-id.js";
import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { createShutdownBackupLaunch } from "../../storage/maintenance/shutdown-backup-launch.js";
import { withStoppedMachineStorage } from "./storage-compose.js";
import { isStartupProfileHeld } from "../../storage/maintenance/startup-person-stores.js";

export const { backupRegisteredPeopleAtCleanShutdown, backupNotedPeopleAtCleanShutdown, detachedShutdownBackup, noteShutdownBackup } =
  createShutdownBackupLaunch({ isStartupProfileHeld, profileBrowserClosure, startupBuild: currentBuildId, withStoppedMachineStorage });
