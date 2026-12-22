import { captureHistoricalSession } from "./historical-runtime.js";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import * as context from "../../../../src/backend/app/composition/dashboard/profile-context.js";
import { composeDashboardApplication as compose } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { seedHistoricalProfile } from "./historical-profile.js";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeLifetimeLock } from "./runtime-lifetime.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";

const applications = new Map<number, { ctx: context.ProfileContext; draft: ReturnType<ReturnType<typeof captureHistoricalSession>["draft"]> }>();

export async function composeDashboardApplication(input: Parameters<typeof compose>[0]) {
  const { admission } = input;
  assert.ok(admission, "dashboard fixture requires an admitted machine");
  using session = captureHistoricalSession(admission);
  const capture = vi.spyOn(context, "profileContext");
  try {
    const app = await compose(input);
    const owner = capture.mock.results.findLast(result => result.type === "return" && result.value.machine === admission);
    if (owner?.type !== "return") throw new Error("missing dashboard fixture owner");
    applications.set(app.port, { ctx: owner.value, draft: session.draft() });
    let stopping: Promise<void> | undefined;
    return { ...app, stop: () => stopping ??= app.stop().finally(() => { applications.delete(app.port); }) };
  } finally { capture.mockRestore(); }
}

export function historicalDraft(base: string, ucpathUsername = "fixture@ucsd.edu") {
  const owner = applications.get(Number(new URL(base).port));
  const ctx = owner?.ctx;
  if (!owner || !ctx || ctx.sessions.selection || ctx.sessions.onboardingSelection) throw new Error("unexpected fixture owner");
  const result = owner.draft({ firstName: "Fixture", lastName: "Operator",
    ucpathUsername, ucpathPassword: "disposable-fixture-password", createdAt: ctx.clock.now().toISOString() });
  if (result.state !== "onboarding") throw new Error(result.code);
  const { token, ...draft } = result;
  const sessionId = randomUUID();
  ctx.sessions.onboardingSelection = { sessionId, token, operationId: draft.operationId, profileId: draft.profileId };
  const request = new Request(base, { headers: { host: new URL(base).host } });
  return { draft, credential: ctx.credential(request, sessionId, "draft") };
}

export async function readyPublicSignUp(base: string, methods: "confirmed" | "detected" = "confirmed", email: string | null = "fixture@ucsd.edu") {
  const post = (path: string, body: unknown, credential?: string) => fetch(`${base}${path}`, { method: "POST",
    headers: { origin: base, "content-type": "application/json", ...(credential === undefined ? {} : { "x-relay-session": credential }) }, body: JSON.stringify(body) });
  const { draft, credential } = historicalDraft(base, email ?? "fixture@ucsd.edu");
  const started = await post("/api/v1/profile/onboarding/duo/start", { operationId: draft.operationId, method: "key" }, credential);
  const pending = PublicProfileStateSchema.parse(await started.json());
  assert.equal(pending.state, "onboarding");
  if (pending.state !== "onboarding") throw new Error("fixture actual Duo attempt required");
  assert.equal(pending.methods.key.state, methods === "detected" ? "complete" : "pending");
  if (methods === "confirmed") {
    const confirmed = await post("/api/v1/profile/onboarding/duo/confirm", {
      operationId: draft.operationId, method: "key", attemptId: pending.methods.key.attemptId, operatorConfirmed: true }, credential);
    const result = PublicProfileStateSchema.parse(await confirmed.json());
    assert.equal(result.state, "onboarding");
    if (result.state !== "onboarding") throw new Error("fixture confirmed Duo draft required");
    assert.equal(result.methods.key.state, "complete");
    assert.equal(result.step, "ready");
  }
  return { post, credential, draft, finish: () => post("/api/v1/profile/onboarding/complete", { operationId: draft.operationId }, credential) };
}

export async function publicProfileShellFixture(lifetime?: Parameters<typeof acquireEntrypointAdmission>[2], mode: "exclusive" | "shared" = "exclusive") {
  const controller = lifetime ?? await runtimeLifetimeLock();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "public-profile-shell-")));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(root, name));
  const machine = acquireEntrypointAdmission(root, mode, controller);
  mkdirSync(join(root, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  return { root, lifetime: controller, machine };
}

export async function seedHistoricalPerson(machine: Awaited<ReturnType<typeof publicProfileShellFixture>>["machine"], login: { email: string; password: string }) {
  await seedHistoricalProfile(machine, { ...login, firstName: "Fixture", lastName: "Operator", createdAt: "2026-10-01T12:00:00.000Z" }, "ready");
}
