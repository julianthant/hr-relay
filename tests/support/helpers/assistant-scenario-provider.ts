import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createChatGptAccountService } from "../../../src/backend/accounts/chatgpt-account-service.js";
import { ASSISTANT_TOOL_NAMESPACE } from "../../../src/backend/assistant/plugins/registry.js";
import { createChatGptCredentialRepository } from "../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { AssistantInferenceRequestSchema } from "../../../src/models/dashboard/assistant.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import type { manualClock } from "../../../src/rules/time/clock.js";
import type { JsonValue } from "../../../src/rules/validation/canonical-json.js";
import type { createBoundProfileFixture } from "./admission-fixture.js";
import { completedResponseStream, partialTextStream } from "./chatgpt-response-stream.js";

export const MODEL = "gpt-6.1-sol";
export const DAY = "2026-10-12";
const ProviderBody = AssistantInferenceRequestSchema.safeExtend({
  store: z.literal(false), stream: z.literal(true), parallel_tool_calls: z.literal(false), include: z.tuple([z.literal("reasoning.encrypted_content")]),
});
export type ProviderBody = z.infer<typeof ProviderBody>;
export type ProviderStep = string | { readonly tool: string; readonly args: JsonValue } | null;
export type Budget = Readonly<{ largestRequest: number; total: number }>;
export type Measurement = Budget & { readonly contributors: readonly Readonly<{ label: string; tokens: number }>[] };

function providerStream(step: ProviderStep, requestNumber: number): string {
  if (step === null) return partialTextStream("Incomplete synthetic reply");
  const item = typeof step === "string"
    ? { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: step }] }
    : { type: "function_call", namespace: ASSISTANT_TOOL_NAMESPACE, name: step.tool, arguments: JSON.stringify(step.args), call_id: `call-${requestNumber}`, status: "completed" };
  return completedResponseStream([item], MODEL, `response-${requestNumber}`, { input_tokens: 4, output_tokens: 2, total_tokens: 6 });
}

const tokens = (bytes: number): number => Math.ceil(bytes / 4);

export function measure(requests: readonly { raw: string; body: ProviderBody }[]): Measurement {
  let largestRequest = 0, total = 0;
  const bytesByContributor = new Map<string, number>();
  const add = (label: string, component: unknown) => {
    bytesByContributor.set(label, (bytesByContributor.get(label) ?? 0) + Buffer.byteLength(JSON.stringify(component), "utf8"));
  };
  for (const { raw, body } of requests) {
    const requestTokens = tokens(Buffer.byteLength(raw, "utf8"));
    largestRequest = Math.max(largestRequest, requestTokens);
    total += requestTokens;
    for (const toolNamespace of body.tools) add("tool namespace", toolNamespace);
    for (const item of body.input) {
      if (!("type" in item) && item.role === "developer") add("fixed prompt", item);
      if ("type" in item && item.type === "function_call_output") add(`tool result ${item.namespace}.${item.name} (${item.call_id})`, item);
    }
  }
  const contributors = [...bytesByContributor].sort(([, left], [, right]) => right - left).slice(0, 3)
    .map(([label, bytes]) => ({ label, tokens: tokens(bytes) }));
  return { largestRequest, total, contributors };
}

export function assertScenarioBudget(name: string, budget: Budget, measured: Measurement): void {
  const exceeded = (["largestRequest", "total"] as const).filter(limit => measured[limit] > budget[limit]);
  if (exceeded.length === 0) return;
  const contributors = measured.contributors.map(({ label, tokens: count }) => `${label} (${count})`).join(", ");
  throw new Error(`${name} exceeded ${exceeded.join(" and ")}: largest request ${measured.largestRequest} (budget ${budget.largestRequest}), `
    + `scenario total ${measured.total} (budget ${budget.total}). Largest contributors in estimated tokens: ${contributors}`);
}

export async function scenarioProvider(profile: Awaited<ReturnType<typeof createBoundProfileFixture>>, clock: ReturnType<typeof manualClock>) {
  const { admission, stateRoot } = profile;
  const credentials = createChatGptCredentialRepository({ admission, stateRoot });
  await credentials.withLock(async transaction => transaction.replace({
    schemaVersion: 1, revision: 1, hostId: `urn:uuid:${randomUUID()}`, clientId: "oaiapp_fixture",
    registration: { subject: "synthetic-subject", name: "Synthetic", email: "synthetic@example.com" },
    session: { accessToken: "fixture-access", refreshToken: null, idToken: "fixture-id", expiresAt: IsoInstantSchema.parse(`${DAY}T13:00:00.000Z`),
      earliestRefreshAt: null, scopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"], usePlan: true, usage: "available" },
  }, null));

  const requests: { raw: string; body: ProviderBody }[] = [];
  let pending: ProviderStep[] = [], transportError: unknown;
  const account = createChatGptAccountService({ admission, stateRoot, clock, async fetch(url, init) {
    try {
      if (url === "https://api.openai.com/v1/models") {
        return Response.json({ models: [{ slug: MODEL, display_name: "Synthetic", visibility: "list" }] });
      }
      assert.equal(url, "https://api.openai.com/v1/responses", "unexpected synthetic provider URL");
      assert.equal(init?.method, "POST");
      const raw = init?.body;
      assert.ok(typeof raw === "string", "provider request must have a JSON body");
      requests.push({ raw, body: ProviderBody.parse(JSON.parse(raw)) });
      const step = pending.shift();
      assert.ok(step !== undefined, "provider received a request without an answer in the turn script");
      return new Response(providerStream(step, requests.length), { headers: { "content-type": "text/event-stream" } });
    } catch (error) {
      transportError = error;
      throw error;
    }
  } });
  return { account, requests, get transportError() { return transportError; }, get pending() { return pending; },
    script(steps: readonly ProviderStep[]) { pending = [...steps]; } };
}
