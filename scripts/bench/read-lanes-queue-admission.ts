import { withBenchBrowser } from "./clone-browser.js";
import { withBenchProfileClone } from "./profile-clone.js";
import { fetchG4Days, type G4DayRead } from "./read-lanes-queue-rows.js";

const ADMISSION_TIMEOUT_MS = 120_000;

export async function readG4DaysOnCopy({ profile, days, admit }: {
  profile: "staging" | "development"; days: readonly string[]; admit: (workspace: string) => Promise<string>;
}): Promise<readonly G4DayRead[]> {
  return await withBenchProfileClone(profile, async (workspace, retainClone) => {
    const profileId = await admit(workspace);
    const signal = AbortSignal.timeout(ADMISSION_TIMEOUT_MS * 5);
    return await withBenchBrowser({ workspace, checkout: process.cwd(), profileId, signal, retainClone }, async ({ page, origin }) => {
      const sessionHeader = page.waitForRequest(request => request.headers()["x-relay-session"] !== undefined, { timeout: ADMISSION_TIMEOUT_MS });
      await page.goto(origin);
      const session = (await sessionHeader).headers()["x-relay-session"];
      if (session === undefined) throw new Error("read-lanes-g4-admission-session-missing");
      return await fetchG4Days({ origin, session, days, timeoutMs: ADMISSION_TIMEOUT_MS });
    });
  });
}
