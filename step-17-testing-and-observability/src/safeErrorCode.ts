/** Maps thrown error values to client-safe HTTP status codes.
 *  Recognises NotFoundError and ValidationError from both the errors.ts
 *  and orders.ts class hierarchies.  Does not infer codes from error messages.
 */
import {NotFoundError as errorsNotFoundError, ValidationError as errorsValidationError} from "./errors";
import {NotFoundError as ordersNotFoundError, ValidationError as ordersValidationError} from "./orders";

export function safeErrorCode(error: unknown): number {
  if (isNotFoundError(error)) return 404;
  if (isValidationError(error)) return 400;
  // Other Error subclasses and all non-Error values fall through to 500.
  return 500;
}

/** Returns true if error is a NotFoundError from either hierarchy. */
function isNotFoundError(error: unknown): boolean {
  return error instanceof errorsNotFoundError || error instanceof ordersNotFoundError;
}

/** Returns true if error is a ValidationError from either hierarchy. */
function isValidationError(error: unknown): boolean {
  return error instanceof errorsValidationError || error instanceof ordersValidationError;
}