import { z } from "zod";
import { WireErrorSchema } from "../../src/models/dashboard/primitives.js";
import { StartPlanIngressSchema } from "../../src/models/dashboard/start-plan.js";
import { ERROR_CATALOG } from "../../src/models/failures/error-catalog.js";
import { BasicRunCommandKindSchema } from "../../src/models/run/lifecycle-command.js";
import { BulkRunCommandRequestSchema, CommandResultSchema, DashboardCommandRequestSchema, type DashboardCommandRequest } from "../../src/rules/commands/commands.js";

export const INTERACTIVE_WORKFLOW = "person-lookup";
const code = "SAMPLE_RUN_REFUSED";
const message = ERROR_CATALOG[code].text;
const LocalRunCommandSchema = z.union([BasicRunCommandKindSchema, z.enum(["rename", "delete"])]);
const POOL_COMMANDS: ReadonlySet<string> = new Set(["plan-worker-count", "spawn-worker"]);
const MEMBER_COMMANDS: ReadonlySet<string> = new Set(["stop-worker", "pause-worker", "resume-worker", "remove-worker", "retry-worker"]);

const refused = (): Response => Response.json(WireErrorSchema.parse({ state: "error", code, message, retryable: false }), { status: 403 });

function admitsCommand(command: DashboardCommandRequest): boolean {
  switch (command.family) {
    case "start": return command.target.workflowId === INTERACTIVE_WORKFLOW;
    case "run": return LocalRunCommandSchema.safeParse(command.type).success;
    case "notification": return true;
    case "worker-browser": return MEMBER_COMMANDS.has(command.type)
      || POOL_COMMANDS.has(command.type) && "workflowId" in command.target && command.target.workflowId === INTERACTIVE_WORKFLOW;
    default: return false;
  }
}

function commandRefusal(body: unknown): Response | undefined {
  const command = DashboardCommandRequestSchema.safeParse(body);
  if (!command.success) return refused();
  if (admitsCommand(command.data)) return undefined;
  return Response.json(CommandResultSchema.parse({ state: "rejected", commandId: command.data.commandId, code, message }));
}

function bulkRefusal(body: unknown): Response | undefined {
  const command = BulkRunCommandRequestSchema.safeParse(body);
  return command.success ? undefined : refused();
}

function startPlanRefusal(body: unknown): Response | undefined {
  const plan = StartPlanIngressSchema.safeParse(body);
  if (!plan.success) return refused();
  const { workflowId, testSubject, workbookReferences = [] } = plan.data;
  return workflowId === INTERACTIVE_WORKFLOW && testSubject === undefined && workbookReferences.length === 0 ? undefined : refused();
}

const admit = (): undefined => undefined;
const POSTS: ReadonlyMap<string, (body: unknown) => Response | undefined> = new Map([
  ["/api/v1/commands", commandRefusal],
  ["/api/v1/commands/bulk", bulkRefusal],
  ["/api/v1/start-plans", startPlanRefusal],
  ["/api/v1/rerun-warnings", admit],
  ["/api/v1/preflight/rerun", admit],
  ["/api/v1/records/daily/search", admit],
  ["/api/v1/exports/search", admit],
  ["/api/v1/reports/activity/population/selected", admit],
  ["/api/v1/debug/errors", admit],
]);

export async function refuseInteractiveRequest(request: Request): Promise<Response | undefined> {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const check = request.method === "POST" ? POSTS.get(new URL(request.url).pathname) : undefined;
  if (check === undefined) return refused();
  const body: unknown = await request.clone().json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  });
  return body === undefined ? refused() : check(body);
}
