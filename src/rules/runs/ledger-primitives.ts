/** Browser-reachable modules share these enums without importing node:crypto. */
import { z } from "zod";
import { CommittedWriteProofSourceSchema, WriteCompletionKindSchema } from "../../models/write-safety/write-resolution.js";

/** How a filed write was proved complete. */
export type LedgerCompletionKind = z.infer<typeof WriteCompletionKindSchema>;

/** Where the proof came from — ref write-safety's three sources and no others. */
export type LedgerProofSource = z.infer<typeof CommittedWriteProofSourceSchema>;
