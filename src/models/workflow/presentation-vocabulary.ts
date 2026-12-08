import { z } from "zod";

export const DetailDisplayKindSchema = z.enum(["text", "eid", "date", "count", "badge", "person-name"]);
export const CoveragePointKindSchema = z.enum(["branch-case", "gate", "delegation", "transaction"]);
export const GateResolverKindSchema = z.enum(["operator", "children-terminal", "external"]);
export const RunOutcomeToneSchema = z.enum(["success", "warning", "neutral"]);
export const RowShapeSchema = z.enum(["single", "preview", "operation", "operation-member"]);
