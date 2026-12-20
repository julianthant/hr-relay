import { fork, type ChildProcess } from "node:child_process";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { ProfileDatabaseBindingSchema } from "../../../models/profiles/profile.js";
import { copySigninFixtureWorkspace } from "../../app/config/runtime-isolation.js";
import { BACKEND_BUNDLE, backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";

const Reply = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("request-admission") }),
  z.strictObject({ kind: z.literal("ready"), binding: ProfileDatabaseBindingSchema }),
  z.strictObject({ kind: z.literal("settled"), generation: z.int().positive() }),
]);

type WriteOptions = { signal?: AbortSignal; onUnusedClosed?: () => void; onReady?: () => void };
const tails = new WeakMap<RuntimeAdmission, Promise<void>>();
const unknown = () => new Error("witness-write-outcome-unknown");

type Exchange = {
  phase: "starting" | "admitting" | "ready" | "sent";
  generation?: number;
  failure?: Error;
};

function receive(child: ChildProcess, admission: RuntimeAdmission, state: Exchange, options: {
  ready(): void; fail(error: unknown): void;
}) {
  child.on("message", (message: unknown) => {
    try {
      const reply = Reply.parse(message);
      if (reply.kind === "request-admission") {
        if (state.failure !== undefined) return;
        if (state.phase !== "starting") throw unknown();
        state.phase = "admitting";
        child.send({ kind: "admit" }, error => { if (error !== null) options.fail(error); });
        return;
      }
      if (reply.kind === "settled") {
        if (state.phase !== "sent" || state.generation !== undefined) throw unknown();
        state.generation = reply.generation;
        return;
      }
      const { installationId, profileId } = admission.profileBinding;
      if (state.phase !== "admitting" || reply.binding.profileId !== profileId || reply.binding.installationId !== installationId) throw new Error("witness-write-owner-mismatch");
      if (state.failure !== undefined) {
        child.send({ kind: "cancel" }, error => { if (error !== null) child.kill("SIGKILL"); });
        return;
      }
      state.phase = "ready";
      admission.assertProfileRuntime();
      options.ready();
    } catch (error) { options.fail(error); }
  });
}

function exchange(child: ChildProcess, admission: RuntimeAdmission, payload: object, { signal, onReady }: WriteOptions) {
  const ready = Promise.withResolvers<void>();
  const state: Exchange = { phase: "starting" };
  const fail = (error: unknown) => {
    if (state.failure !== undefined) return;
    state.failure = error instanceof Error ? error : new Error("witness-write-channel-failed", { cause: error });
    if (state.phase === "starting" || state.phase === "ready") child.kill("SIGKILL");
    else if (state.phase === "sent" && child.connected) child.disconnect();
  };
  const abort = () => { if (state.phase !== "sent") fail(signal?.reason); };
  signal?.addEventListener("abort", abort, { once: true });
  const startup = setTimeout(() => {
    fail(new Error("witness-write-startup-timeout"));
    if (state.phase === "admitting") child.kill("SIGKILL");
  }, 60_000);
  void Promise.all([ready.promise, Promise.resolve(payload)]).then(([, records]) => {
    if (state.failure !== undefined || !child.connected) return;
    admission.assertProfileRuntime();
    state.phase = "sent";
    child.send(records, error => { if (error !== null) fail(error); });
  }).catch(fail);
  const closed = new Promise<number>((resolve, reject) => {
    child.once("close", code => {
      clearTimeout(startup);
      signal?.removeEventListener("abort", abort);
      if (state.failure !== undefined) reject(state.failure);
      else if (code !== 0 || state.generation === undefined) reject(unknown());
      else resolve(state.generation);
    });
  });
  child.on("error", fail);
  receive(child, admission, state, { fail, ready() {
    clearTimeout(startup);
    ready.resolve();
    onReady?.();
  } });
  return { closed, fail, wasSent: () => state.phase === "sent" };
}

async function launch(admission: RuntimeAdmission, payload: object, entry: URL, options: WriteOptions) {
  options.signal?.throwIfAborted();
  admission.assertProfileRuntime();
  const lifetime = admission.lifetime;
  if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("witness-write-root-required");
  const args = [String(lifetime.port), ...(copySigninFixtureWorkspace() === undefined ? [] : ["fixture"])];
  const child = fork(entry, args, { execArgv: workerExecArgv(), env: workerBootstrapEnvironment(), stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const { closed, fail, wasSent } = exchange(child, admission, payload, options);
  let owned = false;
  try {
    const transfer = lifetime.share(child);
    lifetime.observeOwnedChildClosure(child);
    owned = true;
    void transfer.catch(fail);
  } catch (error) { fail(error); }
  try { return await closed; }
  finally {
    if (owned) {
      lifetime.assertOwnedChildClosed(child);
      if (!wasSent()) options.onUnusedClosed?.();
    }
  }
}

export function submitWitnessWrite(admission: RuntimeAdmission, payload: object, source?: URL, options: WriteOptions = {}) {
  if (source && (BACKEND_BUNDLE || source.href !== new URL("../../../../scripts/bench/read-lanes-keyless-workload.ts", import.meta.url).href)) {
    throw new Error("witness-write-entry-refused");
  }
  const entry = source ?? backendEntry(new URL("./witness-write-worker.js", import.meta.url));
  const pending = (tails.get(admission) ?? Promise.resolve()).then(() => launch(admission, payload, entry, options));
  tails.set(admission, pending.then(() => {}, () => {}));
  return pending;
}
