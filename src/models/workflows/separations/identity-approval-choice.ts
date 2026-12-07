import { z } from "zod";

export const IdentityApprovalChoiceSchema = z.enum(["checked", "name-search", "manual"]);
