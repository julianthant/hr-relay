import { fork, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { ProfileDatabaseBindingSchema } from "../../../models/profiles/profile.js";
import { copySigninFixtureWorkspace } from "../../app/config/runtime-isolation.js";
import { BACKEND_BUNDLE, backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { requireStoreWitness, storeOwner } from "../admission/stopped-store-witness.js";
import { lstatMaybe } from "../admission/process-root.js";
import { readLiveAuthorityMeta } from "./live-authority-read.js";
import { assertSourceClosuresProved, createBrowserSourceRecovery, retainAuthoritySourceClosure } from "../source-closure.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";

export const WitnessFailureStageSchema = z.enum([
  "request", "grant", "machine-acquire", "profile-registry", "profile-admit", "authority-open", "ready-reply", "post-ready",
  "profile-release", "machine-release",
]);

export const WitnessRegistryRefusalSchema = z.enum([
  "observation-changed", "locator-changed", "continuity-mismatch", "publication-pending", "other",
]);

const Reply = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("request-admission") }),
  z.strictObject({ kind: z.literal("ready"), binding: ProfileDatabaseBindingSchema }),
  z.strictObject({ kind: z.literal("settled"), generation: z.int().positive() }),
  z.strictObject({ kind: z.literal("failed"), stage: WitnessFailureStageSchema, registryRefusal: WitnessRegistryRefusalSchema.optional(),
    causes: z.array(z.string().max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)+$/u)).min(1).max(16) }),
]);

type WriteOptions = { signal?: AbortSignal; onUnusedClosed?: () => void; onReady?: () => void };
const tails = new WeakMap<RuntimeAdmission, Promise<void>>();
const unknown = (cause?: Error) => new Error("witness-write-outcome-unknown", { cause });

function tokenError(token: string, cause?: Error): Error {
  return Object.assign(new Error(token, { cause }), { code: token.toUpperCase().replaceAll("-", "_") });
}

function exitCause(child: ChildProcess, causes: readonly string[]): Error {
  const helper = causes.reduceRight<Error | undefined>((cause, token) => tokenError(token, cause), undefined);
  return tokenError(child.signalCode === null ? `witness-write-exit-code-${String(child.exitCode)}`
    : `witness-write-exit-signal-${child.signalCode.toLowerCase()}`, helper);
}

type Exchange = {
  phase: "starting" | "admitting" | "ready" | "sent";
  generation?: number;
  failure?: Error;
  timeout?: Error;
  disconnected: boolean;
  helperCauses: readonly string[];
  refusal?: { stage: z.infer<typeof WitnessFailureStageSchema>; aborted: boolean; registryRefusal?: z.infer<typeof WitnessRegistryRefusalSchema> };
};

function receive(child: ChildProcess, admission: RuntimeAdmission, state: Exchange, options: {
  ready(): void;
  fail(error: unknown): void;
  aborted(): boolean;
}) {
  child.on("message", (message: unknown) => {
    try {
      if (state.timeout !== undefined) return;
      const reply = Reply.parse(message);
      if (reply.kind === "failed") {
        state.helperCauses = reply.causes;
        state.refusal = Object.freeze({ stage: reply.stage, aborted: options.aborted(), registryRefusal: reply.registryRefusal });
        return;
      }
      if (reply.kind === "request-admission") {
        if (state.failure !== undefined) return;
        if (state.phase !== "starting") throw unknown();
        state.phase = "admitting";
        child.send({ kind: "admit", profileId: admission.profileBinding.profileId }, error => {
          if (error !== null) options.fail(error);
        });
        return;
      }
      if (reply.kind === "settled") {
        if (state.phase !== "sent" || state.generation !== undefined) throw unknown();
        state.generation = reply.generation;
        return;
      }
      const { installationId, profileId } = admission.profileBinding;
      if (state.phase !== "admitting" || reply.binding.profileId !== profileId || reply.binding.installationId !== installationId) throw new Error("witness-write-owner-mismatch");
      state.phase = "ready";
      if (state.failure !== undefined) {
        child.send({ kind: "cancel" }, error => { if (error !== null) child.kill("SIGKILL"); });
        return;
      }
      admission.assertProfileRuntime();
      options.ready();
    } catch (error) { options.fail(error); }
  });
}

