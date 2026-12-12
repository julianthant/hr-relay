import { compareIdentity } from "./identity-comparisons.js";
import { SeparationsProtectedInputBindingsSchema, type ProtectedInputBinding } from "../../models/write-safety/protected-input.js";
import { IdentityApprovalShapeSchema } from "../../models/workflows/separations/identity-approval-choice.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { FingerprintSchema, EidSchema, IsoInstantSchema } from "../identity/ids.js";
import type { Eid, Fingerprint } from "../identity/ids.js";
import { NameSimilarityTierSchema, classifyNameSimilarity } from "../matching/name-match.js";
import { sha256Hex } from "../validation/sha256.js";
import type { UcpathCandidate, UcpathPersonSelection } from "../../models/systems/ucpath/search-person-org.js";
import type { UcpathJobSummary } from "../../models/ui/ucpath-job-summary.js";
import { JobSummaryClassificationSchema, classifyJobSummary } from "./job-summary-classification.js";
import type { JobSummaryClassification } from "./job-summary-classification.js";
import { SeparationWritePlanSchema } from "./write-plan.js";
import type { SeparationWritePlan } from "./write-plan.js";
import { UcpathEmployeeStatusSchema } from "../../models/systems/ucpath/search-person-org.js";

export const IdentityEidSourceSchema = z.enum(["document-eid", "canonical-eid", "name-resolved", "operator-entered"]);
type IdentityEidSource = z.infer<typeof IdentityEidSourceSchema>;

const IdentityCandidateSchema = z.strictObject({
  eid: EidSchema,
  name: z.string().min(1),
  department: z.string().min(1),
  jobTitle: z.string().min(1),
  employeeStatus: UcpathEmployeeStatusSchema,
});
type IdentityCandidate = z.infer<typeof IdentityCandidateSchema>;

const IdentityComparisonFieldSchema = z.enum([
  "name",
  "eid",
  "employment",
  "name-search",
]);

const IdentityFieldComparisonSchema = z.strictObject({
  field: IdentityComparisonFieldSchema,
  documentValue: z.string().min(1),
  ucpathValue: z.string().min(1),
  agrees: z.boolean(),
  note: z.string().min(1),
});
type IdentityFieldComparison = z.infer<typeof IdentityFieldComparisonSchema>;

export function employeeIdFromLookupComparison({ field, documentValue }: IdentityFieldComparison): Eid | undefined {
  if (field !== "name-search") return undefined;
  const parsed = EidSchema.safeParse(documentValue);
  return parsed.success ? parsed.data : undefined;
}

const IdentityNameSearchSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("resolved"),
    candidate: IdentityCandidateSchema,
    candidateEids: z.array(EidSchema).min(1),
  }),
  z.strictObject({
    status: z.literal("ambiguous"),
    candidateEids: z.array(EidSchema).min(2),
  }),
  z.strictObject({
    status: z.literal("not-found"),
    candidateEids: z.array(EidSchema).max(0),
  }),
]);

type IdentityApprovalShape = z.infer<typeof IdentityApprovalShapeSchema>;

export const IdentityEvidencePacketSchema = z.strictObject({
  protectedBindings: SeparationsProtectedInputBindingsSchema.optional(),
  documentNumber: z.string().min(1),
  emplId: EidSchema,
  emplIdSource: IdentityEidSourceSchema,
  documentEidText: z.string().min(1),
  documentName: z.string().min(1),
  ucpathName: z.string().min(1),
  nameTier: NameSimilarityTierSchema,
  comparisons: z.array(IdentityFieldComparisonSchema).min(1),
  nameSearch: IdentityNameSearchSchema,
  jobs: JobSummaryClassificationSchema,
  plan: SeparationWritePlanSchema,
  approvableEids: z.array(EidSchema).min(1),
  approvalShape: IdentityApprovalShapeSchema,
  observedAt: IsoInstantSchema,
});
export type IdentityEvidencePacket = z.infer<typeof IdentityEvidencePacketSchema>;

