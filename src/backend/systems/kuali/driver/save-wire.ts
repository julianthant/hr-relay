import type { ChecklistOwner } from "./separation-checklist.js";
import type { Request, Response } from "playwright";
import { z } from "zod";
import { JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import { KualiActionIdSchema } from "../../../../models/ui/kuali-rrss-document.js";
import {
  KUALI_FINALIZATION_FIELD_NAMES,
  KUALI_RRSS_FINALIZATION_FORM_KEYS,
  KUALI_RRSS_FINALIZATION_WIRE_ASSERTED,
  KualiSaveRefusedError,
} from "../../../../models/ui/kuali-separation-finalization.js";
import type { KualiFinalizationFields } from "../../../../models/ui/kuali-separation-finalization.js";
import { KUALI_HOST } from "./document-page.js";

const KUALI_GRAPHQL_PATH = "/app/api/v0/graphql";
export const KUALI_SUBMIT_OPERATION = "submitDocumentV2";

export function isKualiGraphqlUrl(url: URL): boolean {
  return url.origin === `https://${KUALI_HOST}` && url.pathname === KUALI_GRAPHQL_PATH;
}

export function graphqlDocumentSignature(query: string): string {
  return query.trim().replace(/\s+/gu, " ");
}

const SAVE_DOCUMENT_SIGNATURE = graphqlDocumentSignature(`mutation submitDocumentV2($documentId: ID!, $data: JSON, $actionId: ID!, $status: String, $comment: String, $timeZone: String, $overriddenFields: [String!]) {
  submitDocumentV2(
    id: $documentId
    data: $data
    actionId: $actionId
    status: $status
    comment: $comment
    timeZone: $timeZone
    overriddenFields: $overriddenFields
  ) {
    id
    status
    label
    documentSetId
    validations {
      formKeys
      label
      message
      __typename
    }
    query {
      viewer {
        id
        actionCount
        __typename
      }
      myDrafts(args: {skip: 0, limit: 1}) {
        totalCount
        __typename
      }
      __typename
    }
    __typename
  }
}`);

export const WireDocumentIdSchema = z.string().min(1).refine(id => id === id.trim());

const SubmitVariablesSchema = z.strictObject({
  actionId: KualiActionIdSchema,
  documentId: WireDocumentIdSchema,
  status: z.string(),
  timeZone: z.literal("America/Los_Angeles"),
  overriddenFields: z.tuple([]),
  data: z.record(z.string(), JsonValueSchema),
});
const SubmitRequestSchema = z.strictObject({
  operationName: z.literal(KUALI_SUBMIT_OPERATION),
  query: z.string().min(1),
  variables: SubmitVariablesSchema,
});
const SubmitResponseSchema = z.object({
  errors: z.array(z.object({ message: z.string() }).loose()).optional(),
  data: z.object({
    submitDocumentV2: z.object({
      status: z.string(),
      validations: z.unknown(),
    }).loose().nullish(),
  }).loose().nullish(),
});

export type StagedExpectation = Readonly<{
  kind: "finalization";
  owner: ChecklistOwner;
  verifyAction: () => Promise<void>;
  actionId: string;
  documentId: string;
  documentNumber: string;
  fields: KualiFinalizationFields;
}>;
export function validatedStagedSave(request: Request, expected: StagedExpectation): string {
  let parsed: unknown;
  try {
    parsed = request.postDataJSON();
  } catch {
    throw new Error(
      `Kuali Save on document ${expected.documentNumber} issued an unreadable request body`,
    );
  }
  const submit = SubmitRequestSchema.safeParse(parsed);
  if (!submit.success) {
    throw new Error(
      `Kuali Save on document ${expected.documentNumber} issued a request outside the known save shape`,
    );
  }
  if (graphqlDocumentSignature(submit.data.query) !== SAVE_DOCUMENT_SIGNATURE) {
    throw new Error(`Kuali Save on document ${expected.documentNumber} did not carry the single supported Save operation`);
  }
  const { actionId, documentId, data, status } = submit.data.variables;
  if (status !== "saved") {
    throw new Error(
      `Kuali Save on document ${expected.documentNumber} used a save status other than "saved"`,
    );
  }
  if (actionId !== expected.actionId) {
    throw new Error(
      `Kuali Save targeted action ${actionId} but the staged document ${expected.documentNumber} `
      + `is action ${expected.actionId}`,
    );
  }
  if (documentId !== expected.documentId) {
    throw new Error(`Kuali Save targeted a different document ID for staged document ${expected.documentNumber}`);
  }
  for (const field of KUALI_FINALIZATION_FIELD_NAMES) {
    const formKey = KUALI_RRSS_FINALIZATION_FORM_KEYS[field];
    if (formKey === null) {
      throw new Error(
        `Kuali finalization field ${field} has no observed formKey`,
      );
    }
    const sent = data[formKey];
    if (sent === undefined || sent === null
      || (KUALI_RRSS_FINALIZATION_WIRE_ASSERTED.includes(field) && sent !== expected.fields[field])) {
      throw new Error(
        `Kuali Save on document ${expected.documentNumber} did not carry the staged ${field} at formKey ${formKey}`,
      );
    }
  }
  return JSON.stringify(submit.data);
}

export async function assertSubmitNotRefused(assertCurrent: () => void, response: Response, documentNumber: string): Promise<void> {
  if (!response.ok()) {
    throw new Error(
      `Kuali answered HTTP ${String(response.status())} to the save on document ${documentNumber}; `
      + "the write was refused at the transport level",
    );
  }
  let body: unknown;
  try {
    assertCurrent();
    body = await response.json();
  } catch (error) {
    assertCurrent();
    throw new Error(
      `Kuali's answer to the save on document ${documentNumber} was not readable JSON; the outcome is unknown`,
      { cause: error },
    );
  }
  assertSaveResult(body, documentNumber);
  assertCurrent();
}

function assertSaveResult(body: unknown, documentNumber: string): void {
  const parsed = SubmitResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      `Kuali's answer to the save on document ${documentNumber} does not match the known save-response `
      + `shape: ${parsed.error.message}`,
    );
  }
  if (parsed.data.errors !== undefined && parsed.data.errors.length > 0) {
    throw new KualiSaveRefusedError({
      documentNumber,
      refusal: parsed.data.errors.map((entry) => entry.message).join("; "),
    });
  }
  const result = parsed.data.data?.submitDocumentV2 ?? undefined;
  if (result === undefined || result === null) {
    throw new Error(
      `Kuali's answer to the save on document ${documentNumber} carried no ${KUALI_SUBMIT_OPERATION} result`,
    );
  }
  if (result.status !== "Ok") {
    throw new KualiSaveRefusedError({
      documentNumber,
      refusal: `${KUALI_SUBMIT_OPERATION} reported status ${JSON.stringify(result.status)}`,
    });
  }
  if (result.validations !== null && result.validations !== undefined) {
    throw new KualiSaveRefusedError({
      documentNumber,
      refusal: `${KUALI_SUBMIT_OPERATION} returned validations: `
        + JSON.stringify(result.validations).slice(0, 400),
    });
  }
}
