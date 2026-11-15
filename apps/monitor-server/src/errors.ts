/**
 * Structured OTA authority error. Serialized by the global error handler as
 * the design §13.1 envelope: {"error":{"code","message","details"},"request_id"}.
 */
export type OtaErrorDetails = Record<string, unknown>;

export class OtaError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: OtaErrorDetails;

  constructor(statusCode: number, code: string, message: string, details: OtaErrorDetails = {}) {
    super(message);
    this.name = 'OtaError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function isOtaError(err: unknown): err is OtaError {
  return err instanceof OtaError;
}
