import { z } from "zod";

export const SurfaceEgressSchema = z.enum([
  /** Served over the loopback dashboard to the one authorized operator. */
  "operator-loopback",
  /** A row in the authority database, re-served and retained. */
  "durable-authority",
  /** Bytes written to a file under the state root and never pruned. */
  "durable-file",
  /** Bytes handed to a third party — today, an AI provider. */
  "process-egress",
  /** Text the operating system renders, possibly on a locked screen. */
  "os-notification",
]);
export type SurfaceEgress = z.infer<typeof SurfaceEgressSchema>;

export const LeafOriginSchema = z.enum([
  "repository-authored",
  "operator-authored",
  "declared-redacted",
  "local-filesystem-name",
  "captured-hr-value",
  "protected-value",
  "external-text",
]);
export type LeafOrigin = z.infer<typeof LeafOriginSchema>;

export const SurfaceLeafOriginSchema = z.strictObject({
  surface: z.string().min(1),
  path: z.string().min(1),
  origin: LeafOriginSchema,
  /** Required exactly when the egress matrix says the origin needs one. */
  exception: z.string().min(40).optional(),
});
export type SurfaceLeafOrigin = z.infer<typeof SurfaceLeafOriginSchema>;

export interface RedactionSurface {
  readonly id: string;
  readonly egress: SurfaceEgress;
  /** The repo-relative module that owns the schema. */
  readonly module: string;
  readonly schema: z.ZodType;
}
