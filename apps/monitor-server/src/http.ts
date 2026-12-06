/**
 * HTTP envelope helpers (design §13.1): success {data, request_id},
 * errors {error:{code,message,details}, request_id}. Every request gets a
 * request_id assigned in onRequest; tokens are never echoed or logged.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { OtaError, isOtaError } from './errors.ts';

declare module 'fastify' {
  interface FastifyRequest {
    requestId: string;
  }
}

export function assignRequestId(request: FastifyRequest): void {
  request.requestId = randomUUID();
}

export function sendOk(reply: FastifyReply, statusCode: number, data: unknown): FastifyReply {
  return reply.code(statusCode).send({ data, request_id: reply.request.requestId });
}

function sendErrorEnvelope(reply: FastifyReply, statusCode: number, code: string, message: string, details: Record<string, unknown>): FastifyReply {
  return reply.code(statusCode).send({
    error: { code, message, details },
    request_id: reply.request.requestId,
  });
}

const codeByStatus: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  411: 'LENGTH_REQUIRED',
  413: 'PAYLOAD_TOO_LARGE',
  414: 'URI_TOO_LONG',
  415: 'UNSUPPORTED_MEDIA_TYPE',
};

function fastifyErrorToEnvelope(err: { statusCode?: number; code?: string; message: string }, reply: FastifyReply): FastifyReply | null {
  const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
  if (status >= 500) return null; // handled as INTERNAL below
  if (status === 413 || err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    return sendErrorEnvelope(reply, 413, 'PAYLOAD_TOO_LARGE', 'request body exceeds the configured size limit', {});
  }
  if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
    return sendErrorEnvelope(reply, 415, 'UNSUPPORTED_MEDIA_TYPE', 'unsupported content-type for this endpoint', {});
  }
  if (err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
    return sendErrorEnvelope(reply, 400, 'BAD_REQUEST', 'request body must be a non-empty JSON object', {});
  }
  const mapped = codeByStatus[status] ?? 'BAD_REQUEST';
  return sendErrorEnvelope(reply, status, mapped, err.message, {});
}

export function otaErrorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (isOtaError(error)) {
    if (error.statusCode >= 500) {
      request.log.error({ err: error, requestId: request.requestId, code: error.code }, 'ota authority error');
    }
    return sendErrorEnvelope(reply, error.statusCode, error.code, error.message, error.details);
  }
  const fastifyLike = error as { statusCode?: number; code?: string; message: string };
  if (fastifyLike && typeof fastifyLike.statusCode === 'number') {
    const handled = fastifyErrorToEnvelope(fastifyLike, reply);
    if (handled) return handled;
  }
  request.log.error({ err: error, requestId: request.requestId }, 'unhandled server error');
  return sendErrorEnvelope(reply, 500, 'INTERNAL', 'internal server error', {});
}

export function otaNotFoundHandler(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  // L-S1: never echo the raw (attacker-controlled) URL back; the request_id
  // in the envelope is enough to correlate the rejected route in logs.
  request.log.warn({ requestId: request.requestId, method: request.method }, 'no such route');
  return sendErrorEnvelope(reply, 404, 'NOT_FOUND', 'no such route', {});
}
