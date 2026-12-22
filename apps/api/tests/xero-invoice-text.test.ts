import { describe, expect, it } from 'vitest';
import {
  serviceChargeDescription,
  xeroInvoiceNumber,
} from '../src/domains/xero/xero-invoice-text.js';

/**
 * How an invoice reads in Xero (Matt's Sortd tickets, Dec).
 *
 *  • The number carries the brand prefix exactly as the PDF prints it.
 *  • The service-fee line names the job's site, in his exact wording.
 */

describe('the invoice number in Xero', () => {
  it('carries the brand prefix, as the PDF prints it', () => {
    expect(xeroInvoiceNumber('PGE', 104_123)).toBe('PGE-104123');
  });

  it('is the bare number when the brand has no prefix', () => {
    expect(xeroInvoiceNumber('', 104_123)).toBe('104123');
    expect(xeroInvoiceNumber('   ', 104_123)).toBe('104123');
    expect(xeroInvoiceNumber(null, 104_123)).toBe('104123');
    expect(xeroInvoiceNumber(undefined, 104_123)).toBe('104123');
  });

  it('trims a prefix stored with spaces', () => {
    expect(xeroInvoiceNumber(' PDR ', 104_104)).toBe('PDR-104104');
  });
});

describe('the service-fee line in Xero', () => {
  const DULWICH = { lotNumber: '111', addressLine: '1 Dulwich Place', suburb: 'Camberwell' };

  it("reads exactly like Matt's example", () => {
    expect(serviceChargeDescription('Service fee — Sydney', DULWICH)).toBe(
      'Service Charge - Sydney - Lot 111, 1 Dulwich Place, Camberwell',
    );
  });

  it('keeps the item name on an item with its own price', () => {
    expect(serviceChargeDescription('Service fee — Hook bin — Sydney', DULWICH)).toBe(
      'Service Charge - Hook bin - Sydney - Lot 111, 1 Dulwich Place, Camberwell',
    );
  });

  it('keeps the zone name frozen on the line, whatever it is called now', () => {
    expect(serviceChargeDescription('Service fee — Newcastle & Hunter', DULWICH)).toBe(
      'Service Charge - Newcastle & Hunter - Lot 111, 1 Dulwich Place, Camberwell',
    );
  });

  it('leaves the lot out when there is none — never "Lot null"', () => {
    expect(serviceChargeDescription('Service fee — Sydney', { ...DULWICH, lotNumber: null })).toBe(
      'Service Charge - Sydney - 1 Dulwich Place, Camberwell',
    );
    expect(serviceChargeDescription('Service fee — Sydney', { ...DULWICH, lotNumber: '' })).toBe(
      'Service Charge - Sydney - 1 Dulwich Place, Camberwell',
    );
  });

  it('does not say "Lot Lot" when the lot was typed with the word', () => {
    expect(
      serviceChargeDescription('Service fee — Sydney', { ...DULWICH, lotNumber: 'Lot 111' }),
    ).toBe('Service Charge - Sydney - Lot 111, 1 Dulwich Place, Camberwell');
  });

  it('does not repeat a suburb the street line already carries', () => {
    expect(
      serviceChargeDescription('Service fee — Sydney', {
        ...DULWICH,
        addressLine: '1 Dulwich Place, Camberwell',
      }),
    ).toBe('Service Charge - Sydney - Lot 111, 1 Dulwich Place, Camberwell');
  });

  it('keeps only the parts of the site there are', () => {
    expect(
      serviceChargeDescription('Service fee — Sydney', {
        lotNumber: '7',
        addressLine: null,
        suburb: 'Oran Park',
      }),
    ).toBe('Service Charge - Sydney - Lot 7, Oran Park');
  });

  it('renames and re-punctuates the line even when the job cannot be read', () => {
    expect(serviceChargeDescription('Service fee — Sydney', null)).toBe('Service Charge - Sydney');
    expect(
      serviceChargeDescription('Service fee — Sydney', {
        lotNumber: null,
        addressLine: null,
        suburb: null,
      }),
    ).toBe('Service Charge - Sydney');
  });

  it('never leaves a doubled or trailing separator', () => {
    expect(serviceChargeDescription('Service fee — ', DULWICH)).toBe(
      'Service Charge - Lot 111, 1 Dulwich Place, Camberwell',
    );
    expect(serviceChargeDescription('Service fee —  — Sydney', null)).toBe(
      'Service Charge - Sydney',
    );
  });

  it('does not add the site twice to a line that already names it', () => {
    expect(
      serviceChargeDescription(
        'Service fee — Sydney — Lot 111, 1 Dulwich Place, Camberwell',
        DULWICH,
      ),
    ).toBe('Service Charge - Sydney - Lot 111, 1 Dulwich Place, Camberwell');
  });

  it('keeps a hand-edited wording, and still names the site', () => {
    expect(serviceChargeDescription('Call-out — Sydney', DULWICH)).toBe(
      'Call-out - Sydney - Lot 111, 1 Dulwich Place, Camberwell',
    );
  });
});
