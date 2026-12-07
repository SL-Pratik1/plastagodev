import type { Request, RequestHandler } from 'express';
import type { FieldIssue } from '@plastago/shared';
import type * as z from 'zod';
import { AppError } from '../lib/app-error.js';

export interface ValidationSchemas {
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
}

type Part = keyof ValidationSchemas;

/**
 * What the LOG records about one field that failed (7 Dec): where it is, what
 * kind of failure zod found, and the TYPE that was sent — never the value, and
 * never the message (a message can repeat what was sent).
 *
 * Enough to tell "the key was missing" from "it was null" from "it was a word
 * we do not know" — what a phone's "Request validation failed" always comes
 * down to, found from the request id on the driver's screen.
 */
export interface LoggedIssue {
  /** Dot path with the part first, as the client gets it: `body.position`. */
  path: string;
  /**
   * Zod's issue code: `invalid_type`, `invalid_value`, `too_small`… Absent on
   * an issue a service raised itself.
   */
  code?: string;
  /** For a wrong type: the type the schema wanted. */
  expected?: string;
  /** The JSON type sent at `path` — `missing` when the key was not there. */
  received?: string;
}

/** The JSON type at `path` inside `input`. Reads the type only, never the value. */
function sentTypeAt(input: unknown, path: readonly PropertyKey[]): string {
  let current: unknown = input;
  for (const key of path) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) {
      return 'missing';
    }
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  if (current === undefined) return 'missing';
  if (current === null) return 'null';
  if (Array.isArray(current)) return 'array';
  return typeof current;
}

/**
 * One zod issue as the log may hold it. `input` is the part that was parsed —
 * pass it to say what type was sent; leave it out when it is not to hand.
 */
export function issueForLog(
  issue: z.core.$ZodIssue,
  prefix: readonly string[] = [],
  input?: { value: unknown },
): LoggedIssue {
  return {
    path: [...prefix, ...issue.path.map(String)].join('.'),
    code: issue.code,
    ...(issue.code === 'invalid_type' ? { expected: issue.expected } : {}),
    ...(input ? { received: sentTypeAt(input.value, issue.path) } : {}),
  };
}

/**
 * A request that failed its schema. The client gets `issues` (path and
 * message, to highlight the fields); the log gets `loggedIssues` instead —
 * see `LoggedIssue`.
 */
export class RequestValidationError extends AppError {
  readonly loggedIssues: LoggedIssue[];

  constructor(issues: FieldIssue[], loggedIssues: LoggedIssue[]) {
    super(422, 'VALIDATION_FAILED', 'Request validation failed', { issues });
    this.loggedIssues = loggedIssues;
  }
}

export type ValidatedData<S extends ValidationSchemas> = {
  [K in keyof S & Part]: S[K] extends z.ZodType ? z.output<S[K]> : never;
};

/** Use as the request type in a controller so `req.validated` is fully typed. */
export type ValidatedRequest<S extends ValidationSchemas> = Request & {
  validated: ValidatedData<S>;
};

/**
 * Zod validation as middleware (§6A.7) — mandatory on every route that accepts
 * input, sourced from `@plastago/shared` so the client and server can never
 * disagree about a shape.
 *
 * Parsed output is written to `req.validated`, not back onto `req.body`/`req.query`:
 * Express 5 exposes `query` as a getter, and keeping the raw input intact means
 * the log middleware still sees what the client actually sent.
 *
 *   router.get(
 *     '/',
 *     validate({ query: PageQuerySchema }),
 *     asyncHandler(listThings),
 *   );
 *
 *   async function listThings(req: ValidatedRequest<{ query: typeof PageQuerySchema }>, res) {
 *     const { page, pageSize } = req.validated.query;  // fully typed, coerced
 *   }
 */
export function validate<const S extends ValidationSchemas>(schemas: S): RequestHandler {
  const parts = Object.keys(schemas) as Part[];

  return (req, _res, next) => {
    const validated: Record<string, unknown> = {};
    const issues: FieldIssue[] = [];
    const loggedIssues: LoggedIssue[] = [];

    for (const part of parts) {
      const schema = schemas[part];
      if (!schema) continue;

      const input: unknown = req[part];
      const result = schema.safeParse(input);
      if (result.success) {
        validated[part] = result.data;
      } else {
        for (const issue of result.error.issues) {
          issues.push({
            path: [part, ...issue.path.map(String)].join('.'),
            message: issue.message,
          });
          loggedIssues.push(issueForLog(issue, [part], { value: input }));
        }
      }
    }

    /*
     * Only the PATH was wrong — a malformed id in the address. Nothing can live
     * at that address, so it is "not found", not "check the highlighted fields":
     * a broken link has no fields to highlight, and that is what screens said.
     */
    if (issues.length > 0 && issues.every((issue) => issue.path.startsWith('params.'))) {
      next(AppError.notFound('Nothing was found at that address — check the link'));
      return;
    }

    if (issues.length > 0) {
      next(new RequestValidationError(issues, loggedIssues));
      return;
    }

    req.validated = validated;
    next();
  };
}
