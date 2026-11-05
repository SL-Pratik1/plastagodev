import { siteLine } from '@plastago/shared';
import { describe, expect, it } from 'vitest';

/**
 * A site written out once (found in the final QA, 3 Nov): a pickup's name is
 * built from its lot and street, so joining it to the street again doubled it.
 */
describe('a site line', () => {
  it('says each piece once', () => {
    expect(siteLine(['Lot 17, 7 Gledswood Road', '7 Gledswood Road', 'Catherine Field'])).toBe(
      'Lot 17, 7 Gledswood Road, Catherine Field',
    );
  });

  it('ignores case and spacing when spotting a repeat', () => {
    expect(siteLine(['12 Smith St', ' 12 smith st ', 'Kellyville'])).toBe(
      '12 Smith St, Kellyville',
    );
  });

  it('skips empty parts and keeps everything else in order', () => {
    expect(
      siteLine([null, 'Sample Estate', undefined, '', 'Lot 42, 42 Example Road, Sydney']),
    ).toBe('Sample Estate, Lot 42, 42 Example Road, Sydney');
  });
});
