import { z } from "zod";

export const RunLifecycleOperationSchema = z.enum([
  "application-admission", "delegation-invocation", "delegation-admission", "delegation-settlement",
  "delegation-retry", "delegation-refresh", "create", "claim-next", "transition", "recover-crash",
  "renew-claim", "worker-transition", "pause", "resume", "acknowledge-pause", "terminalize",
  "requeue", "retry", "recover", "delete", "purge", "clear-history",
]);
export const BasicRunCommandKindSchema = z.enum(["retry", "pause", "resume", "cancel", "bump"]);
export const AssistantRunActionSchema = BasicRunCommandKindSchema.extract(["pause", "resume", "cancel"]);
