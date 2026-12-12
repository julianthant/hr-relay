import { fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { CloneDashboardReadySchema } from "./clone-dashboard.js";
import { G4ClosureUnprovedError, type G4Backend } from "./read-lanes-queue-admission.js";

const REQUEST_TIMEOUT_MS = 30_000;
const BACKEND_TIMEOUT_MS = 660_000;

async function signIn(origin: string, profileId: string): Promise<string> {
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

export async function startG4AdmissionBackend({ profile, workspace, profileId, entry }: Readonly<{
  profile: string; workspace: string; profileId: string; entry: string;
}>): Promise<G4Backend> {
  const child = fork(entry, [profile, "--g4-backend", "A", "--cloned-workspace", workspace], {
    execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: profile, [DISPOSABLE_PROFILE_WORKSPACE_ENV]: workspace },
  });
  const closed = new Promise<boolean>(resolve => {
    child.once("close", (code, signal) => resolve(code === 0 && signal === null));
    child.once("error", () => resolve(false));
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const wait = new AbortController();
    const stopped = await Promise.race([closed, delay(BACKEND_TIMEOUT_MS, false, { signal: wait.signal })]);
    wait.abort();
    return stopped;
  };
  const ready = Promise.withResolvers<number>();
  child.on("message", message => {
    const parsed = CloneDashboardReadySchema.safeParse(message);
    if (parsed.success) ready.resolve(parsed.data.port);
  });
  void closed.then(() => { ready.reject(new Error("read-lanes-g4-admission-backend-closed")); });
  const timer = setTimeout(() => { ready.reject(new Error("read-lanes-g4-admission-backend-timeout")); }, BACKEND_TIMEOUT_MS);
  const [started] = await Promise.allSettled([ready.promise.then(async port => {
    const origin = `http://127.0.0.1:${String(port)}`;
    return { origin, session: await signIn(origin, profileId), stop };
  })]);
  clearTimeout(timer);
  if (started.status === "fulfilled") return started.value;
  if (!await stop()) throw new G4ClosureUnprovedError("read-lanes-g4-admission-closure-unproved", { cause: started.reason });
  throw started.reason;
}
