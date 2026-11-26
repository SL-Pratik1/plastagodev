import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Which mailbox an email goes out from (Matthew, 30/09/2026).
 *
 *   builderdocprocessing@ — receives POs and call-ups (the extractor's, not ours)
 *   accounts@             — invoices and PO requests
 *   noreply@              — everything else
 *
 * ⚠️ The accounts mailbox is opt-in. Until the client's IT grants send rights
 * on it, sending from it would fail every invoice email — so with
 * `MS_GRAPH_ACCOUNTS_SENDER` unset, invoices must keep going from noreply@.
 */

const overrides = vi.hoisted(() => ({
  LOG_LEVEL: 'silent',
  MAIL_PROVIDER: 'graph',
  MS_GRAPH_TENANT_ID: 'tenant',
  MS_GRAPH_CLIENT_ID: 'client',
  MS_GRAPH_CLIENT_SECRET: 'secret',
  MS_GRAPH_MAIL_SENDER: 'noreply@plastago.com.au',
  MS_GRAPH_ACCOUNTS_SENDER: 'accounts@plastago.com.au',
}));

vi.mock('../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config/env.js')>();
  return { ...actual, env: { ...actual.env, ...overrides } };
});

// The mocked module's own object — what the mailer reads at send time.
const { env } = await import('../src/config/env.js');

/** Which credential the mailer built, and with what. */
const built = vi.hoisted(() => ({ kind: '', args: [] as unknown[] }));

vi.mock('@azure/identity', () => {
  const credential = (kind: string) =>
    class {
      constructor(...args: unknown[]) {
        built.kind = kind;
        built.args = args;
      }
      getToken() {
        return Promise.resolve({ token: 'graph-token', expiresOnTimestamp: Date.now() + 60_000 });
      }
    };
  return {
    ClientSecretCredential: credential('secret'),
    ClientCertificateCredential: credential('certificate'),
  };
});

const { createGraphMailer } = await import('../src/integrations/graph-mailer.js');

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
  env.MS_GRAPH_ACCOUNTS_SENDER = 'accounts@plastago.com.au';
  env.MS_GRAPH_CLIENT_SECRET = 'secret';
  env.MS_GRAPH_CLIENT_CERTIFICATE = undefined;
});

/*
 * Option A of the setup guide (the client's choice, 07/10/2026): Microsoft
 * holds the public certificate, and we sign in with the private key.
 */
describe('how the mailer proves who it is', () => {
  const PEM = '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----';

  it('signs in with the certificate when one is configured', () => {
    env.MS_GRAPH_CLIENT_CERTIFICATE = PEM;

    createGraphMailer();

    expect(built).toEqual({ kind: 'certificate', args: ['tenant', 'client', { certificate: PEM }] });
  });

  it('prefers the certificate over a secret left behind', () => {
    env.MS_GRAPH_CLIENT_CERTIFICATE = PEM;
    env.MS_GRAPH_CLIENT_SECRET = 'old-secret';

    createGraphMailer();

    expect(built.kind).toBe('certificate');
  });

  it('falls back to the client secret when there is no certificate', () => {
    createGraphMailer();

    expect(built).toEqual({ kind: 'secret', args: ['tenant', 'client', 'secret'] });
  });
});

const email = {
  to: 'ap@clarendon.com.au',
  subject: 'Invoice PGA-104312',
  text: 'Hello',
  html: '<p>Hello</p>',
};

/** The mailbox in the sendMail URL, and whether Sent Items keeps a copy. */
function lastSend(): { mailbox: string; saveToSentItems: boolean } {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, { body: string }];
  const mailbox = decodeURIComponent(/\/users\/([^/]+)\/sendMail$/.exec(url)?.[1] ?? '');
  const body = JSON.parse(init.body) as { saveToSentItems: boolean };
  return { mailbox, saveToSentItems: body.saveToSentItems };
}

describe('which mailbox Graph sends as', () => {
  it('sends ordinary email from noreply@ and keeps no copy', async () => {
    await createGraphMailer().send(email);

    expect(lastSend()).toEqual({ mailbox: 'noreply@plastago.com.au', saveToSentItems: false });
  });

  it('sends accounts email from accounts@ and keeps a copy in Sent Items', async () => {
    await createGraphMailer().send({ ...email, mailbox: 'accounts' });

    expect(lastSend()).toEqual({ mailbox: 'accounts@plastago.com.au', saveToSentItems: true });
  });

  /* Each email's own "Keep a copy" switch (Matt, 16 Nov) wins over the mailbox. */
  it('keeps a copy of an ordinary email when its switch says so', async () => {
    await createGraphMailer().send({ ...email, keepCopy: true });

    expect(lastSend()).toEqual({ mailbox: 'noreply@plastago.com.au', saveToSentItems: true });
  });

  it('keeps no copy of an accounts email whose switch is off', async () => {
    await createGraphMailer().send({ ...email, mailbox: 'accounts', keepCopy: false });

    expect(lastSend()).toEqual({ mailbox: 'accounts@plastago.com.au', saveToSentItems: false });
  });

  it('falls back to noreply@ while the accounts mailbox is not configured', async () => {
    env.MS_GRAPH_ACCOUNTS_SENDER = undefined;

    await createGraphMailer().send({ ...email, mailbox: 'accounts' });

    expect(lastSend()).toEqual({ mailbox: 'noreply@plastago.com.au', saveToSentItems: false });
  });

  /* A 403 here means IT has not granted send rights on accounts@ yet. */
  it('reports a refused send as a failure, not a success', async () => {
    fetchMock.mockResolvedValue(new Response('{"error":{"code":"ErrorAccessDenied"}}', { status: 403 }));

    await expect(createGraphMailer().send({ ...email, mailbox: 'accounts' })).rejects.toThrow(
      'Could not send the email',
    );
  });
});
