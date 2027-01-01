import { z } from "zod";

export const WorkbookRowSubjectSchema = z.enum(["person", "record"]);
export const WorkbookRowResolutionReasonSchema = z.enum(["row-missing", "row-ambiguous"]);

export const WorkbookReceiptStateSchema = z.enum(["applied", "resolve-required", "refused"]);

export const WorkbookIdSchema = z.string().min(1);

export const WorkbookRevisionSchema = z.number().int().positive();

export const NameSchema = z.string().refine(value => value.trim().length > 0);

export const IndexSchema = z.number().int().nonnegative();

export const WorkbookMappedBasisSchema = z.enum(["header", "values", "manual", "unmapped"]);

export const WorkbookReferenceRowStateSchema = z.enum(["matched", "missing", "ambiguous"]);
export const CustomRosterFieldIdSchema = z.string().regex(/^roster\.[a-zA-Z][a-zA-Z\d]*$/u);
export const WorkbookCoverageReasonSchema = z.enum(["WORKBOOK_FIELDS_MISSING", "WORKBOOK_FIELDS_DUPLICATE"]);