function exchange(child: ChildProcess, admission: RuntimeAdmission, payload: object, { signal, onReady }: WriteOptions) {
  const ready = Promise.withResolvers<void>();
  const state: Exchange = { phase: "starting", disconnected: false, helperCauses: [] };
  child.once("disconnect", () => { state.disconnected = true; });
  const fail = (error: unknown) => {
    if (state.failure !== undefined) return;
    state.failure = error instanceof Error ? error : new Error("witness-write-channel-failed", { cause: error });
    if (state.phase === "starting" || state.phase === "ready") child.kill("SIGKILL");
    else if (state.phase === "sent" && child.connected) child.disconnect();
  };
  const abort = () => { if (state.phase !== "sent") fail(signal?.reason); };
  signal?.addEventListener("abort", abort, { once: true });
  const startup = setTimeout(() => {
    state.timeout = new Error("witness-write-startup-timeout");
    if (state.phase === "admitting" || state.phase === "ready") child.kill("SIGKILL");
    else fail(state.timeout);
  }, 60_000);
  void Promise.all([ready.promise, Promise.resolve(payload)]).then(([, records]) => {
    if (state.failure !== undefined || !child.connected) return;
    admission.assertProfileRuntime();
    state.phase = "sent";
    child.send(records, error => { if (error !== null) fail(error); });
  }).catch(fail);
  const closed = new Promise<void>(resolve => {
    child.once("close", () => {
      clearTimeout(startup);
      signal?.removeEventListener("abort", abort);
      resolve();
    });
  });
  child.on("error", fail);
  receive(child, admission, state, { fail, aborted: () => signal?.aborted === true, ready() {
    clearTimeout(startup);
    ready.resolve();
    onReady?.();
  } });
  return { closed, fail, state };
}

async function launch(admission: RuntimeAdmission, payload: object, entry: URL, options: WriteOptions) {
  options.signal?.throwIfAborted();
  admission.assertProfileRuntime();
  const lifetime = admission.lifetime;
  if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("witness-write-root-required");
  const args = [String(lifetime.port), ...(copySigninFixtureWorkspace() === undefined ? [] : ["fixture"])];
  const child = fork(entry, args, { execArgv: workerExecArgv(), env: workerBootstrapEnvironment(), stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const { closed, fail, state } = exchange(child, admission, payload, options);
  let owned = false;
  try {
    const transfer = lifetime.share(child);
    lifetime.observeOwnedChildClosure(child);
    owned = true;
    void transfer.catch(fail);
  } catch (error) { fail(error); }
  await closed;
  return finishExchange(child, state, owned ? lifetime : undefined, { ...options, admission });
}

const admissionProofs = new WeakMap<Error, () => Promise<void>>();

export function createHealthAdmissionRecovery() {
  const closures = new Set<unknown>();
  let resumed = false;
  return {
    closures,
    canResume: (mode: "prepare" | "observe", signal?: AbortSignal) => closures.size > 0 && mode === "observe" && !signal?.aborted,
    settled() { resumed = false; },
    async resume() {
      if (!resumed) {
        resumed = true;
        await proveHealthAdmissionExit(closures);
      }
      assertSourceClosuresProved(closures);
      closures.clear();
    },
  };
}

async function proveHealthAdmissionExit(closures: Set<unknown>) {
  const [error] = closures;
  if (closures.size !== 1 || !(error instanceof Error)) return;
  const prove = admissionProofs.get(error);
  admissionProofs.delete(error);
  if (!prove) return;
  try { await prove(); }
  catch (cause) {
    const failure = new AggregateError([error, cause], "authority-source-closure-unproved", { cause: error });
    closures.add(failure);
    throw failure;
  }
}

function retainAdmissionExit(failures: unknown[], child: ChildProcess, admission: RuntimeAdmission) {
  const failure = retainAuthoritySourceClosure(failures, { nativeResource: child });
  const recovery = createBrowserSourceRecovery();
  recovery.retain(failure);
  admissionProofs.set(failure, () => recovery.prove(async () => {
    admission.assertProfileRuntime();
    const store = storeOwner(admission, admission.profileBinding.profileId);
    if (lstatMaybe(join(store.control, `stopped-store-${store.binding.profileId}.lock`))) {
      throw new Error("witness-write-admission-lock-present");
    }
    requireStoreWitness(store, join(admission.stateRoot, "state.db"), readLiveAuthorityMeta);
  }));
  return failure;
}

function interruptedAdmission(state: Exchange) {
  return state.phase === "admitting" && state.timeout === undefined && state.failure === undefined;
}

function finishExchange(child: ChildProcess, state: Exchange, lifetime: RuntimeLifetimeLock | undefined, options: WriteOptions & { admission: RuntimeAdmission }) {
  const failures: unknown[] = [];
  if (state.phase === "admitting") {
    const release = new Error("witness-write-admission-release-unproved");
    Object.defineProperty(release, "witnessAdmission", {
      value: Object.freeze({ disconnected: state.disconnected, failedReply: state.helperCauses.length > 0, refusal: state.refusal }),
    });
    failures.push(release, state.timeout ?? new Error("witness-write-admission-exited", { cause: exitCause(child, state.helperCauses) }));
    if (state.failure !== undefined) failures.push(state.failure);
  }
  if (lifetime !== undefined) {
    try { lifetime.assertOwnedChildClosed(child); }
    catch (error) {
      if (!failures.length) throw error;
      throw retainAuthoritySourceClosure([...failures, error], { nativeResource: child });
    }
    if (interruptedAdmission(state)) {
      throw retainAdmissionExit(failures, child, options.admission);
    }
    if (state.phase === "starting" || state.phase === "ready") options.onUnusedClosed?.();
  }
  if (failures.length) throw retainAuthoritySourceClosure(failures, { nativeResource: child });
  if (state.failure !== undefined) throw state.failure;
  if (child.exitCode !== 0 || state.generation === undefined) throw unknown(exitCause(child, state.helperCauses));
  return state.generation;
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
