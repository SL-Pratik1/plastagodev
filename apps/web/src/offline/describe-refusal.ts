import { ApiRequestError } from '@plastago/api-client';

/**
 * What the "Not sent" card says about a refusal (7 Dec).
 *
 * "Request validation failed" alone told the driver — and the office on the
 * phone with them — nothing: the client's Android screenshot had exactly that.
 * The server names the field and the problem in `issues[]`, so the first few
 * are added: "Request validation failed — note: Invalid input: expected
 * string, received null". The request part (`body.`) is dropped; it is a
 * fact about HTTP, not about the job.
 */
export function describeRefusal(error: unknown): string {
  if (!(error instanceof Error)) return 'Unknown error';
  if (!(error instanceof ApiRequestError) || error.issues.length === 0) return error.message;

  const shown = error.issues.slice(0, 3).map((issue) => {
    const field = issue.path.replace(/^(body|query|params)\./, '');
    return field === '' || field === issue.message ? issue.message : `${field}: ${issue.message}`;
  });
  const more = error.issues.length > 3 ? ` (+${String(error.issues.length - 3)} more)` : '';
  return `${error.message} — ${shown.join('; ')}${more}`;
}
