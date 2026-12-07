import type { ErrorRequestHandler } from 'express';
import type { ApiError, ErrorCode, FieldIssue } from '@plastago/shared';
import { stdSerializers } from 'pino';
import * as z from 'zod';
import { isProduction } from '../config/env.js';
import { isAppError, type AppError } from '../lib/app-error.js';
import { logger } from '../lib/logger.js';
import { issueForLog, RequestValidationError, type LoggedIssue } from './validate.js';

/**
 * The error as the log records it — WITHOUT its issues (7 Dec).
 *
 * Pino's standard serializer copies every field of an error, so an AppError's
 * `issues` went to the log with their messages, and a ZodError's message is
 * its issues, messages and all. A message can repeat what was sent, and
 * request values never reach the log: the line carries the issues itself, as
 * paths and codes (`issuesForLog`).
 */
export function errorForLog(error: unknown): unknown {
  if (error instanceof z.ZodError) {
    return {
      type: 'ZodError',
      message: 'Validation failed',
      // The stack opens with the message; keep the frames only.
      stack: (error.stack ?? '')
        .split('\n')
        .filter((line) => /^\s+at /.test(line))
        .join('\n'),
    };
  }
  // Hands back anything that is not error-like (a thrown string) as it came.
  const serialized: unknown = stdSerializers.err(error as Error);
  if (serialized !== null && typeof serialized === 'object') {
    const record = serialized as Record<string, unknown>;
    delete record.issues;
    delete record.loggedIssues;
  }
  return serialized;
}

/**
 * Which fields failed, for the log: path, zod code and the type sent when the
 * request was validated here; the path alone for a service's own issues, whose
 * message is ours but may carry a figure the driver typed.
 */
export function issuesForLog(error: AppError): { issues?: LoggedIssue[] } {
  if (error instanceof RequestValidationError) return { issues: error.loggedIssues };
  if (error.issues && error.issues.length > 0) {
    return { issues: error.issues.map(({ path }) => ({ path })) };
  }
  return {};
}

const log = logger.child({ module: 'error-handler' }, { serializers: { err: errorForLog } });

/**
 * The single exit point for every error in the service (§6A.7).
 *
 * Guarantees:
 *   • one response shape — `ApiError` from `@plastago/shared`, always
 *   • the requestId is in the body, so a user report maps to a log line
 *   • internals never leak: unexpected errors become a flat 500
 *
 * Must be registered LAST, after all routers and after `notFound`.
 */
export const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  const requestId = req.requestId ?? 'unknown';

  let status = 500;
  let code: ErrorCode = 'INTERNAL_ERROR';
  let message = 'Something went wrong on our side';
  let issues: FieldIssue[] | undefined;

  if (isAppError(error)) {
    status = error.status;
    code = error.code;
    message = error.message;
    issues = error.issues;
    log.warn({ requestId, code, status, ...issuesForLog(error), err: error }, 'handled error');
  } else if (error instanceof z.ZodError) {
    // A schema used outside `validate()` — still return a clean 422.
    status = 422;
    code = 'VALIDATION_FAILED';
    message = 'Validation failed';
    issues = error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message,
    }));
    log.warn(
      { requestId, issues: error.issues.map((issue) => issueForLog(issue)), err: error },
      'unwrapped ZodError',
    );
  } else if (isBodyParserError(error)) {
    status = 400;
    code = 'BAD_REQUEST';
    message = 'Request body is not valid JSON';
    log.warn({ requestId }, 'malformed JSON body');
  } else {
    // Unexpected: this is a bug. Log everything, tell the client nothing.
    log.error({ requestId, err: error }, 'unhandled error');
    if (!isProduction && error instanceof Error) {
      message = error.message;
    }
  }

  if (res.headersSent) {
    // Too late to write a body; kill the socket so the client sees a failure
    // rather than a truncated success.
    res.destroy();
    return;
  }

  const body: ApiError = {
    error: {
      code,
      message,
      ...(issues && issues.length > 0 ? { issues } : {}),
      requestId,
    },
  };

  res.status(status).json(body);
};

function isBodyParserError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    (error as { type?: unknown }).type === 'entity.parse.failed'
  );
}
