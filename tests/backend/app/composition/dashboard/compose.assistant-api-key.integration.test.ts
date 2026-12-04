import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as access from "../../../../../src/backend/accounts/assistant-api-key-account.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { ASSISTANT_DEFAULT_MODEL } from "../../../../../src/models/dashboard/assistant.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { deriveDiagnosticContentDigest, planDiagnosticRetention } from "../../../../../src/models/trust/diagnostic-capture.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { clientDoor, send, withServedAssistant, type ServedAssistantFixture } from "../../../../support/helpers/backend/served-assistant.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

function seedRunAndBundle({ context, clock }: ServedAssistantFixture) {
  const active = context.database.authority.runtimeConfig.get();
  if (active === undefined) throw new Error("fixture has no active settings");
  const runId = randomUUID(), bundleId = randomUUID(), now = clock.now().toISOString();
  const candidate = RunRecordSchema.parse(personLookupQueuedRun({ runId, itemId: runId }));
  const run = RunRecordSchema.parse({ ...candidate, createdAt: now, updatedAt: now, envelope: { ...candidate.envelope,
    enqueuedAt: now, configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint } });
  const bundle = { bundleId, runId, origin: { kind: "operator-request" as const, requestedBy: "local-operator" }, createdAt: now,
    configFingerprint: run.envelope.configFingerprint, descriptorFingerprint: run.envelope.contractFingerprint,
    redaction: { fields: [], warnings: [] }, retention: planDiagnosticRetention({ capturedAt: now, request: { kind: "ordinary" } }), attachments: [] };
  context.database.withAuthorityTransaction(repositories => {
    expect(repositories.runs.enqueue(run).state).toBe("inserted");
    createTimelineEmitter({ repository: repositories.timelineEvents, clock }).emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run" }));
    repositories.diagnosticBundles.insert({ ...bundle, contentDigest: deriveDiagnosticContentDigest({ ...bundle, capturedAt: now }) });
  });
  return { runId, bundleId };
}

it("keeps the API bearer out of served replies, stored history, logs and diagnostic bundles", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "relay-assistant-key-privacy-")), keyFile = join(root, "openai-api-key.env");
  const key = "synthetic-assistant-privacy-fixture-value";
  writeFileSync(keyFile, `OPENAI_API_KEY=${key}\n`, { mode: 0o600 });
  const composeCopyAccess = access.createCopyAssistantAccess;
  const provider = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("Authorization") === `Bearer ${key}`).toBe(true);
    if (new URL(url instanceof Request ? url.url : url).pathname === "/v1/models") return Response.json({ data: [{ id: ASSISTANT_DEFAULT_MODEL }] });
    expect(typeof init?.body === "string" && init.body.includes(key)).toBe(false);
    return Response.json({ id: "echo", model: ASSISTANT_DEFAULT_MODEL, status: "completed", output: [
      { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: key.slice(0, 21) }, { type: "output_text", text: key.slice(21) }] },
    ] });
  });
  const injection = vi.spyOn(access, "createCopyAssistantAccess").mockImplementation((_profile, runtime, subscription) =>
    composeCopyAccess("development", runtime, subscription, { keyFile, fetch: provider }));
  try {
    await withServedAssistant(async fixture => {
      const { context, origin, originalFetch } = fixture;
      const { runId, bundleId } = seedRunAndBundle(fixture);
      const account = await originalFetch(`${origin}/api/v1/settings/chatgpt-account`);
      expect(await account.json()).toMatchObject({ assistantAccess: { mode: "api-key", apiKeyAvailable: true } });
      const client = createDashboardClient({ baseUrl: origin });
      expect(await send(clientDoor(client), { message: "Say hello" })).toMatchObject({ state: "refused", code: "ASSISTANT_INVALID" });
      expect(provider).toHaveBeenCalledTimes(2);
      for (const route of ["settings/chatgpt-account", "assistant/history", `runs/${runId}`, `runs/${runId}/log-search?q=hello`, `diagnostic-bundles/${bundleId}/manifest`]) {
        const response = await originalFetch(`${origin}/api/v1/${route}`);
        expect(response.status, route).toBe(200);
        expect((await response.text()).includes(key), route).toBe(false);
      }
      const state = context.admission.stateRoot;
      const files = readdirSync(state, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile());
      expect(files.map(file => file.name)).not.toContain("assistant-access.json");
      for (const file of files) {
        expect(readFileSync(join(file.parentPath, file.name)).includes(key), file.name).toBe(false);
      }
    });
  } finally { injection.mockRestore(); rmSync(root, { recursive: true, force: true }); }
});
