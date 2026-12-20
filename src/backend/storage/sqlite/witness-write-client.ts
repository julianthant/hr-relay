import { fork, type ChildProcess } from "node:child_process";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { ProfileDatabaseBindingSchema } from "../../../models/profiles/profile.js";
import { copySigninFixtureWorkspace } from "../../app/config/runtime-isolation.js";
import { BACKEND_BUNDLE, backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";

const Reply = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ready"), binding: ProfileDatabaseBindingSchema }),
  z.strictObject({ kind: z.literal("settled"), generation: z.int().positive() }),
]);

type WriteOptions = { signal?: AbortSignal; onUnusedClosed?: () => void; onReady?: () => void };
const tails = new WeakMap<RuntimeAdmission, Promise<void>>();
const unknown = () => new Error("witness-write-outcome-unknown");

function exchange(child: ChildProcess, admission: RuntimeAdmission, payload: object, { signal, onReady }: WriteOptions) {
  const ready = Promise.withResolvers<void>();
  let prepared = false;
  let sent = false;
  let generation: number | undefined;
  let failure: Error | undefined;
  const fail = (error: unknown) => {
    if (failure !== undefined) return;
    failure = error instanceof Error ? error : new Error("witness-write-channel-failed", { cause: error });
    if (!sent) child.kill("SIGKILL");
    else if (child.connected) child.disconnect();
  };
  const abort = () => { if (!sent) fail(signal?.reason); };
  signal?.addEventListener("abort", abort, { once: true });
  const startup = setTimeout(() => fail(new Error("witness-write-startup-timeout")), 60_000);
  void Promise.all([ready.promise, Promise.resolve(payload)]).then(([, records]) => {
    if (failure !== undefined || !child.connected) return;
    admission.assertProfileRuntime();
    sent = true;
    child.send(records, error => { if (error !== null) fail(error); });
  }).catch(fail);
  const closed = new Promise<number>((resolve, reject) => {
    child.once("close", code => {
      clearTimeout(startup);
      signal?.removeEventListener("abort", abort);
      if (failure !== undefined) reject(failure);
      else if (code !== 0 || generation === undefined) reject(unknown());
      else resolve(generation);
    });
  });
  child.on("error", fail);
  child.on("message", (message: unknown) => {
    try {
      const reply = Reply.parse(message);
      if (reply.kind === "settled") {
        if (!sent || generation !== undefined) throw unknown();
        generation = reply.generation;
        return;
      }
      admission.assertProfileRuntime();
      const { installationId, profileId } = admission.profileBinding;
      if (prepared || reply.binding.profileId !== profileId || reply.binding.installationId !== installationId) throw new Error("witness-write-owner-mismatch");
      clearTimeout(startup);
      prepared = true;
      ready.resolve();
      onReady?.();
    } catch (error) { fail(error); }
  });
  return { closed, fail, wasSent: () => sent };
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
