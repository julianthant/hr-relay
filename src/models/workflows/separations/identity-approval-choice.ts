import { z } from "zod";

export const IdentityApprovalShapeSchema = z.enum(["one-click", "choose-a-candidate", "type-the-eid"]);
export const IdentityApprovalChoiceSchema = z.enum(["checked", "name-search", "manual"]);
