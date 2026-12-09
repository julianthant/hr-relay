import { z } from "zod";
import {
  WorkflowBootstrapPrimitiveSchema,
  createFrontendBootstrapWireSchema,
  refineFrontendBootstrapWire,
  type FrontendBootstrapWire,
  type WorkflowBootstrapPrimitive,
} from "../../../models/dashboard/bootstrap.js";
import { schemaError } from "../errors.js";

export const BOOTSTRAP_WORKFLOWS_PER_TURN = 4;

const ShellSchema = createFrontendBootstrapWireSchema({ workflow: z.unknown() });
const AssembledSchema = createFrontendBootstrapWireSchema({ workflow: z.custom<WorkflowBootstrapPrimitive>() })
  .superRefine(refineFrontendBootstrapWire);

export function yieldToMainThread(): Promise<void> {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

function parseWorkflow(element: unknown, index: number): WorkflowBootstrapPrimitive {
  const result = WorkflowBootstrapPrimitiveSchema.safeParse(element);
  if (result.success) return result.data;
  throw new z.ZodError(result.error.issues.map(issue => ({ ...issue, path: ["workflows", index, ...issue.path] })));
}

async function parseInChunks(body: unknown, yieldTurn: () => Promise<void>): Promise<FrontendBootstrapWire> {
  const shell = ShellSchema.parse(body);
  const workflows: WorkflowBootstrapPrimitive[] = [];
  for (const [index, element] of shell.workflows.entries()) {
    if (index > 0 && index % BOOTSTRAP_WORKFLOWS_PER_TURN === 0) await yieldTurn();
    workflows.push(parseWorkflow(element, index));
  }
  return AssembledSchema.parse({ ...shell, workflows });
}

export async function parseBootstrapInChunks(
  context: string,
  body: unknown,
  yieldTurn: () => Promise<void> = yieldToMainThread,
): Promise<FrontendBootstrapWire> {
  try {
    return await parseInChunks(body, yieldTurn);
  } catch (error) {
    throw schemaError(context, error);
  }
}
