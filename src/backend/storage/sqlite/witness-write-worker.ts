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

type Write = (repos: AuthorityRepositories, payload: unknown) => void;

function reply(message: object) {
  return new Promise<void>((resolve, reject) => {
    if (!process.send) throw new Error("witness-write-channel-required");
    process.send(message, (error: Error | null) => { if (error === null) resolve(); else reject(error); });
  });
}

async function writeOnce(admission: RuntimeAdmission, write: Write) {
  const path = join(admission.stateRoot, "state.db");
  using database = AuthorityDatabase.open(admission, {
    path, busyTimeoutMs: 5000, migrationOwner: "witness-write-worker", checkpointOwner: "dashboard-navigation",
  });
  const request = new Promise<unknown>(resolve => process.once("message", resolve));
  await reply({ kind: "ready", binding: admission.profileBinding });
  const payload = await request;
  if (z.strictObject({ kind: z.literal("cancel") }).safeParse(payload).success) return;
  return database.withAuthorityTransaction(repos => {
    const generation = database.getMeta().authorityGeneration;
    write(repos, payload);
    return generation + 1;
  });
}

async function serve(write: Write) {
  const [port, fixture] = z.tuple([z.coerce.number().int().positive(), z.literal("fixture").optional()]).parse(process.argv.slice(2));
  const lifetime = await receiveRuntimeLifetimeLock(port, () => process.exit(1));
  const permission = new Promise<unknown>(resolve => process.once("message", resolve));
  await reply({ kind: "request-admission" });
  const grant = z.strictObject({ kind: z.literal("admit"), profileId: z.uuid(), nonce: z.uuid() }).parse(await permission);
  if (fixture) useCopySigninFixtureWorkspace(lifetime.workspace);
  const machine = RuntimeAdmission.issue.acquireWorker(lifetime.workspace, lifetime);
  try {
    const { activeProfileId } = machine.readProfileRegistry();
    if (activeProfileId === null) throw new Error("witness-write-profile-required");
    if (activeProfileId !== grant.profileId) throw new Error("witness-write-owner-mismatch");
    const admission = machine.profiles.admitProfile(activeProfileId, grant.nonce);
    try { return await writeOnce(admission, write); }
    finally { admission.release(); }
  } finally { machine.release(); }
}

export function causeTokens(error: unknown): string[] {
  return serializeTokenedErrorCauses(error).map(({ name, code, reason, token }) => token
    ?? (reason === "cause-unavailable" ? `cause-${(code === "INTERNAL_FAILURE" ? name : code).toLowerCase().replaceAll("_", "-")}` : reason));
}

export function runWitnessWriteWorker(write: Write) {
  const refuse = () => process.exit(1);
  void serve(write).then(generation => generation === undefined ? undefined : reply({ kind: "settled", generation }))
    .then(() => process.exit(0), (error: unknown) => reply({ kind: "failed", causes: causeTokens(error) }).then(refuse, refuse));
}

if (isBackendEntrypoint(import.meta.url)) {
  runWitnessWriteWorker((repos, payload) => {
    for (const record of z.array(NotificationHealthSchema).nonempty().parse(payload)) repos.notificationHealth.put(record);
  });
}
