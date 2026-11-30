import { ApiRequestError } from '@/lib/api-client';
import { describeError } from '@/lib/error-message';
import { isServiceError } from '@/services/service-error';

/**
 * What a failed Xero link action says (27 Nov).
 *
 * `describeError` deliberately reduces most failures to their class — "a
 * service the system depends on is down". For linking, the server's own
 * sentence IS the help: "PlastaGo isn’t connected to Xero. A Super Admin can
 * connect it on the Xero page", "“Old Name” is archived in Xero — pick an
 * active contact", "Xero is busy right now. Wait a minute and try again".
 * Every one is written in `xero.service.ts` for a person to read, so it is
 * shown as it is — but only when it came from a parsed API error envelope,
 * never from a network failure or an exception message.
 */
const SERVER_SENTENCES = new Set([
  'CONFLICT',
  'NOT_FOUND',
  'VALIDATION_FAILED',
  'RATE_LIMITED',
  'DEPENDENCY_UNAVAILABLE',
  'FORBIDDEN',
]);

export function describeXeroError(error: unknown): { title: string; detail?: string } {
  if (isServiceError(error) && error.cause instanceof ApiRequestError) {
    const field = Object.values(error.fieldErrors)[0];
    if (error.code === 'VALIDATION_FAILED' && field) return { title: field };

    const message = error.message.trim();
    if (
      SERVER_SENTENCES.has(error.cause.code) &&
      message.length > 0 &&
      message !== 'Request validation failed'
    ) {
      return { title: message };
    }
  }

  const described = describeError(error);
  return described.detail
    ? { title: described.title, detail: described.detail }
    : { title: described.title };
}
