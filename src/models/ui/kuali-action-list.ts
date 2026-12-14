import { z } from "zod";
import { IsoInstantSchema, PageStateIdSchema, ScreenIdSchema } from "../../rules/identity/ids.js";
import { ElementIdSchema, ObservationIdSchema } from "../../rules/identity/ids.js";
import { KualiActionIdSchema, KualiDocumentNumberSchema } from "./kuali-document-identity.js";

export const KUALI_ACTION_LIST_SCREEN = ScreenIdSchema.parse("kuali.action-list");

export const KUALI_ACTION_LIST_SEARCH_INPUT = ElementIdSchema.parse(
  "kuali.action-list.search-input",
);
export const KUALI_ACTION_LIST_SEARCH_GO_BUTTON = ElementIdSchema.parse(
  "kuali.action-list.search-go-button",
);
export const KUALI_ACTION_LIST_DOCUMENT_LINK = ElementIdSchema.parse(
  "kuali.action-list.document-link",
);

export const KUALI_ACTION_LIST_READY = PageStateIdSchema.parse("kuali.action-list.ready");

export const KUALI_ACTION_LIST_MATCHED_NUMBER = ObservationIdSchema.parse(
  "kuali.action-list.matched-document-number",
);

export const KualiSpaceIdSchema = z.string().regex(
  /^[0-9a-f]{24}$/u,
  "Kuali space id must be 24 hex characters",
);

export const KualiActionListLinkSchema = z.strictObject({
  name: z.string(),
  href: z.string().nullable(),
});
export type KualiActionListLink = z.infer<typeof KualiActionListLinkSchema>;

export const KualiActionListObservationSchema = z.strictObject({
  pageStateId: z.literal(KUALI_ACTION_LIST_READY),
  space: KualiSpaceIdSchema,
  requestedDocumentNumber: KualiDocumentNumberSchema,
  matchedLinks: z.array(KualiActionListLinkSchema),
  listedDocumentNumbers: z.array(z.string()),
  observedAt: IsoInstantSchema,
});
export type KualiActionListObservation = z.infer<typeof KualiActionListObservationSchema>;

export const KualiActionResolutionSchema = z.strictObject({
  pageStateId: z.literal(KUALI_ACTION_LIST_READY),
  documentNumber: KualiDocumentNumberSchema,
  actionId: KualiActionIdSchema,
  actionHref: z.string().min(1),
  matchedLinkCount: z.number().int().min(1),
  observedAt: IsoInstantSchema,
});
export type KualiActionResolution = z.infer<typeof KualiActionResolutionSchema>;

export const KualiActionResolutionVerdictSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("resolved"), resolution: KualiActionResolutionSchema }),
  z.strictObject({
    state: z.literal("not-in-action-list"),
    requestedDocumentNumber: KualiDocumentNumberSchema,
    listedDocumentNumbers: z.array(z.string()),
    reason: z.string().min(1),
  }),
  z.strictObject({
    state: z.literal("ambiguous"),
    requestedDocumentNumber: KualiDocumentNumberSchema,
    actionIds: z.array(KualiActionIdSchema).min(2),
    reason: z.string().min(1),
  }),
  z.strictObject({
    state: z.literal("unreadable-link"),
    requestedDocumentNumber: KualiDocumentNumberSchema,
    observedHrefs: z.array(z.string()),
    reason: z.string().min(1),
  }),
]);
export type KualiActionResolutionVerdict = z.infer<typeof KualiActionResolutionVerdictSchema>;

