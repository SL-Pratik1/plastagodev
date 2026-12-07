/**
 * What the driver's "Not sent" card says about a refused update (7 Dec).
 *
 * The client's Android screenshot read only "Request validation failed" — the
 * server had named the field, and nothing showed it. Pins that the card now
 * carries the field and the reason, without the HTTP part of the path.
 *
 * ⚠️ OUTSIDE `src` ON PURPOSE — see `pickup-volumes-download.test.ts`. Run it
 * from `apps/web`:
 *
 *     ../../node_modules/.bin/vitest run tests/describe-refusal.test.ts
 */
import { ApiRequestError } from '@plastago/api-client';
import { describe, expect, it } from 'vitest';
import { describeRefusal } from '../src/offline/describe-refusal';

function refused(
  issues: Array<{ path: string; message: string }>,
  message = 'Request validation failed',
) {
  return new ApiRequestError(422, 'VALIDATION_FAILED', message, { issues, requestId: 'r-1' });
}

describe('describeRefusal', () => {
  it('names the field and the reason the server gave', () => {
    expect(
      describeRefusal(
        refused([{ path: 'body.note', message: 'Invalid input: expected string, received null' }]),
      ),
    ).toBe('Request validation failed — note: Invalid input: expected string, received null');
  });

  it('keeps nested paths and lists at most three issues', () => {
    const text = describeRefusal(
      refused([
        { path: 'body.position.accuracyMetres', message: 'Required' },
        { path: 'body.extent', message: 'Invalid option' },
        { path: 'body.photoIds', message: 'Too small' },
        { path: 'body.type', message: 'Too big' },
      ]),
    );
    expect(text).toBe(
      'Request validation failed — position.accuracyMetres: Required; extent: Invalid option; photoIds: Too small (+1 more)',
    );
  });

  it('leaves a service refusal with a bare path readable', () => {
    expect(
      describeRefusal(
        refused(
          [{ path: 'bagWeights', message: 'Weigh each bag on the crane scale' }],
          'This job is charged per kg — weigh every bag',
        ),
      ),
    ).toBe(
      'This job is charged per kg — weigh every bag — bagWeights: Weigh each bag on the crane scale',
    );
  });

  it('is just the message when there are no issues, or for any other error', () => {
    expect(describeRefusal(refused([], 'The office cancelled this job'))).toBe(
      'The office cancelled this job',
    );
    expect(describeRefusal(new Error('Failed to fetch'))).toBe('Failed to fetch');
    expect(describeRefusal('nope')).toBe('Unknown error');
  });
});
