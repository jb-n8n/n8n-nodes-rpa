// The error codes of rpa-control/1 and the error the parsers throw. Zero dependencies.

/** Every code, by a constant name. The HTTP status and close code of each are in limits.mjs (CONTROL_ERRORS). */
export const ERROR_CODES = Object.freeze({
  INVALID_MESSAGE: 'invalid_message',
  UNKNOWN_TYPE: 'unknown_type',
  TOO_LARGE: 'too_large',
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  POLICY_INVALID: 'policy_invalid',
  TOKEN_INVALID: 'token_invalid',
  PROOF_INVALID: 'proof_invalid',
  NAME_TAKEN: 'name_taken',
  NO_FREE_MACHINE: 'no_free_machine',
  LOCK_LOST: 'lock_lost',
  MACHINE_REVOKED: 'machine_revoked',
  MACHINE_PENDING: 'machine_pending',
  MACHINE_RELEASED: 'machine_released',
  AUTH_TIMEOUT: 'auth_timeout',
  MACHINE_DUPLICATE: 'machine_duplicate',
  RUNNER_BUSY: 'runner_busy',
  TOO_MANY_CONNECTIONS: 'too_many_connections',
  RATE_LIMITED: 'rate_limited',
  NOT_LEADER: 'not_leader',
  INTERNAL_ERROR: 'internal_error',
});

/**
 * A message, request or answer that the protocol refuses. `code` is one of ERROR_CODES; `field` names where the problem
 * is: a JSON field ("items.0.payload" inside an array), a query parameter, a lowercase header name, "x-rpa-run.<field>"
 * inside the run metadata, or "$" for the text as a whole. The message never holds a value that was given (it could
 * be a key); a hint is fixed advice, such as what to give instead.
 */
export class ControlProtocolError extends Error {
  /** `hint`: optional advice for a person (fixed text, never a value that was given). */
  constructor(code, field, hint) {
    super(`${code}: ${field === '$' ? 'the message' : field} is not valid in rpa-control/1${hint ? ` (${hint})` : ''}`);
    this.name = 'ControlProtocolError';
    this.code = code;
    this.field = field;
  }
}
