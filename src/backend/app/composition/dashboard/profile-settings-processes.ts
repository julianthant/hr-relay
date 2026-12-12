import type { z } from "zod";
import type { HostConfigFacts } from "../../../../models/config/host-display.js";
import type { SettingsCommandRequestSchema, CommandResult } from "../../../../rules/commands/commands.js";
import { systemIdFactory } from "../../../../rules/identity/identifiers.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { createSettingsApplicationExecutor } from "../../../runs/commands/settings-service.js";
import { executeSettingsCommand } from "../../../runs/commands/settings-command.js";
import type { ProtectedSettingsEditorFacts } from "../../../runs/queries/settings-editor.js";
import { createProtectedSettingsRuntimeReader } from "../../../runtime/settings/settings-runtime.js";
import { RuntimeAdmission } from "../../../storage/admission/admission.js";
import { receiveRuntimeLifetimeLock, type RuntimeLifetimeLock } from "../../../storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../storage/configuration/credential-store.js";
import { hasUnprovedSourceClosure } from "../../../storage/source-closure.js";
import { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { isBackendEntrypoint } from "../../host/backend-entry.js";
import { resolveConfigWithProvenance } from "../../config/resolve.js";
import { useCopySigninFixtureWorkspace } from "../../config/runtime-isolation.js";
import { assertProfileBrowserRoot } from "../profile-credential-inventory.js";
import { FactsSchema, LaunchSchema, RequestSchema } from "./profile-settings-protocol.js";

import { profileSettingsProcess } from "./profile-settings-client.js";

type ProcessLifetime = Pick<RuntimeLifetimeLock, "port" | "share" | "observeOwnedChildClosure" | "assertOwnedChildClosed">;
const unavailable = () => new Error("profile-settings-worker-unavailable");
export function createProfileSettingsProcesses(options: Readonly<{
  admission: Pick<RuntimeAdmission, "profileBinding">;
  lifetime: ProcessLifetime;
  profileEpoch: number;
  hostFacts: HostConfigFacts;
  assertCurrent: () => void;
}>) {
  const { admission, lifetime, profileEpoch, hostFacts, assertCurrent } = options;
  const { profileId } = admission.profileBinding;
  const launch = { profileId, lifetime, profileEpoch, entry: import.meta.url };
  const editor = profileSettingsProcess(launch, "editor");
  const commands = profileSettingsProcess(launch, "ordinary-command", assertCurrent);
  let commandTail = Promise.resolve();
  return {
    async read(): Promise<ProtectedSettingsEditorFacts> {
      const reply = await editor.request({ kind: "read" });
      if (reply.kind !== "read") throw unavailable();
      return reply.facts;
    },
    execute(command: z.infer<typeof SettingsCommandRequestSchema>, onSettled?: (result: CommandResult) => void) {
      const caller = Promise.withResolvers<CommandResult>();
      const settled = commandTail.then(async () => {
        const reply = await commands.request({ kind: "apply", command, hostFacts },
          () => caller.reject(new Error("settings-save-reply-unsettled")));
        if (reply.kind !== "command" || reply.result.commandId !== command.commandId
          || reply.committed !== (reply.result.state === "applied")) throw unavailable();
        onSettled?.(reply.result);
        return reply.result;
      });
      commandTail = settled.then(caller.resolve, caller.reject);
      return caller.promise;
    },
    close: () => editor.close(),
    closeCommands: () => commands.close(),
  };
}

async function openWorker() {
  const [port, profileId, epoch, role, fixture] = LaunchSchema.parse(process.argv.slice(2));
  const release: (() => void)[] = [];
  const close = () => {
    try { for (const end of release) end(); process.exit(0); }
    catch { process.exit(1); }
  };
  const lifetime = await receiveRuntimeLifetimeLock(port, close);
  if (fixture) useCopySigninFixtureWorkspace(lifetime.workspace);
  const machine = RuntimeAdmission.issue.acquireWorker(lifetime.workspace, lifetime);
  const { captureSelectedProfileStorage } = await import("../../../profiles/profile-runtime.js");
  const selected = captureSelectedProfileStorage(machine);
  if (selected.profileId !== profileId || selected.epoch !== epoch) throw unavailable();
  const admitted = machine.profiles.admitProfile(profileId);
  release.push(() => admitted.release(), () => machine.release());
  const credentials = createCredentialStore({ admission: admitted, stateRoot: admitted.stateRoot });
  const protectedSettings = role === "editor" ? createProtectedSettingsRuntimeReader(credentials) : undefined;
  const database = role === "ordinary-command" ? AuthorityDatabase.open(admitted, {
    path: selected.authorityPath, busyTimeoutMs: 5000, migrationOwner: "settings-command-worker", checkpointOwner: "dashboard-navigation",
  }, systemClock, undefined, undefined, undefined, credentials) : undefined;
  if (database !== undefined) release.unshift(() => database.close());
  return { close, selected, admitted, credentials, protectedSettings, database };
}

async function serve() {
  const { close, selected, admitted, credentials, protectedSettings, database } = await openWorker();
  process.on("message", (input: unknown) => {
    const request = RequestSchema.parse(input);
    if (request.kind === "stop") { close(); return; }
    const { id } = request;
    try {
      selected.assertCurrent();
      if (request.kind === "read" && protectedSettings !== undefined) {
        const { protectedSchemaHash, readback, record } = protectedSettings.read();
        const facts = FactsSchema.parse({ protectedSchemaHash, readback, record: { entries: record.entries } });
        selected.assertCurrent();
        process.send?.({ kind: "read", id, facts });
      } else if (request.kind === "apply" && database !== undefined) {
        const settings = createSettingsApplicationExecutor(value => {
          admitted.assertProfileRuntime();
          selected.assertCurrent();
          const resolved = resolveConfigWithProvenance(value, request.hostFacts, systemClock, {
            stateRoot: admitted.stateRoot, artifactRoot: admitted.artifactRoot,
          });
          assertProfileBrowserRoot(admitted, resolved.config.paths.browserProfileRoot);
          return resolved;
        }, credentials);
        let committed = false;
        const result = executeSettingsCommand({ authority: {
          withAuthorityTransaction: work => database.withAuthorityTransaction(repositories => {
            selected.assertCurrent();
            const applied = work(repositories);
            selected.assertCurrent();
            return applied;
          }),
          afterAuthorityCommit: publish => database.afterAuthorityCommit(publish),
        }, settings, clock: systemClock, ids: systemIdFactory, settingsCommitted: () => { committed = true; } }, request.command);
        process.send?.({ kind: "command", id, result, committed });
      } else throw unavailable();
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) process.exit(1);
      process.send?.({ kind: "unavailable", id });
    }
  });
  process.send?.({ kind: "ready" });
}

if (isBackendEntrypoint(import.meta.url)) {
  await serve().catch(() => process.exit(1));
}
