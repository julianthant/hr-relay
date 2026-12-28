import { join } from "node:path";
import { z } from "zod";
import { serializeTokenedErrorCauses } from "../../../models/failures/error-origins.js";
import { useCopySigninFixtureWorkspace } from "../../app/config/runtime-isolation.js";
import { isBackendEntrypoint } from "../../app/host/backend-entry.js";
import { RuntimeAdmission } from "../admission/admission.js";
import { receiveRuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { AuthorityDatabase } from "./authority-database.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
import { NotificationHealthSchema } from "./notification-publications.js";
import type { WitnessFailureStageSchema, WitnessRegistryRefusalSchema } from "./witness-write-client.js";

type Trace = { stage: z.infer<typeof WitnessFailureStageSchema>; registryRefusal?: z.infer<typeof WitnessRegistryRefusalSchema> };
type Write = (repos: AuthorityRepositories, payload: unknown) => void;

function reply(message: object) {
  return new Promise<void>((resolve, reject) => {
    if (!process.send) throw new Error("witness-write-channel-required");
    process.send(message, (error: Error | null) => { if (error === null) resolve(); else reject(error); });
  });
}

async function writeOnce(admission: RuntimeAdmission, write: Write, trace: Trace) {
  const path = join(admission.stateRoot, "state.db");
  using database = AuthorityDatabase.open(admission, {
    path, busyTimeoutMs: 5000, migrationOwner: "witness-write-worker", checkpointOwner: "dashboard-navigation",
  });
  const request = new Promise<unknown>(resolve => process.once("message", resolve));
  trace.stage = "ready-reply";
  await reply({ kind: "ready", binding: admission.profileBinding });
  trace.stage = "post-ready";
  const payload = await request;
  if (z.strictObject({ kind: z.literal("cancel") }).safeParse(payload).success) return;
  return database.withAuthorityTransaction(repos => {
    const generation = database.getMeta().authorityGeneration;
    write(repos, payload);
    return generation + 1;
  });
}

function release(owner: RuntimeAdmission, trace: Trace, stage: "machine-release" | "profile-release") {
  const previous = trace.stage;
  trace.stage = stage;
  owner.release();
  trace.stage = previous;
}

function registryRefusal(error: unknown): z.infer<typeof WitnessRegistryRefusalSchema> {
  if (!(error instanceof Error)) return "other";
  switch (error.message) {
    case "runtime-control: profile-registry-observation-changed": return "observation-changed";
    case "runtime-control: profile-machine-authority-changed": return "locator-changed";
    case "runtime-control: profile-registry-continuity-mismatch": return "continuity-mismatch";
    case "runtime-control: profile-registry-publication-pending": return "publication-pending";
    default: return "other";
  }
}

function readRegistry(machine: RuntimeAdmission, trace: Trace) {
  try { return machine.readProfileRegistry(); }
  catch (error) {
    trace.registryRefusal = registryRefusal(error);
    throw error;
  }
}

async function serve(write: Write, trace: Trace) {
  const [port, fixture] = z.tuple([z.coerce.number().int().positive(), z.literal("fixture").optional()]).parse(process.argv.slice(2));
  const lifetime = await receiveRuntimeLifetimeLock(port, () => process.exit(1));
  const permission = new Promise<unknown>(resolve => process.once("message", resolve));
  await reply({ kind: "request-admission" });
  trace.stage = "grant";
  const grant = z.strictObject({ kind: z.literal("admit"), profileId: z.uuid() }).parse(await permission);
  if (fixture) useCopySigninFixtureWorkspace(lifetime.workspace);
  trace.stage = "machine-acquire";
  const machine = RuntimeAdmission.issue.acquireWorker(lifetime.workspace, lifetime);
  try {
    trace.stage = "profile-registry";
    const { activeProfileId } = readRegistry(machine, trace);
    if (activeProfileId === null) throw new Error("witness-write-profile-required");
    if (activeProfileId !== grant.profileId) throw new Error("witness-write-owner-mismatch");
    trace.stage = "profile-admit";
    const admission = machine.profiles.admitProfile(activeProfileId);
    try {
      trace.stage = "authority-open";
      return await writeOnce(admission, write, trace);
    } finally { release(admission, trace, "profile-release"); }
  } finally { release(machine, trace, "machine-release"); }
}

export function causeTokens(error: unknown): string[] {
  return serializeTokenedErrorCauses(error).map(({ name, code, reason, token }) => token
    ?? (reason === "cause-unavailable" ? `cause-${(code === "INTERNAL_FAILURE" ? name : code).toLowerCase().replaceAll("_", "-")}` : reason));
}

export function runWitnessWriteWorker(write: Write) {
  const refuse = () => process.exit(1);
  const trace: Trace = { stage: "request" };
  void serve(write, trace).then(generation => generation === undefined ? undefined : reply({ kind: "settled", generation }))
    .then(() => process.exit(0), (error: unknown) => reply({ kind: "failed", stage: trace.stage, causes: causeTokens(error),
      registryRefusal: trace.stage === "profile-registry" ? trace.registryRefusal : undefined }).then(refuse, refuse));
}

if (isBackendEntrypoint(import.meta.url)) {
  runWitnessWriteWorker((repos, payload) => {
    for (const record of z.array(NotificationHealthSchema).nonempty().parse(payload)) repos.notificationHealth.put(record);
  });
}
