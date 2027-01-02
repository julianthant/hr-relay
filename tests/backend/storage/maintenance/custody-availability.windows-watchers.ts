import { channel } from "node:diagnostics_channel";
import { vi } from "vitest";
import * as entry from "../../../../src/backend/app/host/backend-entry.js";
import * as retention from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import * as attempts from "../../../../src/backend/storage/maintenance/windows-backup-attempt.js";
import * as roots from "../../../../src/backend/storage/maintenance/windows-root-custody.js";
import type { traceBackup } from "./custody-availability.windows-diagnostics.js";

export function countCustody() {
  const census = roots.windowsClosureCensus;
  const backendEntry = entry.backendEntry;
  const counts = { censuses: 0, readers: 0, compiles: 0, queries: 0 };
  const activity = channel("relay.windows.process-query");
  const observe = (event: unknown) => {
    if (event === "compiled") counts.compiles++;
    if (event === "query") counts.queries++;
  };
  const censuses = vi.spyOn(roots, "windowsClosureCensus").mockImplementation((...args) => {
    const check = census(...args);
    return pins => {
      counts.censuses++;
      check(pins);
    };
  });
  const readers = vi.spyOn(entry, "backendEntry").mockImplementation(module => {
    if (/\/windows-query-worker\.[jt]s$/u.test(String(module))) counts.readers++;
    return backendEntry(module);
  });
  activity.subscribe(observe);
  return { counts, [Symbol.dispose]() {
    activity.unsubscribe(observe);
    censuses.mockRestore();
    readers.mockRestore();
  } };
}

export function watchRefusals(trace: ReturnType<typeof traceBackup>) {
  const recover = attempts.recoverWindowsAttempts;
  const resume = retention.resumeShutdownBackupRetirement;
  const recovery = vi.spyOn(attempts, "recoverWindowsAttempts").mockImplementation((...args) => {
    try {
      return recover(...args);
    } catch (error) {
      trace.refused(error);
      throw error;
    }
  });
  const retirement = vi.spyOn(retention, "resumeShutdownBackupRetirement").mockImplementation(async (...args) => {
    try {
      return await resume(...args);
    } catch (error) {
      trace.refused(error);
      throw error;
    }
  });
  return { [Symbol.dispose]() {
    recovery.mockRestore();
    retirement.mockRestore();
  } };
}
