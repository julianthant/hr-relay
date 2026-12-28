import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { sep } from "node:path";
import { interactiveIsolationInstalled } from "./interactive-isolation.js";
import { InteractiveRehearsalRefusedError, REHEARSAL_HOME_SUFFIX } from "./interactive-launch.js";

function requireIsolatedStore(): string {
  if (!interactiveIsolationInstalled()) throw new InteractiveRehearsalRefusedError("preload");
  const home = homedir();
  if (!home.endsWith(REHEARSAL_HOME_SUFFIX) || !home.startsWith(`${realpathSync(tmpdir())}${sep}`)) throw new InteractiveRehearsalRefusedError("home");
  return home.slice(0, -REHEARSAL_HOME_SUFFIX.length);
}

export const rehearsalStore = requireIsolatedStore();
