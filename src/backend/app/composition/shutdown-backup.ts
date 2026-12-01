import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { createShutdownBackupLaunch } from "../../storage/maintenance/shutdown-backup-launch.js";
import { isStartupProfileHeld, withStoppedMachineStorage } from "./storage-compose.js";

export const { backupRegisteredPeopleAtCleanShutdown, detachedShutdownBackup } =
  createShutdownBackupLaunch({ isStartupProfileHeld, profileBrowserClosure, withStoppedMachineStorage });
