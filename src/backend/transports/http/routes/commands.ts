import { z } from "zod";
import { CommandIdSchema, PositiveIntSchema, RunIdSchema, type ActorId } from "../../../../rules/identity/ids.js";
import { CommandRefusal } from "../../../runs/commands/command-refusal.js";
import { BulkRunCommandRequestSchema, DashboardCommandRequestSchema } from "../../../../rules/commands/commands.js";
import { createOperatorCommandIngress } from "../../../runs/commands/operator-command-ingress.js";
import { assertRequestActor } from "../request-identity.js";
import { MalformedCommandJsonError } from "./failure-status.js";

import type { Context, HonoRequest } from "hono";
import type { DashboardApp } from "./api-types.js";
import type { CommandsRouteDeps } from "./commands-types.js";

const CommandPathSchema = z.strictObject({ commandId: CommandIdSchema });
const RetryResultQuerySchema = z.strictObject({
  runId: z.tuple([RunIdSchema]).transform(([runId]) => runId),
  expectedVersion: z.tuple([z.string().regex(/^[1-9][0-9]*$/u).transform(Number).pipe(PositiveIntSchema)])
    .transform(([expectedVersion]) => expectedVersion),
});

async function readCommandJson(request: HonoRequest): Promise<unknown> {
  const text = await request.text();
  try {
    return JSON.parse(text);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    throw new MalformedCommandJsonError(cause);
  }
}

function readCurrentRetryResult(readback: NonNullable<CommandsRouteDeps["retryCommandResult"]>, request: Request,
  lookup: Parameters<NonNullable<CommandsRouteDeps["retryCommandResult"]>["read"]>[0]) {
  let result: ReturnType<typeof readback.read>;
  try {
    result = readback.read(lookup);
  } catch (error) {
    if (!readback.hasCurrentSessionCredential(request)) return { state: "unavailable" } as const;
    throw error;
  }
  return readback.hasCurrentSessionCredential(request) ? result : { state: "unavailable" } as const;
}

function retryResult(c: Context<{ Variables: { requestActorId: ActorId } }>, readback: CommandsRouteDeps["retryCommandResult"]) {
  c.header("Cache-Control", "no-store");
  const request = c.req.raw;
  if (readback === undefined || !readback.hasCurrentSessionCredential(request)) return c.json({ state: "unavailable" });
  const { commandId } = CommandPathSchema.parse(c.req.param());
  const target = RetryResultQuerySchema.safeParse(c.req.queries());
  if (!target.success) return c.json({ state: "unavailable" });
  return c.json(readCurrentRetryResult(readback, request, { commandId, actor: c.get("requestActorId"), target: target.data }));
}

export function registerCommandsRoutes(app: DashboardApp, deps: CommandsRouteDeps): void {
  const operatorCommands = createOperatorCommandIngress({
    clock: deps.clock,
    journal: deps.commandJournal,
    protectedCommandAcceptedAt: deps.protectedCommandAcceptedAt,
    bulkAcceptances: deps.bulkCommandAcceptances,
    resolveIdentityGateAnswer: deps.resolveIdentityGateAnswer,
    resolveGateArmAnswer: deps.resolveGateArmAnswer,
  });

  app.post("/api/v1/commands", async (c) => {
    const body = await readCommandJson(c.req);
    const command = DashboardCommandRequestSchema.safeParse(body);
    if (command.success) assertRequestActor(c.get("requestActorId"), command.data.requestedBy);
    const sample = command.success ? deps.refuseSampleCommand?.(command.data) : undefined;
    if (sample !== undefined) return c.json(sample, 422);
    const result = await operatorCommands.submit(body, async (accepted) => {
      try {
        const resolved = deps.resolveWriteCommand(accepted);
        await deps.intake.prepare(resolved);
        return await deps.commands.submit(resolved);
      } catch (error) {
        if (error instanceof CommandRefusal) return error.result;
        throw error;
      }
    });
    const status = result.state === "conflict" ? 409 : result.state === "rejected" ? 422 : 200;
    return c.json(result, status);
  });

  app.get("/api/v1/worker-commands/:commandId", c => {
    const { commandId } = CommandPathSchema.parse(c.req.param());
    if (deps.workerCommandResult === undefined) throw new Error("worker-command-result-unavailable");
    return c.json(deps.workerCommandResult(commandId));
  });
  app.get("/api/v1/run-commands/:commandId/resume-result", c => {
    const { commandId } = CommandPathSchema.parse(c.req.param());
    if (deps.resumeCommandResult === undefined) throw new Error("resume-command-result-unavailable");
    return c.json(deps.resumeCommandResult(commandId));
  });
  app.get("/api/v1/run-commands/:commandId/retry-result", c => retryResult(c, deps.retryCommandResult));

  app.post("/api/v1/commands/bulk", async (c) => {
    const body = await readCommandJson(c.req);
    const command = BulkRunCommandRequestSchema.safeParse(body);
    if (command.success) assertRequestActor(c.get("requestActorId"), command.data.requestedBy);
    const result = await operatorCommands.executeBulk(
      body,
      (accepted) => deps.commands.executeBulk(accepted),
    );
    return c.json(result, result.state === "refused" ? 422 : 200);
  });
}
