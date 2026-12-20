import { z } from "zod";

export const PackageVersionSchema = z.strictObject({ version: z.string().min(1) }).loose();
