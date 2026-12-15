import { join } from "node:path";
import { z } from "zod";
import { systemClock } from "../../../rules/time/clock.js";
import { useCopySigninFixtureWorkspace } from "../../app/config/runtime-isolation.js";
import { isBackendEntrypoint } from "../../app/host/backend-entry.js";
import { RuntimeAdmission } from "../admission/admission.js";
import { receiveRuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { createCredentialStore } from "../configuration/credential-store.js";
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
  const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
  using database = AuthorityDatabase.open(admission, {
    path, busyTimeoutMs: 5000, migrationOwner: "witness-write-worker", checkpointOwner: "dashboard-navigation",
  }, systemClock, undefined, undefined, undefined, credentials);
  const request = new Promise<unknown>(resolve => process.once("message", resolve));
  await reply({ kind: "ready", binding: admission.profileBinding });
  const payload = await request;
  return database.withAuthorityTransaction(repos => {
    const generation = database.getMeta().authorityGeneration;
    write(repos, payload);
    return generation + 1;
  });
}

async function serve(write: Write) {
  const [port, fixture] = z.tuple([z.coerce.number().int().positive(), z.literal("fixture").optional()]).parse(process.argv.slice(2));
  const lifetime = await receiveRuntimeLifetimeLock(port, () => process.exit(1));
  if (fixture) useCopySigninFixtureWorkspace(lifetime.workspace);
  const machine = RuntimeAdmission.issue.acquireWorker(lifetime.workspace, lifetime);
  try {
    const { activeProfileId } = machine.readProfileRegistry();
    if (activeProfileId === null) throw new Error("witness-write-profile-required");
    const admission = machine.profiles.admitProfile(activeProfileId);
    try { return await writeOnce(admission, write); }
    finally { admission.release(); }
  } finally { machine.release(); }
}

export function runWitnessWriteWorker(write: Write) {
  void serve(write).then(generation => reply({ kind: "settled", generation })).then(() => process.exit(0), () => process.exit(1));
}

if (isBackendEntrypoint(import.meta.url)) {
  runWitnessWriteWorker((repos, payload) => {
    for (const record of z.array(NotificationHealthSchema).nonempty().parse(payload)) repos.notificationHealth.put(record);
  });
}
