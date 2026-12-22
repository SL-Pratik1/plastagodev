import { describe, expect, it } from 'vitest';
import { tidySiteAddress } from '../src/domains/queues/site-address.js';

/*
 * Builders print an unbuilt house's street number in brackets — "(#37) Fifth
 * Street" — and that text became the job's address. Every example below that
 * has a bracket is one the extractor has actually returned from a real order.
 */
describe('tidySiteAddress', () => {
  it.each([
    ['(#37) Fifth Street', '37 Fifth Street'],
    ['(#10) Broadmeadow way', '10 Broadmeadow way'],
    ['(#9) Pitt Street', '9 Pitt Street'],
    ['(#7) Pennant Street', '7 Pennant Street'],
  ])('keeps the street number from %s', (raw, tidied) => {
    expect(tidySiteAddress(raw)).toBe(tidied);
  });

  it.each([
    ['( # 37 ) Fifth Street', '37 Fifth Street'],
    ['(#12A) Fifth Street', '12A Fifth Street'],
    ['(#3-5) Fifth Street', '3-5 Fifth Street'],
    ['(#3 - 5) Fifth Street', '3-5 Fifth Street'],
    ['Lot 444 (#37) Fifth Street', 'Lot 444 37 Fifth Street'],
    ['#37 Fifth Street', '37 Fifth Street'],
  ])('reads the variations %s', (raw, tidied) => {
    expect(tidySiteAddress(raw)).toBe(tidied);
  });

  it('drops an empty bracket rather than inventing a number', () => {
    expect(tidySiteAddress('(#) Fifth Street')).toBe('Fifth Street');
  });

  it.each(['23 Owlpen Lane', 'Somervaille Dr', '45 Church Street', 'Unit 4 (rear) 12 Smith St'])(
    'leaves an address with no bracketed number alone: %s',
    (address) => {
      expect(tidySiteAddress(address)).toBe(address);
    },
  );

  it('keeps null as null, and turns a bracket with nothing else into null', () => {
    expect(tidySiteAddress(null)).toBeNull();
    expect(tidySiteAddress('(#)')).toBeNull();
  });
});
