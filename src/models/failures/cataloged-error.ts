import { ERROR_CATALOG, type ErrorCatalogCode } from "./error-catalog.js";

export class CatalogedError<Code extends ErrorCatalogCode = ErrorCatalogCode> extends Error {
  constructor(readonly code: Code, message: string = ERROR_CATALOG[code].text, options?: ErrorOptions) {
    super(message, options);
  }
}

export class CatalogedAggregateError<Code extends ErrorCatalogCode = ErrorCatalogCode> extends AggregateError {
  constructor(readonly code: Code, errors: Iterable<unknown>, message: string = ERROR_CATALOG[code].text) {
    super(errors, message);
  }
}

export function catalogedError(error: unknown): CatalogedError | CatalogedAggregateError | undefined {
  return error instanceof CatalogedError || error instanceof CatalogedAggregateError ? error : undefined;
}
