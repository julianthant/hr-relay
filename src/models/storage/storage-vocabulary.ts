import { z } from "zod";

export const AuthorityTableClassificationSchema = z.enum(["authority", "projection"]);
export const StoredArtifactKindSchema = z.enum(["imported", "generated", "extracted"]);
