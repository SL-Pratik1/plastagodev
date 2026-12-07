import { ApiErrorSchema, ContaminationReportSchema } from '@plastago/shared';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';

/**
 * What the log says about a request that failed validation (7 Dec).
 *
 * A driver's phone showed "Your contaminated load could not be sent: Request
 * validation failed (<request id>)". The request id finds the log line; that
 * line has to say WHICH fields failed — and must never hold what was sent.
 */

const captured = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock('../src/lib/logger.js', async () => {
  const { pino } = await import('pino');
  const { Writable } = await import('node:stream');
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      captured.lines.push(chunk.toString());
      done();
    },
  });
  return { logger: pino({ level: 'debug' }, sink) };
});

const { errorHandler } = await import('../src/middleware/error-handler.js');
const { validate } = await import('../src/middleware/validate.js');
const { AppError } = await import('../src/lib/app-error.js');

/** A message that repeats the value — what must never reach the log. */
const EchoingSchema = z.object({
  code: z.string().refine(() => false, { error: (issue) => `${String(issue.input)} is wrong` }),
});

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.requestId = 'req-117979f4';
  next();
});
app.post('/contamination', validate({ body: ContaminationReportSchema }), (_req, res) => {
  res.status(204).send();
});
app.post('/echo', validate({ body: EchoingSchema }), (_req, res) => {
  res.status(204).send();
});
app.post('/unwrapped', () => {
  EchoingSchema.parse({ code: 'SECRET-UNWRAPPED' });
});
app.post('/service', () => {
  throw AppError.validation('This job is charged per kg — weigh every bag', [
    { path: 'bagWeights', message: 'Bag 3 weighed SECRET-412 kg' },
  ]);
});
app.use(errorHandler);

function logLine(message: string): Record<string, unknown> {
  const line = captured.lines.find((text) => text.includes(`"msg":"${message}"`));
  if (!line) throw new Error(`No "${message}" line in the log`);
  return JSON.parse(line) as Record<string, unknown>;
}

const VALID = {
  occurredAt: '2026-12-07T00:15:30.123Z',
  position: { latitude: -33.9, longitude: 150.8, accuracyMetres: 8 },
  type: 'timber',
  extent: 'light',
  note: '',
  photoIds: ['6a0000000000000000000001'],
};

beforeEach(() => {
  captured.lines.length = 0;
});

describe('the log line for a request that failed validation', () => {
  it('names each field that failed, the kind of failure and the type sent', async () => {
    const { position: _position, ...withoutPosition } = VALID;

    const response = await request(app)
      .post('/contamination')
      .send({
        ...withoutPosition,
        extent: 'SECRET-EXTENT',
        note: null,
        photoIds: [],
        occurredAt: '2026-12-07T10:15:30.123456',
      })
      .expect(422);

    // The client's answer is unchanged: path and message, to highlight fields.
    expect(() => ApiErrorSchema.parse(response.body)).not.toThrow();
    expect(response.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'Request validation failed',
      requestId: 'req-117979f4',
    });
    expect(response.body.error.issues).toContainEqual(
      expect.objectContaining({ path: 'body.extent', message: expect.any(String) }),
    );

    const line = logLine('handled error');
    expect(line).toMatchObject({
      requestId: 'req-117979f4',
      code: 'VALIDATION_FAILED',
      status: 422,
    });
    expect(line.issues).toEqual([
      { path: 'body.occurredAt', code: 'invalid_format', received: 'string' },
      { path: 'body.position', code: 'invalid_type', expected: 'object', received: 'missing' },
      { path: 'body.extent', code: 'invalid_value', received: 'string' },
      { path: 'body.note', code: 'invalid_type', expected: 'string', received: 'null' },
      { path: 'body.photoIds', code: 'too_small', received: 'array' },
    ]);
  });

  it('tells a missing key from a null and from a wrong word', async () => {
    const { extent: _extent, ...withoutExtent } = VALID;

    await request(app).post('/contamination').send(withoutExtent).expect(422);
    expect(logLine('handled error').issues).toEqual([
      { path: 'body.extent', code: 'invalid_value', received: 'missing' },
    ]);

    captured.lines.length = 0;
    await request(app)
      .post('/contamination')
      .send({ ...VALID, extent: null })
      .expect(422);
    expect(logLine('handled error').issues).toEqual([
      { path: 'body.extent', code: 'invalid_value', received: 'null' },
    ]);
  });

  it('says so when the body never arrived as JSON', async () => {
    await request(app).post('/contamination').type('text/plain').send('hello').expect(422);

    expect(logLine('handled error').issues).toEqual([
      { path: 'body', code: 'invalid_type', expected: 'object', received: 'missing' },
    ]);
  });

  it('never logs a value — not in the issues, not in a message, not in the error', async () => {
    const response = await request(app)
      .post('/echo')
      .send({ code: 'SECRET-ECHOED-VALUE' })
      .expect(422);

    // The client may see its own value echoed back; the log may not.
    expect(response.body.error.issues[0].message).toBe('SECRET-ECHOED-VALUE is wrong');

    const text = captured.lines.join('\n');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('is wrong');

    const line = logLine('handled error');
    expect(line.issues).toEqual([{ path: 'body.code', code: 'custom', received: 'string' }]);
    expect(line.err).toMatchObject({ message: 'Request validation failed' });
    expect(line.err).not.toHaveProperty('issues');
    expect(line.err).not.toHaveProperty('loggedIssues');
  });

  it('logs a ZodError thrown outside validate() by path and code only', async () => {
    const response = await request(app).post('/unwrapped').send({}).expect(422);
    expect(response.body.error.issues).toEqual([
      { path: 'code', message: 'SECRET-UNWRAPPED is wrong' },
    ]);

    expect(captured.lines.join('\n')).not.toContain('SECRET');
    const line = logLine('unwrapped ZodError');
    expect(line.issues).toEqual([{ path: 'code', code: 'custom' }]);
    expect(line.err).toMatchObject({ type: 'ZodError', message: 'Validation failed' });
  });

  it("logs a service's own issues by path alone", async () => {
    await request(app).post('/service').send({}).expect(422);

    expect(captured.lines.join('\n')).not.toContain('SECRET');
    const line = logLine('handled error');
    expect(line.issues).toEqual([{ path: 'bagWeights' }]);
    expect(line.err).toMatchObject({
      message: 'This job is charged per kg — weigh every bag',
      code: 'VALIDATION_FAILED',
    });
  });
});