export function parseKualiActionHref(
  href: string,
  space: string,
): string | undefined {
  const path = href.startsWith("/") ? href : safePathname(href);
  if (path === undefined) return undefined;
  const expected = `/build/space/${space}/actions/`;
  if (!path.startsWith(expected)) return undefined;
  const rest = path.slice(expected.length);
  const segments = rest.split("/");
  const candidate = segments[0];
  if (candidate === undefined) return undefined;
  if (segments.length > 2) return undefined;
  if (segments.length === 2 && segments[1] !== "" && segments[1] !== "view") return undefined;
  const parsed = KualiActionIdSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

function safePathname(href: string): string | undefined {
  return URL.canParse(href) ? new URL(href).pathname : undefined;
}

export function classifyKualiActionResolution(
  observation: KualiActionListObservation,
): KualiActionResolutionVerdict {
  const requested = observation.requestedDocumentNumber;
  if (observation.matchedLinks.length === 0) {
    return KualiActionResolutionVerdictSchema.parse({
      state: "not-in-action-list",
      requestedDocumentNumber: requested,
      listedDocumentNumbers: observation.listedDocumentNumbers,
      reason: `the Kuali Action List has no document ${requested}; it listed `
        + (observation.listedDocumentNumbers.length === 0
          ? "no documents at all"
          : `${[...new Set(observation.listedDocumentNumbers)].join(", ")}`)
        + " — a document nobody is holding an action on cannot be separated by this run",
    });
  }
  const hrefs = observation.matchedLinks.map(({ href }) => href ?? "");
  const unlinked = observation.matchedLinks.filter(({ href }) => href === null);
  if (unlinked.length > 0) {
    return KualiActionResolutionVerdictSchema.parse({
      state: "unreadable-link",
      requestedDocumentNumber: requested,
      observedHrefs: hrefs,
      reason: `${String(unlinked.length)} of ${String(observation.matchedLinks.length)} Action-List links for `
        + `document ${requested} carry no href; the action id is only on the page as a link target and `
        + "there is nothing else to read it from",
    });
  }
  return resolveLinkedActions(observation, hrefs);
}

function resolveLinkedActions(observation: KualiActionListObservation, hrefs: string[]): KualiActionResolutionVerdict {
  const requested = observation.requestedDocumentNumber;
  const parsed = observation.matchedLinks.map(({ href }) => ({
    href: href ?? "",
    actionId: parseKualiActionHref(href ?? "", observation.space),
  }));
  const unparseable = parsed.filter(({ actionId }) => actionId === undefined);
  if (unparseable.length > 0) {
    return KualiActionResolutionVerdictSchema.parse({
      state: "unreadable-link",
      requestedDocumentNumber: requested,
      observedHrefs: hrefs,
      reason: `Action-List link(s) for document ${requested} do not address `
        + `/build/space/${observation.space}/actions/<actionId>: `
        + `${unparseable.map(({ href }) => `"${href}"`).join(", ")}`,
    });
  }
  const actionIds = [...new Set(parsed.flatMap(({ actionId }) => actionId === undefined ? [] : [actionId]))];
  const first = actionIds[0];
  if (first === undefined || actionIds.length > 1) {
    return KualiActionResolutionVerdictSchema.parse({
      state: "ambiguous",
      requestedDocumentNumber: requested,
      actionIds,
      reason: `the Kuali Action List offers ${String(actionIds.length)} different actions for document `
        + `${requested} (${actionIds.join(", ")}); a run cannot choose which workflow step it is filing `
        + "against, and choosing for it is how the wrong document gets written",
    });
  }
  const href = parsed[0]?.href;
  if (href === undefined || href.length === 0) {
    return KualiActionResolutionVerdictSchema.parse({
      state: "unreadable-link",
      requestedDocumentNumber: requested,
      observedHrefs: hrefs,
      reason: `document ${requested} resolved an action id with no href behind it`,
    });
  }
  return KualiActionResolutionVerdictSchema.parse({
    state: "resolved",
    resolution: {
      pageStateId: KUALI_ACTION_LIST_READY,
      documentNumber: requested,
      actionId: first,
      actionHref: href,
      matchedLinkCount: observation.matchedLinks.length,
      observedAt: observation.observedAt,
    },
  });
}

export const ReadActionListForDocumentOperationSchema = z.custom<(
  input: Readonly<{ documentNumber: string }>,
) => Promise<KualiActionListObservation>>((value) => typeof value === "function");
