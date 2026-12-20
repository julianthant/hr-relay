import { z } from "zod";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";
import { ProcessEidRoster } from "./roster.js";
import { PROCESS_EID_ROW_EXAMPLE } from "../process-eid-row/input.js";
export const ProcessEidInput = z.strictObject({ source: z.literal("roster"), roster: ProcessEidRoster.optional() });
export const ProcessEidCanonicalValue = ProcessEidInput.extend({ roster: ProcessEidRoster });
export const PROCESS_EID_EXAMPLE = { source: "roster", roster: { rows: [PROCESS_EID_ROW_EXAMPLE], skipped: [], hasRows: true } } satisfies z.input<typeof ProcessEidCanonicalValue>;
export const ProcessEidCanonicalInput = defineCanonicalInput(ProcessEidInput, ProcessEidCanonicalValue, [PROCESS_EID_EXAMPLE]);
