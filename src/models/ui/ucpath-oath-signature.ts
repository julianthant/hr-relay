import { z } from "zod";
import type { MutationCapability } from "./driver.js";
import type { OathProfile, OathSubject, OathTarget } from "../systems/ucpath/oath-signature.js";

const OathDisplayedEidSchema = z.literal("ucpath.oath.displayed-eid").brand<"ObservationId">();
export const UCPATH_OATH_DISPLAYED_EID = OathDisplayedEidSchema.parse("ucpath.oath.displayed-eid");

export const UcpathOathDriverSchema = z.strictObject({
  readOathProfile: z.custom<(input: OathSubject) => Promise<OathProfile>>(value => typeof value === "function"),
  stageOathSignature: z.custom<(input: OathTarget) => Promise<OathProfile>>(value => typeof value === "function"),
  saveOathSignature: z.custom<(input: OathTarget, capability: MutationCapability) => Promise<OathProfile>>(value => typeof value === "function"),
});
export type UcpathOathDriver = z.output<typeof UcpathOathDriverSchema>;
