import { z } from "zod";
import { EidSchema, IsoInstantSchema } from "../../rules/identity/ids.js";
import { UcpathUsDateSchema } from "./ucpath-smart-hr-termination.js";

export const CompensationTimecardInputSchema = z.strictObject({ emplId: EidSchema, expectedName: z.string().min(1), rangeStart: UcpathUsDateSchema, rangeEnd: UcpathUsDateSchema });
export const CompensationTimecardReadSchema = CompensationTimecardInputSchema.extend({ lastDateWorked: UcpathUsDateSchema.nullable(),
  lastClockInDate: UcpathUsDateSchema.nullable(), observedAt: IsoInstantSchema, complete: z.literal(true) });
export const CompensationTimecardDriverSchema = z.strictObject({ readCompensationWorkHistory: z.custom<(
  input: z.output<typeof CompensationTimecardInputSchema>, capture: () => Promise<void>,
) => Promise<z.output<typeof CompensationTimecardReadSchema>>>(value => typeof value === "function") });
