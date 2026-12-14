import { ERROR_CATALOG, type ErrorCatalogCode } from "./error-catalog.js";

type Disposition = "refused" | "invalid" | "not-found" | "unavailable" | "failed";
type WireText = "catalog" | "message";
type Policy = { disposition: Disposition; retryable: boolean; wireText: WireText };

export class CatalogedError<Code extends ErrorCatalogCode = ErrorCatalogCode> extends Error {
  readonly disposition: Disposition;
  readonly retryable: boolean;
  readonly wireText: WireText;

  constructor(readonly code: Code, policy: Policy, message: string = ERROR_CATALOG[code].text, options?: ErrorOptions) {
    super(message, options);
    this.disposition = policy.disposition;
    this.retryable = policy.retryable;
    this.wireText = policy.wireText;
  }
}

export class CatalogedAggregateError<Code extends ErrorCatalogCode = ErrorCatalogCode> extends AggregateError {
  readonly disposition: Disposition;
  readonly retryable: boolean;
  readonly wireText: WireText;

  constructor(readonly code: Code, policy: Policy, errors: Iterable<unknown>, message: string = ERROR_CATALOG[code].text) {
    super(errors, message);
    this.disposition = policy.disposition;
    this.retryable = policy.retryable;
    this.wireText = policy.wireText;
  }
}

export function catalogedError(error: unknown): CatalogedError | CatalogedAggregateError | undefined {
  return error instanceof CatalogedError || error instanceof CatalogedAggregateError ? error : undefined;
}
