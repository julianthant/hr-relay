import { fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { CloneDashboardReadySchema } from "./clone-dashboard.js";
import { withBenchProfileClone } from "./profile-clone.js";
import { fetchG4Days, type G4DayRead } from "./read-lanes-queue-rows.js";

const REQUEST_TIMEOUT_MS = 30_000;
const BACKEND_TIMEOUT_MS = 660_000;

async function signInOnCopy(origin: string, profileId: string): Promise<string> {
  const [{ createDashboardClient }, { operatorCredentials }] = await Promise.all([import("../../src/dashboard/client/index.js"), import("../profiles/copy-signin.js")]);
  let session: string | undefined;
  const client = createDashboardClient({ baseUrl: origin, async fetchImpl(url, init) {
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (response.ok) session = response.headers.get("x-relay-session") ?? session;
    return response;
  } });
  const state = await client.readProfileSession();
  if (state.state !== "signed-out" || state.signUpRequired === true || state.logoutIncomplete === true) throw new Error("read-lanes-g4-admission-session-refused");
  const credentials = operatorCredentials();
  const active = await client.signInProfile({ email: credentials.RELAY_EMAIL, password: credentials.RELAY_PASSWORD });
  if (active.state !== "active" || active.profileId !== profileId || active.duoState !== "ready") throw new Error("read-lanes-g4-admission-sign-in-refused");
  if (session === undefined) throw new Error("read-lanes-g4-admission-session-missing");
  return session;
}

async function readSigned(port: Promise<number>, profileId: string, days: readonly string[]): Promise<readonly G4DayRead[]> {
  const origin = `http://127.0.0.1:${String(await port)}`;
  return await fetchG4Days({ origin, session: await signInOnCopy(origin, profileId), days, timeoutMs: REQUEST_TIMEOUT_MS });
}

export async function readG4DaysOnCopy({ profile, days, admit, entry }: {
  profile: "staging" | "development"; days: readonly string[]; admit: (workspace: string) => Promise<string>; entry: string;
}): Promise<readonly G4DayRead[]> {
  return await withBenchProfileClone(profile, async (workspace, retainClone) => {
    const profileId = await admit(workspace);
    const child = fork(entry, [profile, "--g4-backend", "A", "--cloned-workspace", workspace], {
      execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: profile, [DISPOSABLE_PROFILE_WORKSPACE_ENV]: workspace },
    });
    const closed = new Promise<boolean>(resolve => {
      child.once("close", (code, signal) => resolve(code === 0 && signal === null));
      child.once("error", () => resolve(false));
    });
    const ready = Promise.withResolvers<number>();
    child.on("message", message => {
      const parsed = CloneDashboardReadySchema.safeParse(message);
      if (parsed.success) ready.resolve(parsed.data.port);
    });
    void closed.then(() => { ready.reject(new Error("read-lanes-g4-admission-backend-closed")); });
    const timer = setTimeout(() => { ready.reject(new Error("read-lanes-g4-admission-backend-timeout")); }, BACKEND_TIMEOUT_MS);
    const [work] = await Promise.allSettled([readSigned(ready.promise, profileId, days)]);
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const wait = new AbortController();
    const stopped = await Promise.race([closed, delay(BACKEND_TIMEOUT_MS, false, { signal: wait.signal })]);
    wait.abort();
    if (!stopped) {
      retainClone();
      throw new Error("read-lanes-g4-admission-closure-unproved", { cause: work.status === "rejected" ? work.reason : undefined });
    }
    if (work.status === "rejected") throw work.reason;
    return work.value;
  });
}