export function deriveIdentityEvidenceDigest(packet: IdentityEvidencePacket): Fingerprint {
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:identity-evidence:v1\u0000${canonicalJsonStringify(IdentityEvidencePacketSchema.parse(packet))}`,
  ));
}

function candidateFrom(candidate: UcpathCandidate): IdentityCandidate {
  return IdentityCandidateSchema.parse({
    eid: candidate.emplId,
    name: candidate.name,
    department: candidate.department,
    jobTitle: candidate.jobTitle,
    employeeStatus: candidate.employeeStatus,
  });
}

function nameSearchFrom(selection: UcpathPersonSelection): z.infer<typeof IdentityNameSearchSchema> {
  if (selection.status === "resolved") {
    return IdentityNameSearchSchema.parse({
      status: "resolved",
      candidate: candidateFrom(selection.selected),
      candidateEids: selection.candidateEids,
    });
  }
  return IdentityNameSearchSchema.parse(
    selection.status === "ambiguous"
      ? { status: "ambiguous", candidateEids: selection.candidateEids }
      : { status: "not-found", candidateEids: [] },
  );
}
function deriveApprovalShape(input: Readonly<{
  nameTier: z.infer<typeof NameSimilarityTierSchema>;
  emplIdSource: IdentityEidSource;
  documentEidConflicts: boolean;
  nameSearchStatus: "resolved" | "ambiguous" | "not-found";
  nameSearchAgrees: boolean;
  disposition: JobSummaryClassification["disposition"];
}>): IdentityApprovalShape {
  if (input.nameTier === "different"
    || input.documentEidConflicts
    || input.emplIdSource === "name-resolved"
    || input.disposition === "indeterminate-status") return "type-the-eid";
  if (input.nameTier === "similar"
    || input.nameSearchStatus === "ambiguous"
    || !input.nameSearchAgrees
    || (input.disposition !== "single-active-job" && input.disposition !== "sole-record")) return "choose-a-candidate";
  return "one-click";
}

interface IdentityEvidenceInput {
  readonly protectedBindings?: readonly ProtectedInputBinding[];
  readonly documentNumber: string;
  readonly documentName: string;
  readonly documentEidText: string;
  readonly emplIdSource: IdentityEidSource;
  readonly documentEidConflicts: boolean;
  readonly jobSummary: UcpathJobSummary;
  readonly nameSelection: UcpathPersonSelection;
  readonly searchedEmployeeId?: Eid | undefined;
  readonly plan: SeparationWritePlan;
}

export function buildIdentityEvidencePacket(
  input: IdentityEvidenceInput,
): IdentityEvidencePacket {
  const jobs = classifyJobSummary(input.jobSummary.jobRows);
  const nameSearch = nameSearchFrom(input.nameSelection);
  const nameTier = classifyNameSimilarity(input.documentName, input.jobSummary.displayedName);
  const nameSearchEid = nameSearch.status === "resolved" ? nameSearch.candidate.eid : undefined;
  const nameSearchAgrees = nameSearchEid === input.jobSummary.emplId;
  const comparisons = compareIdentity(input, { jobs, nameTier, nameSearch }, nameSearchAgrees);

  const approvableEids = input.emplIdSource === "operator-entered" ? [input.jobSummary.emplId] : [...new Set([
    input.jobSummary.emplId,
    ...nameSearch.candidateEids,
  ])];

  return protectIdentityEvidencePacket(IdentityEvidencePacketSchema.parse({
    documentNumber: input.documentNumber,
    emplId: input.jobSummary.emplId,
    emplIdSource: input.emplIdSource,
    documentEidText: input.documentEidText,
    documentName: input.documentName,
    ucpathName: input.jobSummary.displayedName,
    nameTier,
    comparisons,
    nameSearch,
    jobs,
    plan: SeparationWritePlanSchema.parse(input.plan),
    approvableEids,
    approvalShape: deriveApprovalShape({
      nameTier,
      emplIdSource: input.emplIdSource,
      documentEidConflicts: input.documentEidConflicts,
      nameSearchStatus: nameSearch.status,
      nameSearchAgrees,
      disposition: jobs.disposition,
    }),
    observedAt: input.jobSummary.observedAt,
  }), input.protectedBindings);
}

export function protectIdentityEvidencePacket(packet: IdentityEvidencePacket, bindings?: readonly ProtectedInputBinding[]): IdentityEvidencePacket {
  if (bindings === undefined || !bindings.some(({ inputPath }) => inputPath === "documentNumber")) return packet;
  return IdentityEvidencePacketSchema.parse({ ...packet, protectedBindings: bindings,
    documentNumber: "protected document", plan: packet.plan.state === "planned"
      ? { ...packet.plan, document: { ...packet.plan.document, documentNumber: "protected document" } } : packet.plan });
}
