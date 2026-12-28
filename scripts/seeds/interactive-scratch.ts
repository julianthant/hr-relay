import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export type FailsThisTime = (emplId: string) => boolean;

export function alternatingFailures(workspace: string): FailsThisTime {
  if (!isAbsolute(workspace) || realpathSync(workspace) !== workspace || !lstatSync(workspace).isDirectory()) {
    throw new Error("The seeded sessions need a canonical workspace folder.");
  }
  const folder = join(workspace, "interactive-sessions");
  return emplId => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (realpathSync(folder) !== folder) throw new Error("The seeded session folder must stay inside its workspace.");
    const marker = join(folder, `failed-${emplId}`);
    if (lstatSync(marker, { throwIfNoEntry: false }) !== undefined) {
      unlinkSync(marker);
      return false;
    }
    closeSync(openSync(marker, "wx", 0o600));
    return true;
  };
}
